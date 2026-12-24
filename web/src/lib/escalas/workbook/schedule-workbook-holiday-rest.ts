import { operationalClosedHolidayDates } from "../calendar/calendar";
import { operationalDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { EscalaError } from "../errors";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { applyBranchRestCalendar } from "../rest/rest-configuration";
import type { EscalaAssignment, EscalaInput } from "../types";

export type WorkbookHolidayRestRemoval = Pick<EscalaAssignment, "employeeId" | "date">;
const key = (day: WorkbookHolidayRestRemoval) => `${day.employeeId}\0${day.date}`;
const invalid = () => {
  throw new EscalaError(
    403,
    "ESCALA_WORKBOOK_HOLIDAY_REST_INVALID",
    "A retirada da exceção deve manter o feriado e seus bloqueios. Confira a planilha novamente.",
  );
};

/** Only server-parsed FE cells may remove an approval; every other field stays protected. */
export function workbookHolidayRestBaseline(before: EscalaInput, after: EscalaInput, removals: readonly WorkbookHolidayRestRemoval[] = []): EscalaInput {
  if (!removals.length) return before;
  const pending = new Set(removals.map(key));
  if (pending.size !== removals.length) invalid();
  const dates = new Set(operationalDates(after));
  const closed = operationalClosedHolidayDates(applyBranchRestCalendar(before));
  const people = new Map(before.employees.map(person => [person.id, person]));
  const proposed = new Map(after.assignments.map(day => [key(day), day]));
  const assignments = before.assignments.map(day => {
    if (!pending.has(key(day))) return day;
    const person = people.get(day.employeeId);
    const training = before.trainingTransfers?.some(link => link.employeeId === day.employeeId && link.startDate <= day.date && link.endDate >= day.date);
    if (
      day.kind !== "HOLIDAY" ||
      !day.holidayRestApproved ||
      !dates.has(day.date) ||
      !closed.has(day.date) ||
      !person ||
      !isEscalaPlanningParticipant(person) ||
      person.activeFrom > day.date ||
      (person.activeUntil && person.activeUntil < day.date) ||
      training
    )
      invalid();
    const { holidayRestApproved: _approval, ...holiday } = day;
    if (stableEscalaJson(holiday) !== stableEscalaJson(proposed.get(key(day)))) invalid();
    pending.delete(key(day));
    return holiday;
  });
  if (pending.size) invalid();
  return { ...before, assignments };
}
