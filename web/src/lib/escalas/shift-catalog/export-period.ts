import { operationalDates } from "../dates";
import { planningCompetence } from "../planning-calendar";
import type { EscalaInput } from "../types";

export function turnoExportCompetence(input: EscalaInput): string {
  return planningCompetence(input) ?? input.startDate.slice(0, 7);
}

/** Preserve established operational dates. Clip a legacy week to its export month. */
export function turnoExportPeriodInput(input: EscalaInput): EscalaInput {
  if (input.scheduleWorkbookDates || planningCompetence(input)) return input;
  const month = turnoExportCompetence(input);
  return { ...input, scheduleWorkbookDates: operationalDates(input).filter(date => date.startsWith(month)) };
}
