/**
 * FPRE136 records a Saturday clock of its own. When it has the same duration as the weekday clock with other marks,
 * a Saturday worked on the weekday clock is worked on the Saturday one. It is the person's standard clock, not an
 * alternative: `shiftIds` never receive it, and everything that learns or compares "the clock of a person" reverts it.
 * A shorter or longer Saturday is left alone, as is any clock chosen by hand or different from the FPRE136 weekday.
 */
import { manualCatalogShift, manualShiftAt } from "../shift-catalog/manual-shift";
import { dayOfWeek, workbookHistoryDates } from "../dates";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { markingKey, markingsFromShift, turnoClockWorkMinutes } from "../shift-catalog/domain";
import { readImportedClockMarks } from "../shift-catalog/export-clock-integrity";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift, EscalaValidation } from "../types";

const SATURDAY_SHIFT_PREFIX = "fpre136-sab-";
type Shifts = ReadonlyMap<string, EscalaShift>;
type Day = Pick<EscalaAssignment, "date" | "kind" | "shiftId">;

export function saturdayClock(person: EscalaEmployee): { weekday: TurnoClockMarks; saturday: TurnoClockMarks } | undefined {
  const source = person.sourceSchedule;
  const mode = effectiveScheduleMode(person);
  if (source?.report !== "FPRE136" || mode === "UNTIMED" || mode === "MISSING") return undefined;
  const weekday = readImportedClockMarks(source.weekday),
    saturday = readImportedClockMarks(source.saturday);
  if (!weekday || !saturday || markingKey(weekday) === markingKey(saturday)) return undefined;
  const total = (marks: TurnoClockMarks) => turnoClockWorkMinutes(marks).reduce((sum, minutes) => sum + minutes, 0);
  return total(saturday) > 0 && total(weekday) === total(saturday) ? { weekday, saturday } : undefined;
}

function geometry(shift: EscalaShift | undefined): string | undefined {
  const result = shift && markingsFromShift(shift);
  return result?.ok ? markingKey(result.markings) : undefined;
}

const allowedIds = (person: EscalaEmployee) => [...(person.manualShiftBaseIds ?? []), ...person.shiftIds];

/**
 * The weekday clock a Saturday one stands for, when this work is the automatic Saturday clock. A dated selection
 * (workbook or manual) of the FPRE136 weekday clock is that same standard clock, so it stands for Saturday too.
 */
function weekdayShiftId(person: EscalaEmployee, day: Day, shifts: Shifts): string | undefined {
  if (day.kind !== "WORK" || !day.shiftId || dayOfWeek(day.date) !== 5) return undefined;
  const clock = saturdayClock(person);
  const selected = manualShiftAt(person, day.date) ?? person.manualShiftByDate?.[day.date];
  const allowed = selected ? [selected] : allowedIds(person);
  if (!clock || allowed.includes(day.shiftId) || geometry(shifts.get(day.shiftId)) !== markingKey(clock.saturday)) return undefined;
  return allowed.find(id => geometry(shifts.get(id)) === markingKey(clock.weekday));
}

export function isSaturdayClockDay(person: EscalaEmployee, day: Day, shifts: Shifts): boolean {
  return weekdayShiftId(person, day, shifts) !== undefined;
}

/** Put the FPRE136 Saturday clock on unlocked Saturday work still using the FPRE136 weekday clock. */
export function applySaturdayClocks(input: EscalaInput, selected: (day: EscalaAssignment) => boolean = () => true): EscalaInput {
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const people = new Map(input.employees.map(person => [person.id, person]));
  const history = workbookHistoryDates(input);
  let changed = false;
  const assignments = input.assignments.map(day => {
    const person = people.get(day.employeeId);
    if (!person || day.kind !== "WORK" || !day.shiftId || day.locked === true || dayOfWeek(day.date) !== 5 || history.has(day.date) || !selected(day))
      return day;
    const clock = saturdayClock(person);
    if (!clock || geometry(shifts.get(day.shiftId)) !== markingKey(clock.weekday)) return day;
    const key = markingKey(clock.saturday);
    let shift = [...shifts.values()].find(candidate => geometry(candidate) === key);
    if (!shift) {
      // The workspace holds up to 120 clocks; past that the weekday one stays, as before.
      if (shifts.size >= 120) return day;
      shift = manualCatalogShift({
        catalogCode: null,
        shiftId: `${SATURDAY_SHIFT_PREFIX}${clock.saturday.join("").replaceAll(":", "")}`,
        markings: clock.saturday,
        effectiveFrom: day.date,
        effectiveUntil: day.date,
      });
      shifts.set(shift.id, shift);
    }
    changed = true;
    return { ...day, shiftId: shift.id };
  });
  return changed ? { ...input, assignments, shifts: [...shifts.values()] } : input;
}

