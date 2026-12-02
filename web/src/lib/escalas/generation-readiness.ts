import { dateRange, workbookOptionalHistoryDates } from "./dates";
import { isEscalaPlanningParticipant } from "./eligibility";
import { EscalaError } from "./errors";
import { isHoursReferenceOnly } from "./hours-reference";
import { scheduledMonth } from "./monthly-creation";
import { isCivilMonthPeriod } from "./planning-calendar";
import type { EscalaInput } from "./types";

/** Reject incompatible input before reserving a calculation, and again before solving. */
export function assertGenerationRosterReady(input: EscalaInput): void {
  if (!isCivilMonthPeriod(input) && scheduledMonth(input)) {
    throw new EscalaError(409, "ESCALA_CIVIL_MONTH_REQUIRED", "Este rascunho inclui dias de outro mês. Crie um rascunho só deste mês antes de gerar uma proposta. O original foi preservado.");
  }
  if (input.generationMode !== "HOURS_ONLY" || isHoursReferenceOnly(input)) return;
  const existing = new Set(input.assignments.map(day => `${day.employeeId}\0${day.date}`));
  const optionalHistory = workbookOptionalHistoryDates(input);
  const dates = dateRange(input.startDate, input.endDate).filter(date => !optionalHistory.has(date));
  const incomplete = input.employees.some(person => isEscalaPlanningParticipant(person) && dates.some(date =>
    date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil)
    && !existing.has(`${person.id}\0${date}`)));
  if (incomplete) throw new EscalaError(422, "ESCALA_HOURS_BASELINE_INCOMPLETE", "A grade está incompleta. Complete os dias ou gere folgas e horários antes de ajustar somente os horários; nenhum dia foi inventado.");
}
