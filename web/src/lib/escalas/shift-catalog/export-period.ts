import { operationalDates } from "../dates";
import { planningCompetence } from "../calendar/planning-calendar";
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

const exportDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function turnoExportToday(now = new Date()): string {
  return exportDate.format(now);
}