/** The same input seen with one clock per person, for generation, inheritance and comparisons. */
export function revertSaturdayClocks(input: EscalaInput): EscalaInput {
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  let changed = false;
  const revert = <T extends Day>(person: EscalaEmployee, days: T[]): T[] =>
    days.map(day => {
      const shiftId = weekdayShiftId(person, day, shifts);
      if (!shiftId) return day;
      changed = true;
      return { ...day, shiftId };
    });
  const people = new Map(input.employees.map(person => [person.id, person]));
  const assignments = input.assignments.map(day => {
    const person = people.get(day.employeeId);
    return person ? revert(person, [day])[0] : day;
  });
  const employees = input.employees.map(person => ({
    ...person,
    history: revert(person, person.history),
    ...(person.planningHistory ? { planningHistory: revert(person, person.planningHistory) } : {}),
    ...(person.planningFuture ? { planningFuture: revert(person, person.planningFuture) } : {}),
  }));
  if (!changed) return input;
  const used = new Set([
    ...employees.flatMap(person => [
      ...allowedIds(person),
      ...(person.originalShiftIds ?? []),
      ...[...person.history, ...(person.planningHistory ?? []), ...(person.planningFuture ?? [])].map(day => day.shiftId),
    ]),
    ...assignments.map(day => day.shiftId),
  ]);
  return { ...input, employees, assignments, shifts: input.shifts.filter(shift => !shift.id.startsWith(SATURDAY_SHIFT_PREFIX) || used.has(shift.id)) };
}

/**
 * The scenario without the automatic Saturday clock. It follows the grade, so putting it on or taking it off a
 * Saturday never makes a proposal obsolete.
 */
export function withoutSaturdayClocks(input: EscalaInput): EscalaInput {
  const flat = revertSaturdayClocks(input);
  if (!flat.shifts.some(shift => shift.id.startsWith(SATURDAY_SHIFT_PREFIX))) return flat;
  const own = new Set(
    flat.employees.flatMap(person => [
      ...allowedIds(person),
      ...(person.originalShiftIds ?? []),
      ...(person.manualShiftOverrides ?? []).map(choice => choice.shiftId),
    ]),
  );
  return { ...flat, shifts: flat.shifts.filter(shift => !shift.id.startsWith(SATURDAY_SHIFT_PREFIX) || own.has(shift.id)) };
}

/**
 * Bring a proposal calculated on the reverted input back to the saved one: saved Saturday days that the proposal
 * kept return exactly as they were (locks included), and the other Saturday work receives the Saturday clock.
 */
