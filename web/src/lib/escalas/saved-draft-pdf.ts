import { operationalDates } from "./dates";
import { isEscalaPlanningParticipant } from "./eligibility";
import type { EscalaWorkspace } from "./types";

export function canExportSavedDraftPdf({ status, input }: EscalaWorkspace): boolean {
  if (status !== "DRAFT" || !input.needsRegeneration || input.policy.maxConsecutiveWorkDays > 5) return false;
  const dates = new Set(operationalDates(input));
  const people = new Map(input.employees.filter(isEscalaPlanningParticipant).map(person => [person.id, person]));
  return input.assignments.some(day => {
    const person = people.get(day.employeeId);
    return person && dates.has(day.date) && day.date >= person.activeFrom && (!person.activeUntil || day.date <= person.activeUntil)
      && (day.kind === "WORK" || day.kind === "DUTY" || day.kind === "OFF");
  });
}
