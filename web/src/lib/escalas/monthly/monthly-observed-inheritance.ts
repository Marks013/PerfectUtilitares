import { createHash } from "node:crypto";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { dayOfWeek, operationalDates } from "../dates";
import { isEscalaPlanningParticipant, isRestPlanningExcludedRole, shortFpre136Minutes } from "../roster/eligibility";
import { fixedRestConfigurationError, fixedRestSlots, withFixedRestSlots } from "../rest/fixed-rest";
import { effectiveScheduleMode, fpre136WeeklyMinutes } from "../imports/fpre136-schedule";
import { paidMinutes } from "../generation/generation-references";
import { effectiveWeeklyMinutes, isLegacyWorkbookDate, usesMixed42 } from "../validation/labor-rules";
import { openingWeekWithOneOpenDay } from "./monthly-boundary-rest";
import { precedesMonthlyPeriod } from "./monthly-creation";
import { type PlanningWeek, planningWeeks, planningWeekStartsOn } from "../calendar/planning-calendar";
import {
  fixedWeekendClockReference,
  importedShiftReference,
  keepsClockAfterFirstEntry,
  planningWeeklyHours,
  preparedShiftSignature,
} from "../generation/preparation";
import {
  applyBranchRestCalendar,
  branchClosesOnSunday,
  hasFixedWeekendBranch,
  usesEntryOnlyClockProfile,
  usesFixedWeekendProfile,
} from "../rest/rest-configuration";
import { exceedsShiftWorkBlock, markingKey, markingsFromShift } from "../shift-catalog/domain";
import { localShiftMealIssue } from "../shift-catalog/local-integrity";
import { fitsStoreClosing, storeClosingMinutes } from "../hours/store-hours";
import { outboundTrainingDates } from "../training/training-coverage";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "../types";
import { validateJourney, workJourney } from "../validation/validation-time";
import { workforceClock } from "../workforce/workforce-clock";

function uniquePeople(input: EscalaInput) {
  const matches = new Map<string, EscalaEmployee | null>();
  for (const person of input.employees) {
    const key = person.registration.trim();
    if (key) matches.set(key, matches.has(key) ? null : person);
  }
  return matches;
}

function byPerson(assignments: readonly EscalaAssignment[]) {
  const result = new Map<string, EscalaAssignment[]>();
  for (const day of assignments) {
    const existing = result.get(day.employeeId) ?? [];
    existing.push(day);
    result.set(day.employeeId, existing);
  }
  return result;
}

function inEmployment(person: EscalaEmployee, day: string) {
  return day >= person.activeFrom && (!person.activeUntil || day <= person.activeUntil);
}

function sameImportedBasis(previous: EscalaEmployee, person: EscalaEmployee) {
  const a = previous.sourceSchedule,
    b = person.sourceSchedule;
  return a?.code === b?.code && a?.weekday === b?.weekday && a?.saturday === b?.saturday;
}

function clockKey(shift: EscalaShift) {
  const clock = markingsFromShift(shift);
  return clock.ok ? markingKey(clock.markings) : undefined;
}

function observedClock(rows: readonly EscalaAssignment[], sourceShifts: ReadonlyMap<string, EscalaShift>, weekByDate: ReadonlyMap<string, string>) {
  const choices = new Map<string, EscalaShift>();
  const weeks = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "WORK") continue;
    const shift = row.shiftId && sourceShifts.get(row.shiftId);
    const marks = shift ? clockKey(shift) : undefined;
    const week = weekByDate.get(row.date);
    if (!shift || !marks || !week) return undefined;
    choices.set(marks, shift);
    weeks.add(week);
    if (choices.size > 1) return undefined;
  }
  return weeks.size >= 2 ? choices.values().next().value : undefined;
}

