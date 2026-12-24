import { operationalClosedHolidayDates } from "../calendar/calendar";
import { dayOfWeek, operationalDates, visibleDates } from "../dates";
import { precedesMonthlyPeriod } from "./monthly-creation";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { isLegacyWorkbookDate } from "../validation/labor-rules";
import { isDecember2026Cutover, planningWeeks } from "../calendar/planning-calendar";
import { preparedShiftSignature } from "../generation/preparation";
import { applyBranchRestCalendar, hasFixedWeekendBranch, usesFixedWeekendProfile, variableRestGroups } from "../rest/rest-configuration";
import { manualShiftAt } from "../shift-catalog/manual-override";
import { fitsStoreClosing, storeClosingMinutes } from "../hours/store-hours";
import { outboundTrainingDates } from "../training/training-coverage";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "../types";

type PatternDay = "WORK" | "DUTY" | "OFF";
type Evidence = { offset: number; kind: PatternDay };

function active(person: EscalaEmployee, date: string) {
  return date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil);
}

function indexPeople(input: EscalaInput) {
  const people = new Map<string, EscalaEmployee | undefined>();
  for (const person of input.employees) {
    const registration = person.registration.trim();
    people.set(registration, registration && !people.has(registration) ? person : undefined);
  }
  return people;
}

function indexAssignments(input: EscalaInput, ignoreTraining = false) {
  const assignments = new Map<string, Map<string, EscalaAssignment>>();
  const training = ignoreTraining ? outboundTrainingDates(input) : undefined;
  for (const item of input.assignments) {
    if (training?.get(item.employeeId)?.has(item.date)) continue;
    const days = assignments.get(item.employeeId) ?? new Map<string, EscalaAssignment>();
    days.set(item.date, item);
    assignments.set(item.employeeId, days);
  }
  return assignments;
}

// A cycle must repeat twice in every position. Missing and exceptional source days are not votes.
function repeatingPattern(evidence: readonly Evidence[], length: number) {
  const slots = new Map<number, { kind: PatternDay; count: number }>();
  for (const { offset, kind } of evidence) {
    const index = offset % length,
      previous = slots.get(index);
    if (previous && previous.kind !== kind) return undefined;
    slots.set(index, { kind, count: (previous?.count ?? 0) + 1 });
  }
  if (slots.size !== length || [...slots.values()].some(slot => slot.count < 2)) return undefined;
  return Array.from({ length }, (_, index) => slots.get(index)?.kind);
}

function learnPattern(
  person: EscalaEmployee,
  dates: readonly string[],
  rows: ReadonlyMap<string, EscalaAssignment>,
  holidays: ReadonlySet<string>,
  shifts: ReadonlyMap<string, string>,
  cutoverCompleteDays?: ReadonlySet<string>,
) {
  const evidence: Evidence[] = [];
  const workingKinds = new Set<PatternDay>();
  const clocks = new Set<string>();
  for (const [offset, date] of dates.entries()) {
    if (!active(person, date) || holidays.has(date)) continue;
    const assignment = rows.get(date);
    if (!assignment || assignment.kind === "ABSENCE" || assignment.kind === "HOLIDAY") continue;
    if (assignment.kind === "WORK") {
      const manual = manualShiftAt(person, date);
      if (manual && assignment.shiftId !== manual) continue;
      const clock = assignment.shiftId && shifts.get(assignment.shiftId);
      if (!clock) return undefined;
      clocks.add(clock);
    }
    if (assignment.kind !== "OFF") workingKinds.add(assignment.kind);
    evidence.push({ offset, kind: assignment.kind });
  }
  if (workingKinds.size !== 1 || clocks.size > 1 || !evidence.some(day => day.kind === "OFF")) return undefined;
  // The partial weeks of this transition can impose extra rests. Only infer
  // a weekly fallback from complete weeks, with the same two votes per slot.
  const pattern =
    repeatingPattern(evidence, 7) ??
    repeatingPattern(evidence, 14) ??
    (cutoverCompleteDays &&
      repeatingPattern(
        evidence.filter(({ offset }) => cutoverCompleteDays.has(dates[offset])),
        7,
      ));
  return pattern && { pattern, clock: [...clocks][0], work: [...workingKinds][0] };
}

function provenFixedRests(
  person: EscalaEmployee,
  weekdays: readonly number[],
  dates: readonly string[],
  rows: ReadonlyMap<string, EscalaAssignment>,
  exceptions: ReadonlySet<string>,
) {
  const rests = new Map<number, number>(),
    conflicts = new Set<number>();
  for (const date of dates) {
    if (!active(person, date) || exceptions.has(date)) continue;
    const weekday = dayOfWeek(date);
    if (!weekdays.includes(weekday)) continue;
    const kind = rows.get(date)?.kind;
    if (kind === "OFF") rests.set(weekday, (rests.get(weekday) ?? 0) + 1);
    else if (kind === "WORK" || kind === "DUTY") conflicts.add(weekday);
  }
  return new Set([...rests].filter(([weekday, count]) => count >= 2 && !conflicts.has(weekday)).map(([weekday]) => weekday));
}

