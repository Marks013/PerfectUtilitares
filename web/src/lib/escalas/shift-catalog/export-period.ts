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

const exportDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
});

export function turnoExportToday(now = new Date()): string {
  return exportDate.format(now);
}

export function turnoExportRosterAbsenceIds(input: EscalaInput, today: string): Set<string> {
  const absences = new Map<string, Set<string>>();
  for (const { employeeId, date, kind } of input.assignments) {
    if (kind !== "ABSENCE") continue;
    const days = absences.get(employeeId) ?? new Set<string>();
    days.add(date);
    absences.set(employeeId, days);
  }
  const dates = operationalDates(input);
  return new Set(input.employees.flatMap(person => {
    const days = absences.get(person.id);
    if (!days) return [];
    const active = (date: string) => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil);
    if (active(today) && days.has(today)) return [person.id];
    const inScope = dates.filter(active);
    return inScope.length && inScope.every(date => days.has(date)) ? [person.id] : [];
  }));
}