function isUnadaptedImportedClock(person: EscalaEmployee, selected: EscalaShift | undefined, compatibleMinutes: ReadonlySet<number>) {
  const source = person.sourceSchedule;
  const imported = importedShiftReference(person);
  return (
    source &&
    selected &&
    imported &&
    !person.originalShiftIds?.length &&
    fpre136WeeklyMinutes(source) === 44 * 60 &&
    clockKey(imported) === clockKey(selected) &&
    !compatibleMinutes.has(paidMinutes(selected))
  );
}

function clockFits(input: EscalaInput, person: EscalaEmployee, clock: EscalaShift, workingDates: ReadonlySet<string>, fixedWeekend: boolean) {
  const work = clock.segments.filter(segment => segment.kind === "WORK");
  if (
    !work.length ||
    work[0].start < 300 ||
    (work.at(-1)?.end ?? 0) > 1320 ||
    exceedsShiftWorkBlock(clock) ||
    !fitsStoreClosing(clock, storeClosingMinutes(input)) ||
    localShiftMealIssue(clock) ||
    usesMixed42(input, person)
  )
    return false;
  // A fixed-profile reference already observed in the saved source may retain the
  // project's documentary warnings. This never sets approval or weakens clock rules.
  return [...workingDates].every(
    date =>
      date >= input.policy.validFrom &&
      date <= input.policy.validUntil &&
      !validateJourney(input, workJourney({ employeeId: person.id, date, kind: "WORK", shiftId: clock.id }, clock)).some(
        issue =>
          issue.code === "MEAL_INTERVAL_EXCESSIVE" ||
          (issue.severity === "ERROR" &&
            issue.code !== "CCT_SUNDAY_CERTIFICATE" &&
            !(fixedWeekend && (issue.code === "COMPENSATION_REQUIRED" || issue.code === "COLLECTIVE_AGREEMENT_REQUIRED"))),
      ),
  );
}

function recurringRest(rows: readonly EscalaAssignment[], weeks: readonly PlanningWeek[], fixedOffDays: readonly number[]) {
  if (weeks.length < 2) return [];
  const rests = new Set(rows.filter(day => day.kind === "OFF").map(day => day.date));
  const [earlier, latest] = weeks;
  return latest.dates
    .map(dayOfWeek)
    .filter(
      weekday =>
        weekday !== 5 &&
        !fixedOffDays.includes(weekday) &&
        [earlier, latest].every(week => week.dates.some(date => dayOfWeek(date) === weekday && rests.has(date))),
    )
    .sort((a, b) => a - b);
}

function confirmedRestWeekdays(
  person: EscalaEmployee,
  dates: ReadonlySet<string>,
  rows: readonly EscalaAssignment[],
  exceptional: ReadonlySet<string>,
  training: ReadonlySet<string> | undefined,
  branchClosedSunday: boolean,
) {
  const byDate = new Map<string, EscalaAssignment["kind"] | null>();
  for (const row of rows) byDate.set(row.date, byDate.has(row.date) ? null : row.kind);
  const counts = new Map<number, number>(),
    opportunities = new Map<number, number>(),
    uncertain = new Set<number>();
  for (const date of dates) {
    const weekday = dayOfWeek(date);
    if ((branchClosedSunday && weekday === 6) || !inEmployment(person, date)) continue;
    opportunities.set(weekday, (opportunities.get(weekday) ?? 0) + 1);
    if (exceptional.has(date) || training?.has(date)) continue;
    const kind = byDate.get(date);
    if (kind === "ABSENCE" || kind === "HOLIDAY") continue;
    if (kind === "OFF") counts.set(weekday, (counts.get(weekday) ?? 0) + 1);
    else uncertain.add(weekday); // Work, duplicate records and unfilled days are not evidence of a fixed rest.
  }
  // A short published scope can contain only two occurrences of a weekday.
  // Require both then; exclusions in a longer scope must not lower the threshold.
  const fixed = [...counts]
    .filter(([day, count]) => !uncertain.has(day) && count >= (opportunities.get(day) === 2 && dates.size >= 14 ? 2 : 3))
    .map(([day]) => day)
    .sort((a, b) => a - b);
  if (fixed.length > 2 || (person.offPattern === "CONSECUTIVE" && fixed.length === 2 && ![1, 6].includes(fixed[1] - fixed[0]))) return [];
  return fixed;
}

