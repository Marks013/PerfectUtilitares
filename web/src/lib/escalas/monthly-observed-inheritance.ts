import { createHash } from "node:crypto";
import { applyLocalHolidayCalendar } from "./calendar";
import { dayOfWeek, operationalDates } from "./dates";
import { isEscalaPlanningParticipant, isRestPlanningExcludedRole, shortFpre136Minutes } from "./eligibility";
import { fixedRestConfigurationError, fixedRestSlots, withFixedRestSlots } from "./fixed-rest";
import { effectiveScheduleMode, fpre136WeeklyMinutes } from "./fpre136-schedule";
import { paidMinutes } from "./generation-references";
import { effectiveWeeklyMinutes, isLegacyWorkbookDate, usesMixed42 } from "./labor-rules";
import { precedingMonth, scheduledMonth } from "./monthly-creation";
import { type PlanningWeek, planningWeeks, planningWeekStartsOn } from "./planning-calendar";
import { importedShiftReference, planningWeeklyHours, preparedShiftSignature } from "./preparation";
import { applyBranchRestCalendar, usesFixedWeekendProfile } from "./rest-configuration";
import { exceedsShiftWorkBlock, markingKey, markingsFromShift } from "./shift-catalog/domain";
import { localShiftMealIssue } from "./shift-catalog/local-integrity";
import { fitsStoreClosing, storeClosingMinutes } from "./store-hours";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "./types";
import { validateJourney, workJourney } from "./validation-time";
import { workforceClock } from "./workforce-clock";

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
  const a = previous.sourceSchedule, b = person.sourceSchedule;
  return a?.code === b?.code && a?.weekday === b?.weekday && a?.saturday === b?.saturday;
}

function clockKey(shift: EscalaShift) {
  const clock = markingsFromShift(shift);
  return clock.ok ? markingKey(clock.markings) : undefined;
}

function observedClock(rows: readonly EscalaAssignment[], sourceShifts: ReadonlyMap<string, EscalaShift>,
  weekByDate: ReadonlyMap<string, string>) {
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
  return source && selected && imported && !person.originalShiftIds?.length
    && fpre136WeeklyMinutes(source) === 44 * 60 && clockKey(imported) === clockKey(selected) && !compatibleMinutes.has(paidMinutes(selected));
}

function clockFits(input: EscalaInput, person: EscalaEmployee, clock: EscalaShift, workingDates: ReadonlySet<string>) {
  const work = clock.segments.filter(segment => segment.kind === "WORK");
  if (!work.length || work[0].start < 300 || (work.at(-1)?.end ?? 0) > 1320
    || exceedsShiftWorkBlock(clock) || !fitsStoreClosing(clock, storeClosingMinutes(input))
    || localShiftMealIssue(clock) || usesMixed42(input, person)) return false;
  return [...workingDates].every(date => date >= input.policy.validFrom && date <= input.policy.validUntil
    && !validateJourney(input, workJourney({ employeeId: person.id, date, kind: "WORK",
      shiftId: clock.id }, clock)).some(issue => issue.code === "MEAL_INTERVAL_EXCESSIVE"
        || issue.severity === "ERROR" && issue.code !== "CCT_SUNDAY_CERTIFICATE"));
}

function recurringRest(rows: readonly EscalaAssignment[], weeks: readonly PlanningWeek[],
  fixedOffDays: readonly number[]) {
  if (weeks.length < 2) return [];
  const rests = new Set(rows.filter(day => day.kind === "OFF").map(day => day.date));
  const [earlier, latest] = weeks;
  return latest.dates.map(dayOfWeek).filter(weekday => weekday !== 5 && !fixedOffDays.includes(weekday)
    && [earlier, latest].every(week => week.dates.some(date => dayOfWeek(date) === weekday && rests.has(date)))).sort((a, b) => a - b);
}

