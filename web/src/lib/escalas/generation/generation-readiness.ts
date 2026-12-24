import { clockSuggestionDisabled, suggestsClocks } from "../hours/clock-suggestion";
import { dateRange, workbookOptionalHistoryDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { EscalaError } from "../errors";
import { fpre136ClockPolicy } from "../imports/fpre136-clock-policy";
import { isHoursReferenceOnly } from "../hours/hours-reference";
import { scheduledMonth } from "../monthly/monthly-creation";
import { isMonthlyPlanningPeriod } from "../calendar/planning-calendar";
import type { EscalaInput } from "../types";

/** The 42-hour journey suggests rests only; the combined and clock-only modes are refused before any calculation. */
function assertClockSuggestionAllowed(input: EscalaInput): void {
  if (clockSuggestionDisabled(input) && suggestsClocks(input)) {
    throw new EscalaError(
      422,
      "ESCALA_CLOCK_SUGGESTION_DISABLED",
      "Na jornada de 42 horas a sugestão de horários está desativada. Em “O que gerar?”, escolha “Só folgas”: a geração sugere as folgas e mantém os horários cadastrados.",
    );
  }
}

export function assertImportedClockSuggestionAllowed(input: EscalaInput, preserveAll: boolean): void {
  if (input.generationMode === "HOURS_ONLY" && preserveAll) {
    throw new EscalaError(
      422,
      "ESCALA_IMPORTED_CLOCKS_ACTIVE",
      "A jornada escolhida coincide com a base importada. Use “Só folgas” para gerar a grade com os horários oficiais.",
    );
  }
}

/** Reject incompatible input before reserving a calculation, and again before solving. */
export function assertGenerationRosterReady(input: EscalaInput, officialFpre136EmployeeIds?: readonly string[]): void {
  if (!isMonthlyPlanningPeriod(input) && scheduledMonth(input)) {
    throw new EscalaError(
      409,
      "ESCALA_CIVIL_MONTH_REQUIRED",
      "Este rascunho inclui dias de outro mês. Crie um rascunho só deste mês antes de gerar uma proposta. O original foi preservado.",
    );
  }
  assertClockSuggestionAllowed(input);
  if (input.generationMode !== "HOURS_ONLY") return;
  assertImportedClockSuggestionAllowed(input, fpre136ClockPolicy(input, officialFpre136EmployeeIds).preserveAll);
  if (isHoursReferenceOnly(input)) return;
  const existing = new Set(input.assignments.map(day => `${day.employeeId}\0${day.date}`));
  const optionalHistory = workbookOptionalHistoryDates(input);
  const dates = dateRange(input.startDate, input.endDate).filter(date => !optionalHistory.has(date));
  const incomplete = input.employees.some(
    person =>
      isEscalaPlanningParticipant(person) &&
      dates.some(date => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil) && !existing.has(`${person.id}\0${date}`)),
  );
  if (incomplete)
    throw new EscalaError(
      422,
      "ESCALA_HOURS_BASELINE_INCOMPLETE",
      "A grade está incompleta. Complete os dias ou gere folgas e horários antes de ajustar somente os horários; nenhum dia foi inventado.",
    );
}