function workWithClock(person: EscalaEmployee, date: string, clock: string, shifts: ReadonlyMap<string, EscalaShift>, closing: number) {
  const manualId = manualShiftAt(person, date);
  if (manualId) {
    const shift = shifts.get(manualId);
    return shift && fitsStoreClosing(shift, closing) ? manualId : undefined;
  }
  const fixed = person.fixedImportedShiftId;
  const ids = fixed ? [fixed] : (person.manualShiftBaseIds ?? person.shiftIds);
  return ids.find(id => {
    const shift = shifts.get(id);
    return shift && preparedShiftSignature(shift) === clock && fitsStoreClosing(shift, closing);
  });
}

function keepCompatiblePattern(
  context: EscalaInput,
  person: EscalaEmployee,
  existing: readonly EscalaAssignment[],
  projected: EscalaAssignment[],
  closed: ReadonlySet<string>,
): EscalaAssignment[] {
  // The generation flow applies v3, including for a draft inherited from an older rule version.
  if (person.offMode === "FIXED") return projected;
  const candidate = [...existing, ...projected];
  const pinnedRests = new Set(candidate.filter(day => day.monthlyCarry && day.kind === "OFF").map(day => day.date));
  const blockedDays = new Set<string>();
  for (const weeks of variableRestGroups(context, person, candidate)) {
    // As in variableRestIssues, two shared weekdays violate the rotation.
    // Check just the rests that would be pinned; missing clocks do not make them movable.
    const shared = [0, 1, 2, 3, 4, 5, 6].filter(weekday =>
      weeks.every(days => days.some(day => dayOfWeek(day) === weekday && (pinnedRests.has(day) || closed.has(day) || person.fixedOffDays.includes(weekday)))),
    );
    if (shared.length >= 2) for (const day of weeks.flat()) blockedDays.add(day);
  }
  // Keep the fixed slot visible; only the discretionary part of the cycle may be released.
  return blockedDays.size
    ? projected.filter(day => day.carriedHolidayRest || !blockedDays.has(day.date) || (day.kind === "OFF" && person.fixedOffDays.includes(dayOfWeek(day.date))))
    : projected;
}

