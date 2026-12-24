import type { EscalaClockOrigin, EscalaNotInheritedClock } from "../access/access-contracts";
import { visibleDates } from "../dates";
import { EscalaError } from "../errors";
import { importedShiftReference, planningWeeklyHours } from "../generation/preparation";
import { planningWeeks } from "../calendar/planning-calendar";
import { paidMinutes } from "../hours/reduced-clock";
import { markingKey, markingsFromShift } from "../shift-catalog/domain";
import {
  manualAssignmentIssues,
  manualCatalogShift,
  manualShiftAt,
  manualShiftIssues,
  materializeManualShiftOverrides,
  resolveManualShiftWindow,
  withManualShiftOverride,
} from "../shift-catalog/manual-override";
import { canAssignCatalogShift } from "../shift-catalog/reference-choices";
import type { EscalaEmployee, EscalaInput, EscalaManualShiftOverride, EscalaShift } from "../types";
import { effectiveWeeklyMinutes } from "../validation/labor-rules";
import { workforceClock } from "../workforce/workforce-clock";

type Shifts = Map<string, EscalaShift>;

const clockKey = (shift: EscalaShift | null | undefined) => {
  const marks = shift && markingsFromShift(shift);
  return marks?.ok ? markingKey(marks.markings) : undefined;
};
const ownClock = (person: EscalaEmployee, shifts: ReadonlyMap<string, EscalaShift>) => workforceClock(person, shifts) ?? importedShiftReference(person);

function fitsWeeklyHours(input: EscalaInput, person: EscalaEmployee, shift: EscalaShift) {
  const staff = { ...person, ...planningWeeklyHours(person, input.defaultWeeklyHours, input.defaultWeeklyHours) };
  return planningWeeks(input).every(week => effectiveWeeklyMinutes(staff, week.startDate, input) === paidMinutes(shift) * 5);
}

/** The Base Global clock completes this person's week, so a previous month cannot replace it by default. */
export function baseClockServes(input: EscalaInput, person: EscalaEmployee, shifts: ReadonlyMap<string, EscalaShift>) {
  const clock = ownClock(person, shifts);
  return clock ? fitsWeeklyHours(input, person, clock) : false;
}

/** Apply a carried choice only if it holds on a hypothetical working day throughout the period. */
export function carryClockChoice(
  target: EscalaInput,
  person: EscalaEmployee,
  selection: EscalaManualShiftOverride,
  shifts: Shifts,
  commitments: EscalaInput["assignments"],
): { person: EscalaEmployee; shifts: EscalaShift[] } | { reason: "SHIFT_LIMIT" | "RULES" } {
  const updated = withManualShiftOverride(person, selection);
  if (person.originalShiftIds === undefined) delete updated.originalShiftIds;
  let candidate: EscalaInput;
  try {
    candidate = materializeManualShiftOverrides({ ...target, employees: [updated], shifts: [...shifts.values()], assignments: commitments });
  } catch (error) {
    if (!(error instanceof EscalaError)) throw error;
    return { reason: error.code === "ESCALA_SHIFT_LIMIT" ? "SHIFT_LIMIT" : "RULES" };
  }
  // Check the whole interval without creating attendance on any date.
  if (manualShiftIssues({ ...candidate, generationMode: "HOURS_ONLY" }).length || manualAssignmentIssues(candidate).length) return { reason: "RULES" };
  return { person: candidate.employees[0], shifts: candidate.shifts };
}

/** The clock each person actually worked with in the previous planning: manual choice first, then the grid. */
function previousClock(source: EscalaInput, person: EscalaEmployee, end: string, shifts: ReadonlyMap<string, EscalaShift>) {
  const manual = person.manualShiftOverrides?.find(choice => choice.effectiveFrom <= end && choice.effectiveUntil >= end);
  if (manual) return manualCatalogShift(manual);
  const dates = new Set(visibleDates(source));
  const worked = new Map<string, { shift: EscalaShift; days: number }>();
  for (const day of source.assignments) {
    if (day.employeeId !== person.id || day.kind !== "WORK" || !dates.has(day.date)) continue;
    const shift = day.shiftId ? shifts.get(day.shiftId) : undefined;
    const key = clockKey(shift);
    if (shift && key) worked.set(key, { shift, days: (worked.get(key)?.days ?? 0) + 1 });
  }
  return [...worked.values()].sort((a, b) => b.days - a.days)[0]?.shift ?? ownClock(person, shifts);
}