export function restoreSaturdayClocks(saved: EscalaInput, proposal: EscalaInput, rejected: (day: EscalaAssignment) => boolean = () => false): EscalaInput {
  const key = (day: EscalaAssignment) => `${day.employeeId}\0${day.date}`;
  const reverted = revertSaturdayClocks(saved);
  const originals = new Map(saved.assignments.map(day => [key(day), day]));
  const neutral = new Map(reverted.assignments.map(day => [key(day), day]));
  const shifts = new Map([...proposal.shifts, ...saved.shifts].map(shift => [shift.id, shift]));
  const restored = new Set<string>();
  const assignments = proposal.assignments.map(day => {
    const old = originals.get(key(day)),
      flat = neutral.get(key(day));
    if (!old || !flat || old.shiftId === flat.shiftId || day.kind !== flat.kind || day.shiftId !== flat.shiftId) return day;
    restored.add(key(day));
    return old;
  });
  const savedPeople = new Map(saved.employees.map(person => [person.id, person]));
  const employees = proposal.employees.map(person => {
    const old = savedPeople.get(person.id);
    return old
      ? {
          ...person,
          history: old.history,
          ...(old.planningHistory ? { planningHistory: old.planningHistory } : {}),
          ...(old.planningFuture ? { planningFuture: old.planningFuture } : {}),
        }
      : person;
  });
  const referenced = new Set(
    [...assignments, ...employees.flatMap(person => [...person.history, ...(person.planningHistory ?? []), ...(person.planningFuture ?? [])])].map(
      day => day.shiftId,
    ),
  );
  const known = new Set(proposal.shifts.map(shift => shift.id));
  const added = [...referenced].flatMap(id => (id && !known.has(id) && shifts.has(id) ? [shifts.get(id) as EscalaShift] : []));
  return applySaturdayClocks({ ...proposal, employees, assignments, shifts: [...proposal.shifts, ...added] }, day => !restored.has(key(day)) && !rejected(day));
}

/** Where the Saturday clock would break a rule the proposal respected (rest between shifts, closing), keep the weekday one. */
export function restoreCheckedSaturdayClocks(
  saved: EscalaInput,
  proposal: EscalaInput,
  validate: (input: EscalaInput) => EscalaValidation,
): { input: EscalaInput; validation: EscalaValidation } {
  const input = restoreSaturdayClocks(saved, proposal);
  const validation = validate(input);
  if (input === proposal) return { input, validation };
  const signature = (issue: EscalaValidation["issues"][number]) => JSON.stringify([issue.code, issue.employeeId, issue.date]);
  const before = new Set(
    validate(proposal)
      .issues.filter(issue => issue.severity === "ERROR")
      .map(signature),
  );
  const broken = validation.issues.filter(issue => issue.severity === "ERROR" && !before.has(signature(issue)));
  if (!broken.length) return { input, validation };
  // Saturday is the culprit when the error is on it or on a neighbouring day of the same person.
  const near = (day: EscalaAssignment) =>
    broken.some(
      issue =>
        (!issue.employeeId || issue.employeeId === day.employeeId) && (!issue.date || Math.abs(Date.parse(issue.date) - Date.parse(day.date)) <= 86_400_000),
    );
  const checked = restoreSaturdayClocks(saved, proposal, near);
  return { input: checked, validation: validate(checked) };
}

/** A grid edit may carry the automatic Saturday clock; that is not an edit of the branch clocks. */
export function withoutAddedSaturdayShifts(previous: EscalaInput, next: EscalaInput): EscalaShift[] {
  const known = new Set(previous.shifts.map(shift => shift.id));
  const clocks = new Set(
    next.employees.flatMap(person => {
      const clock = saturdayClock(person);
      return clock ? [markingKey(clock.saturday)] : [];
    }),
  );
  return next.shifts.filter(shift => known.has(shift.id) || !shift.id.startsWith(SATURDAY_SHIFT_PREFIX) || !clocks.has(geometry(shift) ?? ""));
}

/** A workbook may bring either FPRE136 clock on a Saturday; both mean the person's standard one. */
export function withWeekdayClockOnSaturdays<T extends { registration: string; employeeId?: string; clocks: Map<string, TurnoClockMarks> }>(
  input: EscalaInput,
  rows: T[],
): T[] {
  const people = new Map(input.employees.map(person => [person.registration, person]));
  const byId = new Map(input.employees.map(person => [person.id, person]));
  return rows.map(row => {
    const person = byId.get(row.employeeId ?? "") ?? people.get(row.registration),
      clock = person && saturdayClock(person);
    if (!clock) return row;
    const saturday = markingKey(clock.saturday);
    const clocks = new Map([...row.clocks].map(([date, marks]) => [date, dayOfWeek(date) === 5 && markingKey(marks) === saturday ? clock.weekday : marks]));
    return { ...row, clocks };
  });
}