/** Carry a demonstrated cycle into blank days of the next civil month, within the destination's existing options. */
export function inheritMonthlyPattern(target: EscalaInput, source: EscalaInput, observedFixedRests?: ReadonlyMap<string, readonly number[]>): EscalaInput {
  if (target.branchCode !== source.branchCode || target.generationMode === "HOURS_ONLY" || !precedesMonthlyPeriod(source, target)) return target;
  const sourceDates = visibleDates(source),
    targetDates = visibleDates(target);

  const sourcePeople = indexPeople(source),
    targetPeople = indexPeople(target);
  const sourceAssignments = indexAssignments(source, true),
    targetAssignments = indexAssignments(target);
  const sourceClocks = new Map(source.shifts.map(shift => [shift.id, preparedShiftSignature(shift)]));
  const targetShifts = new Map(target.shifts.map(shift => [shift.id, shift]));
  const generatedRestContext = applyBranchRestCalendar({ ...target, restRulesVersion: 3 });
  const fixedWeekend = usesFixedWeekendProfile(generatedRestContext);
  const carriesFixedWeekend = fixedWeekend && usesFixedWeekendProfile(source);
  const editableWeekend = hasFixedWeekendBranch(target);
  const decemberCutover = isDecember2026Cutover(source);
  const sourceOperationalDates =
    carriesFixedWeekend ||
    (decemberCutover && (source.scheduleWorkbookDates || (editableWeekend && source.policy.planningProfile === "FIXED_WEEKEND_ENTRY_ONLY")))
      ? operationalDates(source)
      : undefined;
  const sourceExceptions = new Set([...source.policy.holidayDates, ...source.policy.closedDates, ...(source.policy.paidHolidayDates ?? [])]);
  if (decemberCutover && sourceOperationalDates) {
    const activeDates = new Set(sourceOperationalDates);
    // Skip historical votes without shifting the calendar phase of a 7/14-day cycle.
    for (const date of sourceDates) if (!activeDates.has(date) || isLegacyWorkbookDate(date)) sourceExceptions.add(date);
  }
  const cutoverCompleteDays = decemberCutover
    ? new Set(
        planningWeeks(source)
          .filter(week => week.dates.length === 7)
          .flatMap(week => week.dates),
      )
    : undefined;
  const fixedWeekendEvidenceDates = carriesFixedWeekend ? sourceOperationalDates : undefined;
  const closed = new Set(generatedRestContext.policy.closedDates),
    closedHolidays = operationalClosedHolidayDates(target);
  const holidays = new Set(target.policy.holidayDates),
    authorizedHolidays = new Set(target.policy.authorizedHolidayDates);
  const closing = storeClosingMinutes(target);
  const additions: EscalaAssignment[] = [],
    marked = new Set<EscalaAssignment>();

  for (const [registration, person] of targetPeople) {
    const previous = sourcePeople.get(registration);
    if (!person || !previous || !isEscalaPlanningParticipant(person) || !isEscalaPlanningParticipant(previous)) continue;
    const sourceRows = sourceAssignments.get(previous.id);
    if (!sourceRows) continue;
    if (
      previous.weeklyHours !== person.weeklyHours ||
      previous.weeklyHoursMode !== person.weeklyHoursMode ||
      JSON.stringify(previous.sourceSchedule ?? null) !== JSON.stringify(person.sourceSchedule ?? null)
    )
      continue;
    const scheduleMode = effectiveScheduleMode(person);
    if (scheduleMode === "MISSING") continue;
    const evidence = learnPattern(previous, sourceDates, sourceRows, sourceExceptions, sourceClocks, cutoverCompleteDays);
    const learned = evidence && (scheduleMode === "UNTIMED") === (evidence.work === "DUTY") ? evidence : undefined;
    // A closure or a rotating second rest can prevent proving a full cycle.
    // Carry each fixed weekday independently, including in a mixed setup.
    const legacyWeekend = editableWeekend && source.policy.planningProfile === "FIXED_WEEKEND_ENTRY_ONLY" && previous.fixedRestSlots === undefined;
    const previousFixedRests = fixedWeekendEvidenceDates
      ? provenFixedRests(previous, [5, 6], fixedWeekendEvidenceDates, sourceRows, sourceExceptions)
      : person.fixedOffDays.length
        ? provenFixedRests(
            previous,
            person.fixedOffDays.filter(day => previous.fixedOffDays.includes(day) || (legacyWeekend && day >= 5)),
            sourceOperationalDates ?? sourceDates,
            sourceRows,
            sourceExceptions,
          )
        : undefined;
    const fixedRests = new Set(previousFixedRests);
    for (const day of observedFixedRests?.get(person.id) ?? []) if (person.fixedOffDays.includes(day)) fixedRests.add(day);
    if (!learned && !fixedRests.size) continue;

    const current = targetAssignments.get(person.id);
    const projected: EscalaAssignment[] = [];
    for (const [offset, date] of targetDates.entries()) {
      if (!active(person, date) || date < target.policy.validFrom || date > target.policy.validUntil) continue;
      const weekday = dayOfWeek(date);
      const learnedKind = learned?.pattern[(sourceDates.length + offset) % learned.pattern.length];
      const kind = fixedWeekend
        ? weekday >= 5
          ? fixedRests?.has(weekday)
            ? "OFF"
            : undefined
          : learnedKind === "OFF"
            ? undefined
            : learnedKind
        : fixedRests?.has(weekday)
          ? "OFF"
          : learnedKind;
      const exists = current?.get(date);
      const fixedHolidayRest = kind === "OFF" && fixedRests.has(weekday);
      if (closedHolidays.has(date) && fixedHolidayRest) {
        if (exists?.kind === "HOLIDAY" && !exists.carriedHolidayRest) marked.add(exists);
        else if (!exists) projected.push({ employeeId: person.id, date, kind: "HOLIDAY", monthlyCarry: true, carriedHolidayRest: true });
        continue;
      }
      if (exists || closed.has(date) || !kind) continue;
      if (kind === "OFF") {
        if (!fixedWeekend && weekday === 5 && !fixedRests?.has(weekday)) continue;
        const holiday = holidays.has(date);
        if (!holiday || (fixedHolidayRest && (target.policy.holidayRestAllowed || weekday === 6))) {
          projected.push({ employeeId: person.id, date, kind, locked: false, monthlyCarry: true, ...(holiday ? { carriedHolidayRest: true } : {}) });
        }
      } else if (!person.fixedOffDays.includes(weekday) && (!holidays.has(date) || authorizedHolidays.has(date))) {
        if (kind === "DUTY") projected.push({ employeeId: person.id, date, kind, locked: false, monthlyCarry: true });
        else if (learned?.clock) {
          const shiftId = workWithClock(person, date, learned.clock, targetShifts, closing);
          if (shiftId) projected.push({ employeeId: person.id, date, kind, shiftId, locked: false, monthlyCarry: true });
        }
      }
    }
    additions.push(...keepCompatiblePattern(generatedRestContext, person, [...(current?.values() ?? [])], projected, closed));
  }
  if (!additions.length && !marked.size) return target;
  const assignments = target.assignments.map(day => (marked.has(day) ? { ...day, monthlyCarry: true as const, carriedHolidayRest: true as const } : day));
  return { ...target, assignments: [...assignments, ...additions] };
}