function uniqueByRegistration(input: EscalaInput) {
  const entries = new Map<string, EscalaEmployee | null>();
  for (const person of input.employees) {
    const key = person.registration.trim();
    if (key) entries.set(key, entries.has(key) ? null : person);
  }
  return entries;
}

/**
 * "PREVIOUS" keeps everyone's clock of the previous planning; people who were not in it keep the Base. With "BASE", only
 * a hand-picked clock is kept, for those whose Base clock does not complete the week, so it is not asked again.
 * Choices already carried (or already listed for review) are left as they are.
 */
export function adoptPreviousClocks(
  target: EscalaInput,
  source: EscalaInput,
  clockOrigin: EscalaClockOrigin | undefined,
  canUse: (person: EscalaEmployee, shift: EscalaShift) => boolean,
  notInherited: EscalaNotInheritedClock[],
): EscalaInput {
  const end = visibleDates(source).at(-1),
    begin = visibleDates(target)[0];
  if (!clockOrigin || !begin || !end) return target;
  const previous = uniqueByRegistration(source);
  const reviewed = new Set(notInherited.map(item => item.registration));
  const shifts: Shifts = new Map(target.shifts.map(shift => [shift.id, shift]));
  const previousShifts = new Map(source.shifts.map(shift => [shift.id, shift]));
  const planned = new Map<string, EscalaEmployee>();
  for (const [registration, person] of uniqueByRegistration(target)) {
    const old = previous.get(registration);
    if (
      !person ||
      !old ||
      reviewed.has(registration) ||
      !canAssignCatalogShift(person) ||
      !canAssignCatalogShift(old) ||
      old.activeFrom !== person.activeFrom ||
      (old.activeUntil && old.activeUntil < begin) ||
      (person.activeUntil && person.activeUntil < begin)
    )
      continue;
    const from = person.activeFrom > begin ? person.activeFrom : begin;
    if (from > target.endDate || manualShiftAt(person, from)) continue;
    const kept = clockOrigin === "BASE";
    if (
      kept &&
      (baseClockServes(target, person, shifts) || !old.manualShiftOverrides?.some(choice => choice.effectiveFrom <= end && choice.effectiveUntil >= end))
    )
      continue;
    const clock = previousClock(source, old, end, previousShifts);
    const key = clockKey(clock);
    if (!clock || !key || key === clockKey(ownClock(person, shifts))) continue;
    const leave = (reason: EscalaNotInheritedClock["reason"]) => {
      if (!kept) notInherited.push({ registration, name: person.name, reason });
    };
    if (!fitsWeeklyHours(target, person, clock)) {
      leave("RULES");
      continue;
    }
    if (!canUse(person, clock)) {
      leave("NOT_APPROVED");
      continue;
    }
    const marks = markingsFromShift(clock);
    if (!marks.ok) continue;
    const local = [...shifts.values()].find(shift => clockKey(shift) === key);
    const shiftId = local?.id ?? `previous-${marks.markings.join("").replaceAll(":", "")}`;
    const { effectiveFrom, effectiveUntil } = resolveManualShiftWindow(target, person, from);
    const carried = carryClockChoice(
      target,
      person,
      { catalogCode: null, shiftId, markings: marks.markings, effectiveFrom, effectiveUntil },
      shifts,
      target.assignments.filter(day => day.employeeId === person.id),
    );
    if ("reason" in carried) {
      leave(carried.reason);
      continue;
    }
    for (const shift of carried.shifts) shifts.set(shift.id, shift);
    planned.set(person.id, carried.person);
  }
  return planned.size ? { ...target, employees: target.employees.map(person => planned.get(person.id) ?? person), shifts: [...shifts.values()] } : target;
}
