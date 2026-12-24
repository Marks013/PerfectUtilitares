import { addDays, dayOfWeek, isDate, weekStart } from "../dates";
import { sortEmployees } from "../presentation/order";
import type { EscalaAssignment, EscalaInput } from "../types";
import { SUPERMARKET_CCT } from "../validation/labor-rules";

/**
 * Explicit planning commitments from approved fixed days, not attendance history.
 * Preserve these reservations when the following period is published.
 */
export function fixedBoundaryReservations(input: EscalaInput): EscalaAssignment[] {
  if (!isDate(input.endDate) || addDays(weekStart(input.endDate, input), 6) !== input.endDate) return [];
  const monday = addDays(input.endDate, 1);
  if (
    (!input.policy.holidayRestAllowed || input.policy.normativeProfile === SUPERMARKET_CCT) &&
    input.policy.holidayDates.includes(monday) &&
    dayOfWeek(monday) !== 6
  )
    return [];
  const sundayOffs = new Set(input.assignments.filter(item => item.date === input.endDate && item.kind === "OFF").map(item => item.employeeId));
  return sortEmployees(input.employees)
    .filter(
      person =>
        person.planningEnabled !== false &&
        person.offPattern === "CONSECUTIVE" &&
        (person.offMode === "FIXED" || person.offMode === "MIXED") &&
        person.fixedOffDays.includes(dayOfWeek(monday)) &&
        person.activeFrom <= input.endDate &&
        (!person.activeUntil || person.activeUntil >= monday) &&
        sundayOffs.has(person.id) &&
        !(person.planningFuture ?? []).some(day => day.date === monday && day.kind !== "OFF"),
    )
    .map(person => ({ employeeId: person.id, date: monday, kind: "OFF", locked: true }));
}
