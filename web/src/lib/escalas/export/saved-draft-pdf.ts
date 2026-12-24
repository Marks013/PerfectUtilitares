import { operationalDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import type { EscalaWorkspace } from "../types";

export function canExportSavedDraftPdf({ status, input, validation }: EscalaWorkspace): boolean {
  if (status !== "DRAFT" || input.policy.maxConsecutiveWorkDays > 5) return false;
  const weeklyHoursError = validation.issues.some(issue => issue.severity === "ERROR" && (issue.code === "WEEKLY_MINUTES" || issue.code === "WEEKLY_LIMIT"));
  if (!input.needsRegeneration && !weeklyHoursError) return false;
  const dates = new Set(operationalDates(input));
  const people = new Map(input.employees.filter(isEscalaPlanningParticipant).map(person => [person.id, person]));
  return input.assignments.some(day => {
    const person = people.get(day.employeeId);
    return (
      person &&
      dates.has(day.date) &&
      day.date >= person.activeFrom &&
      (!person.activeUntil || day.date <= person.activeUntil) &&
      (day.kind === "WORK" || day.kind === "DUTY" || day.kind === "OFF")
    );
  });
}
