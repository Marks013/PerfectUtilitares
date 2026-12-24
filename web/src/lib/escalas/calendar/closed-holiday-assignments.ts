import { operationalClosedHolidayDates } from "./calendar";
import { addDays, operationalDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import type { EscalaAssignment, EscalaInput } from "../types";

const key = (employeeId: string, date: string) => `${employeeId}\0${date}`;

/** Only closed holidays with an empty cell, never a rest or absence rewrite. */
export function missingClosedHolidayAssignments(input: EscalaInput, employeeIds?: ReadonlySet<string>): EscalaAssignment[] {
  const closed = operationalClosedHolidayDates(input);
  if (!closed.size || employeeIds?.size === 0) return [];
  const dates = operationalDates(input).filter(date => closed.has(date));
  if (!dates.length) return [];
  const marks = new Map<string, EscalaAssignment>();
  const overnightShifts = new Set(input.shifts.filter(shift => shift.segments.some(segment => segment.end > 1440)).map(shift => shift.id));
  for (const person of input.employees) {
    for (const mark of [...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? [])]) {
      marks.set(key(mark.employeeId, mark.date), mark);
    }
  }
  for (const mark of input.assignments) marks.set(key(mark.employeeId, mark.date), mark);
  const days = dates.map(date => ({ date, previousDate: addDays(date, -1) }));
  const missing: EscalaAssignment[] = [];
  for (const person of input.employees) {
    if ((employeeIds && !employeeIds.has(person.id)) || !isEscalaPlanningParticipant(person)) continue;
    for (const { date, previousDate } of days) {
      if (date < person.activeFrom || (person.activeUntil && date > person.activeUntil) || marks.has(key(person.id, date))) continue;
      const previous = marks.get(key(person.id, previousDate));
      if (previous?.kind === "WORK" && previous.shiftId && overnightShifts.has(previous.shiftId)) continue;
      missing.push({ employeeId: person.id, date, kind: "HOLIDAY" });
    }
  }
  return missing;
}

export function completeClosedHolidaysForNewEmployees(previous: EscalaInput, next: EscalaInput): EscalaInput {
  const existing = new Set(previous.employees.map(person => person.id));
  const added = new Set(next.employees.filter(person => !existing.has(person.id)).map(person => person.id));
  const missing = missingClosedHolidayAssignments(next, added);
  return missing.length ? { ...next, assignments: [...next.assignments, ...missing] } : next;
}

/** Admit only canonical, newly filled cells; all other edits use the original protections. */
export function closedHolidayCompletionBaseline(previous: EscalaInput, next: EscalaInput): EscalaInput {
  const expected = missingClosedHolidayAssignments(previous);
  if (!expected.length) return previous;
  const plainHoliday = new Set(
    next.assignments.filter(mark => mark.kind === "HOLIDAY" && Object.keys(mark).length === 3).map(mark => key(mark.employeeId, mark.date)),
  );
  const requested = expected.filter(mark => plainHoliday.has(key(mark.employeeId, mark.date)));
  if (!requested.length) return previous;
  const requestedKeys = new Set(requested.map(mark => key(mark.employeeId, mark.date)));
  const candidate = { ...next, assignments: next.assignments.filter(mark => !requestedKeys.has(key(mark.employeeId, mark.date))) };
  const stillAllowed = new Set(missingClosedHolidayAssignments(candidate).map(mark => key(mark.employeeId, mark.date)));
  const accepted = requested.filter(mark => stillAllowed.has(key(mark.employeeId, mark.date)));
  return accepted.length ? { ...previous, assignments: [...previous.assignments, ...accepted] } : previous;
}