/** Copy observed settings from the preceding publication without creating dated assignments. */
export function inheritObservedMonthlySetup(target: EscalaInput, published: EscalaInput,
  canUseClock?: (person: EscalaEmployee, shift: EscalaShift) => boolean, canUseRest = true) {
  const inherited = { clocks: 0, fixedRest: 0, restPreferences: 0 };
  const month = scheduledMonth(target);
  if (!month || published.needsRegeneration || target.branchCode !== published.branchCode
    || scheduledMonth(published) !== precedingMonth(month)
    || target.policy.planningProfile !== published.policy.planningProfile
    || planningWeekStartsOn(target) !== planningWeekStartsOn(published)
    || usesFixedWeekendProfile(target)) return { input: target, inherited };

  const priorMonth = precedingMonth(month);
  const sourceDates = new Set(operationalDates(published).filter(date => date.startsWith(priorMonth + "-") && !isLegacyWorkbookDate(date)));
  const exceptional = new Set([...published.policy.holidayDates, ...published.policy.closedDates, ...(published.policy.paidHolidayDates ?? [])]);
  const sourceWeeks = planningWeeks(published);
  const weekByDate = new Map(sourceWeeks.flatMap(week => week.dates.map(date => [date, week.startDate] as const)));
  const recentCompleteWeeks = sourceWeeks.filter(week => week.dates.length === 7 && week.dates.every(date => sourceDates.has(date))).slice(-2);
  const prior = uniquePeople(published), wanted = uniquePeople(target);
  const priorDays = byPerson(published.assignments), targetDays = byPerson(target.assignments);
  const sourceShifts = new Map(published.shifts.map(shift => [shift.id, shift]));
  const shifts = new Map(target.shifts.map(shift => [shift.id, shift]));
  const existingClocks = new Map<string, EscalaShift>();
  for (const shift of shifts.values()) {
    const key = clockKey(shift);
    if (key && !existingClocks.has(key)) existingClocks.set(key, shift);
  }
  const calendar = applyBranchRestCalendar(applyLocalHolidayCalendar({ ...target, restRulesVersion: 3 }));
  const weeks = planningWeeks(calendar);
  const calendarExceptions = new Set([...calendar.policy.holidayDates, ...calendar.policy.closedDates, ...(calendar.policy.paidHolidayDates ?? [])]);
  const targetDates = operationalDates(calendar).filter(date => date.startsWith(month + "-") && !calendarExceptions.has(date));
  const targetWeekdays = new Set(targetDates.map(dayOfWeek));

  const employees = target.employees.map(person => {
    const registration = person.registration.trim();
    const previous = prior.get(registration);
    if (!previous || wanted.get(registration) !== person || !isEscalaPlanningParticipant(person) || !isEscalaPlanningParticipant(previous)
      || isRestPlanningExcludedRole(person.role) || previous.activeFrom !== person.activeFrom || previous.sector !== person.sector
      || previous.role !== person.role || previous.weeklyHours !== person.weeklyHours || previous.weeklyHoursMode !== person.weeklyHoursMode) return person;
    const activeDates = targetDates.filter(date => inEmployment(person, date));
    if (!activeDates.length || !activeDates.every(date => inEmployment(previous, date))) return person;

    const rows = (priorDays.get(previous.id) ?? []).filter(day => sourceDates.has(day.date)
      && !exceptional.has(day.date) && inEmployment(previous, day.date));
    if (!rows.length) return person;
    const commitments = targetDays.get(person.id) ?? [];
    const scheduled = commitments.filter(day => day.kind === "WORK" || day.kind === "DUTY");
    let next = person;
    if (canUseRest && person.offMode === "VARIABLE" && !person.fixedOffDays.length && person.fixedRestSlots === undefined
      && previous.fixedOffDays.length && !fixedRestConfigurationError(previous)
      && !scheduled.some(day => previous.fixedOffDays.includes(dayOfWeek(day.date)))) {
      next = withFixedRestSlots(next, fixedRestSlots(previous));
      inherited.fixedRest++;
    }
    if (canUseRest && !next.preferredOffDays.length && next.offMode !== "FIXED") {
      const days = recurringRest(rows, recentCompleteWeeks, [...previous.fixedOffDays, ...next.fixedOffDays]).filter(day => targetWeekdays.has(day));
      if (days.length) {
        next = { ...next, preferredOffDays: days };
        inherited.restPreferences++;
      }
    }

    if (scheduled.length || workforceClock(person, shifts) || person.originalShiftIds?.length
      || person.manualShiftOverrides?.length || person.manualShiftBaseIds?.length || person.manualShiftByDate
      || !sameImportedBasis(previous, person) || shortFpre136Minutes(person) !== undefined
      || effectiveScheduleMode(person) !== "TIMED" || effectiveScheduleMode(previous) !== "TIMED") return next;
    const sourceClock = observedClock(rows, sourceShifts, weekByDate);
    const geometry = sourceClock && clockKey(sourceClock);
    if (!sourceClock || !geometry) return next;
    const blocked = new Set(commitments.filter(day => day.kind !== "WORK").map(day => day.date));
    const workingDates = new Set(activeDates.filter(date => !next.fixedOffDays.includes(dayOfWeek(date)) && !blocked.has(date)));
    const staff = { ...next, ...planningWeeklyHours(next, calendar.defaultWeeklyHours, calendar.defaultWeeklyHours) };
    const compatibleMinutes = new Set(weeks.filter(week => week.dates.some(date => workingDates.has(date)))
      .map(week => effectiveWeeklyMinutes(staff, week.startDate, calendar) / 5));
    if (compatibleMinutes.size !== 1 || !compatibleMinutes.has(paidMinutes(sourceClock))) return next;
    if (person.fixedImportedShiftId && !isUnadaptedImportedClock(person, shifts.get(person.fixedImportedShiftId), compatibleMinutes)) return next;
    const existing = existingClocks.get(geometry);
    const id = existing?.id ?? "monthly-" + createHash("sha256").update(geometry).digest("hex").slice(0, 24);
    const shift = existing ?? { ...sourceClock, id };
    const collision = shifts.get(id);
    if ((collision && preparedShiftSignature(collision) !== preparedShiftSignature(shift))
      || (!existing && shifts.size >= 120)) return next;
    const shiftIds = [...new Set([id, ...person.shiftIds])];
    if (shiftIds.length > 12 || (canUseClock && !canUseClock(person, shift))) return next;
    if (!clockFits(calendar, staff, shift, workingDates)) return next;
    if (!existing) {
      shifts.set(id, shift);
      existingClocks.set(geometry, shift);
    }
    inherited.clocks++;
    return { ...next, shiftIds, originalShiftIds: [id], fixedImportedShiftId: id };
  });
  return { input: inherited.clocks || inherited.fixedRest || inherited.restPreferences
    ? { ...target, employees, shifts: [...shifts.values()] } : target, inherited };
}
