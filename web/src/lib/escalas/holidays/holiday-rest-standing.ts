import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { missingClosedHolidayAssignments } from "../calendar/closed-holiday-assignments";
import { ignoresHolidayRestApproval } from "./holiday-rest-approval";
import type { EscalaInput } from "../types";

const stillActive = (person: EscalaInput["employees"][number], input: EscalaInput) =>
  isEscalaPlanningParticipant(person) && (!person.activeUntil || person.activeUntil >= input.startDate);

/**
 * A standing holiday-rest authorization is the administrator's decision for one person, kept until turned off.
 * The next monthly draft inherits it only from a published month of the same branch and registration, while the
 * person is still active, and only where the closed-holiday cell is empty. Absences, locked or edited days, and
 * realocações are never overwritten. Turning it off in any later draft stops the inheritance.
 */
export function inheritStandingHolidayRest(target: EscalaInput, source: EscalaInput, sourceStatus: "DRAFT" | "PUBLISHED" | undefined): EscalaInput {
  if (sourceStatus !== "PUBLISHED" || target.branchCode !== source.branchCode || target.generationMode === "HOURS_ONLY") return target;
  const granted = new Set(
    source.employees.filter(person => person.holidayRestStanding === true && stillActive(person, source)).map(person => person.registration.trim()),
  );
  if (!granted.size) return target;
  const inherited = new Set<string>();
  const employees = target.employees.map(person => {
    if (person.holidayRestStanding !== undefined || !stillActive(person, target) || !granted.has(person.registration.trim())) return person;
    inherited.add(person.id);
    return { ...person, holidayRestStanding: true };
  });
  if (!inherited.size) return target;
  const withFlag = { ...target, employees };
  const training = (id: string, date: string) =>
    (target.trainingTransfers ?? []).some(item => item.employeeId === id && item.startDate <= date && date <= item.endDate);
  const approved = missingClosedHolidayAssignments(withFlag, inherited)
    .filter(day => !training(day.employeeId, day.date) && !ignoresHolidayRestApproval(target, day.date))
    .map(day => ({ ...day, holidayRestApproved: true as const }));
  return { ...withFlag, assignments: [...withFlag.assignments, ...approved] };
}