/** Earlier profiles sometimes forced the weekend in the grade without storing personal slots. */
function legacyObservedWeekend(source: EscalaInput, person: EscalaEmployee, rows: readonly EscalaAssignment[]) {
  if (person.fixedRestSlots !== undefined || source.policy.planningProfile !== "FIXED_WEEKEND_ENTRY_ONLY") return false;
  return [5, 6].every(weekday => {
    const matching = rows.filter(day => dayOfWeek(day.date) === weekday);
    return matching.filter(day => day.kind === "OFF").length >= 2 && !matching.some(day => day.kind === "WORK" || day.kind === "DUTY");
  });
}

/** Copy compatible settings from the preceding usable schedule without creating dated assignments. */
export function inheritObservedMonthlySetup(
  target: EscalaInput,
  source: EscalaInput,
  canUseClock?: (person: EscalaEmployee, shift: EscalaShift) => boolean,
  canUseRest = true,
  sourceStatus?: "DRAFT" | "PUBLISHED",
) {
  const inherited = { clocks: 0, fixedRest: 0, restPreferences: 0 };
  const observedFixedRests = new Map<string, readonly number[]>();
  if (
    source.needsRegeneration ||
    target.branchCode !== source.branchCode ||
    !precedesMonthlyPeriod(source, target) ||
    usesFixedWeekendProfile(target) !== usesFixedWeekendProfile(source) ||
    planningWeekStartsOn(target) !== planningWeekStartsOn(source)
  )
    return { input: target, inherited, observedFixedRests };
  const fixedWeekend = usesFixedWeekendProfile(target);
  const editableWeekend = hasFixedWeekendBranch(target);
  const entryOnly = usesEntryOnlyClockProfile(target);

  const sourceDates = new Set(operationalDates(source).filter(date => !isLegacyWorkbookDate(date)));
  const exceptional = new Set([...source.policy.holidayDates, ...source.policy.closedDates, ...(source.policy.paidHolidayDates ?? [])]);
  const sourceWeeks = planningWeeks(source);
  const weekByDate = new Map(sourceWeeks.flatMap(week => week.dates.map(date => [date, week.startDate] as const)));
  const recentCompleteWeeks = sourceWeeks.filter(week => week.dates.length === 7 && week.dates.every(date => sourceDates.has(date))).slice(-2);
  const prior = uniquePeople(source),
    wanted = uniquePeople(target);
  const training = outboundTrainingDates(source);
  const priorDays = byPerson(source.assignments),
    targetDays = byPerson(target.assignments);
  const sourceShifts = new Map(source.shifts.map(shift => [shift.id, shift]));
  const shifts = new Map(target.shifts.map(shift => [shift.id, shift]));
  const existingClocks = new Map<string, EscalaShift>();
  for (const shift of shifts.values()) {
    const key = clockKey(shift);
    if (key && !existingClocks.has(key)) existingClocks.set(key, shift);
  }
  const calendar = applyBranchRestCalendar(applyLocalHolidayCalendar({ ...target, restRulesVersion: 3 }));
  const opening = openingWeekWithOneOpenDay(calendar);
  const openingWork: EscalaAssignment[] = [];
  const weeks = planningWeeks(calendar);
  const calendarExceptions = new Set([...calendar.policy.holidayDates, ...calendar.policy.closedDates, ...(calendar.policy.paidHolidayDates ?? [])]);
  const targetDates = operationalDates(calendar).filter(date => !calendarExceptions.has(date));
  const targetWeekdays = new Set(targetDates.map(dayOfWeek));

  const employees = target.employees.map(person => {
    const registration = person.registration.trim();
    const previous = prior.get(registration);
    if (
      !previous ||
      wanted.get(registration) !== person ||
      !isEscalaPlanningParticipant(person) ||
      !isEscalaPlanningParticipant(previous) ||
      isRestPlanningExcludedRole(person.role) ||
      previous.activeFrom !== person.activeFrom ||
      previous.sector !== person.sector ||
      previous.role !== person.role ||
      previous.weeklyHours !== person.weeklyHours ||
      previous.weeklyHoursMode !== person.weeklyHoursMode
    )
      return person;
    const activeDates = targetDates.filter(date => inEmployment(person, date));
    if (!activeDates.length || !activeDates.every(date => inEmployment(previous, date))) return person;

    const rows = (priorDays.get(previous.id) ?? []).filter(
      day => sourceDates.has(day.date) && !exceptional.has(day.date) && !training.get(previous.id)?.has(day.date) && inEmployment(previous, day.date),
    );
    const commitments = targetDays.get(person.id) ?? [];
    const scheduled = commitments.filter(day => day.kind === "WORK" || day.kind === "DUTY");
    let next = person;
    const canLearnRest =
      !fixedWeekend &&
      canUseRest &&
      sourceStatus === "PUBLISHED" &&
      previous.offMode === "VARIABLE" &&
      previous.fixedRestSlots === undefined &&
      !previous.fixedOffDays.length &&
      person.offMode === "VARIABLE" &&
      person.fixedRestSlots === undefined &&
      !person.fixedOffDays.length &&
      !person.preferredOffDays.length &&
      previous.offPattern === person.offPattern &&
      effectiveScheduleMode(person) !== "MISSING" &&
      effectiveScheduleMode(previous) === effectiveScheduleMode(person);
    let learnedDays = canLearnRest
      ? confirmedRestWeekdays(previous, sourceDates, rows, exceptional, training.get(previous.id), branchClosesOnSunday(source))
      : [];
    if (
      opening &&
      dayOfWeek(opening.date) === 5 &&
      learnedDays.includes(5) &&
      activeDates.includes(opening.date) &&
      !commitments.some(day => day.date <= opening.last && (day.date === opening.date || day.kind !== "HOLIDAY")) &&
      !person.history.some(day => day.date >= target.startDate && day.date <= opening.last) &&
      !target.trainingTransfers?.some(link => link.employeeId === person.id && link.startDate <= opening.last && link.endDate >= opening.first)
    ) {
      const settled = opening.confirmed(person);
      if (settled?.rests === 2 && settled.workNeeded === 1) {
        // A pattern observed in another month must not create a third rest.
        learnedDays = learnedDays.filter(weekday => weekday !== 5);
        if (effectiveScheduleMode(person) === "UNTIMED") {
          openingWork.push({ employeeId: person.id, date: opening.date, kind: "DUTY", locked: false });
        }
      }
    }
    const observedDays = learnedDays.filter(weekday => activeDates.some(day => dayOfWeek(day) === weekday));
    const priorSlots = observedDays.length
      ? fixedRestSlots({ fixedOffDays: observedDays })
      : editableWeekend && legacyObservedWeekend(source, previous, rows)
        ? ([
            { enabled: true, weekday: 5 },
            { enabled: true, weekday: 6 },
          ] as const)
        : fixedRestSlots(previous);
    if (
      !fixedWeekend &&
      canUseRest &&
      person.offMode === "VARIABLE" &&
      !person.fixedOffDays.length &&
      person.fixedRestSlots === undefined &&
      (priorSlots.some(slot => slot.enabled) || (editableWeekend && previous.fixedRestSlots !== undefined)) &&
      !fixedRestConfigurationError(previous) &&
      !scheduled.some(day => priorSlots.some(slot => slot.enabled && slot.weekday === dayOfWeek(day.date)))
    ) {
      next = withFixedRestSlots(next, [{ ...priorSlots[0] }, { ...priorSlots[1] }]);
      if (observedDays.length) observedFixedRests.set(person.id, observedDays);
      inherited.fixedRest++;
    }
    if (!fixedWeekend && canUseRest && !next.preferredOffDays.length && next.offMode !== "FIXED") {
      const days = recurringRest(rows, recentCompleteWeeks, [...previous.fixedOffDays, ...next.fixedOffDays]).filter(day => targetWeekdays.has(day));
      if (days.length) {
        next = { ...next, preferredOffDays: days };
        inherited.restPreferences++;
      }
    }

    if (
      !rows.length ||
      scheduled.length ||
      workforceClock(person, shifts) ||
      person.originalShiftIds?.length ||
      person.manualShiftOverrides?.length ||
      person.manualShiftBaseIds?.length ||
      person.manualShiftByDate ||
      !sameImportedBasis(previous, person) ||
      shortFpre136Minutes(person) !== undefined ||
      effectiveScheduleMode(person) !== "TIMED" ||
      effectiveScheduleMode(previous) !== "TIMED"
    )
      return next;
    const sourceClock = observedClock(rows, sourceShifts, weekByDate);
    const geometry = sourceClock && clockKey(sourceClock);
    if (!sourceClock || !geometry) return next;
    if (entryOnly) {
      // Restore an observed reference only if it still fits the branch's fixed clock rules;
      // a previously imported 6×1 reference is not itself the next 5×2 schedule.
      const standard = fixedWeekendClockReference(calendar, person);
      if (!standard || !keepsClockAfterFirstEntry(standard, sourceClock)) return next;
    }
    const blocked = new Set(commitments.filter(day => day.kind !== "WORK").map(day => day.date));
    const workingDates = new Set(
      activeDates.filter(date => (fixedWeekend ? dayOfWeek(date) < 5 : !next.fixedOffDays.includes(dayOfWeek(date))) && !blocked.has(date)),
    );
    const staff = { ...next, ...planningWeeklyHours(next, calendar.defaultWeeklyHours, calendar.defaultWeeklyHours) };
    const compatibleMinutes = new Set(
      weeks.filter(week => week.dates.some(date => workingDates.has(date))).map(week => effectiveWeeklyMinutes(staff, week.startDate, calendar) / 5),
    );
    if (compatibleMinutes.size !== 1 || !compatibleMinutes.has(paidMinutes(sourceClock))) return next;
    if (person.fixedImportedShiftId && !isUnadaptedImportedClock(person, shifts.get(person.fixedImportedShiftId), compatibleMinutes)) return next;
    const existing = existingClocks.get(geometry);
    const id = existing?.id ?? `monthly-${createHash("sha256").update(geometry).digest("hex").slice(0, 24)}`;
    const shift = existing ?? { ...sourceClock, id };
    const collision = shifts.get(id);
    if ((collision && preparedShiftSignature(collision) !== preparedShiftSignature(shift)) || (!existing && shifts.size >= 120)) return next;
    const shiftIds = [...new Set([id, ...person.shiftIds])];
    if (shiftIds.length > 12 || (canUseClock && !canUseClock(person, shift))) return next;
    if (!clockFits(calendar, staff, shift, workingDates, entryOnly)) return next;
    if (!existing) {
      shifts.set(id, shift);
      existingClocks.set(geometry, shift);
    }
    inherited.clocks++;
    return { ...next, shiftIds, originalShiftIds: [id], fixedImportedShiftId: id };
  });
  return {
    input:
      inherited.clocks || inherited.fixedRest || inherited.restPreferences || openingWork.length
        ? { ...target, employees, shifts: [...shifts.values()], assignments: openingWork.length ? [...target.assignments, ...openingWork] : target.assignments }
        : target,
    inherited,
    observedFixedRests,
  };
}
