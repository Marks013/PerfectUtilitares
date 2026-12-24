import { operationalDates } from "../dates";
import { manualCalendarProtection } from "../roster/manual-roster-edit";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "../types";

export const hasNoClock = (person: Pick<EscalaEmployee, "scheduleMode">) => person.scheduleMode === "UNTIMED" || person.scheduleMode === "MISSING";

/** Without clock control a workday is presence only: the day is kept, the shift leaves it. */
export function presenceDay(entry: EscalaAssignment): EscalaAssignment {
  if (entry.kind !== "WORK") return entry;
  const { shiftId: _shiftId, ...day } = entry;
  return { ...day, kind: "DUTY" };
}

/** Dated clock choices have no meaning once the person has no clock at all. */
export function withoutDatedClocks(person: EscalaEmployee): EscalaEmployee {
  const { manualShiftOverrides: _overrides, manualShiftBaseIds: _bases, manualShiftByDate: _byDate, ...rest } = person;
  return rest;
}

/** A manual change may only touch visible, open days; history and closures stay as saved. */
export function presenceDaysFor(input: EscalaInput, person: EscalaEmployee): EscalaAssignment[] {
  if (!hasNoClock(person)) return input.assignments;
  const visible = new Set(operationalDates(input));
  const closed = manualCalendarProtection(input);
  return input.assignments.map(day => (day.employeeId === person.id && visible.has(day.date) && !closed.has(day.date) ? presenceDay(day) : day));
}
