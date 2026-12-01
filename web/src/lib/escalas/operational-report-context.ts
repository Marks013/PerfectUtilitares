import { monthBounds, operationalDates, visibleDates } from "./dates";
import { operationalEscalaInput } from "./eligibility";
import { EscalaError } from "./errors";
import { isHoursReferenceOnly } from "./hours-reference";
import type { OperationalReportContext } from "./operational-report-contracts";
import { compareSectors } from "./order";
import type { EscalaWorkspace } from "./types";

/** Shared by the browser and route: report queries must address the same saved operating calendar. */
export function operationalReportContext(workspace: EscalaWorkspace): OperationalReportContext {
  const input = operationalEscalaInput(workspace.input), dates = visibleDates(input);
  const months = [...new Set(dates.map(date => date.slice(0, 7)))], period = new Set(dates);
  const inferred = months.length === 1 ? months[0] : null, bounds = inferred ? monthBounds(inferred) : null;
  const month = input.visibleMonth ?? (bounds && period.has(bounds.startDate) && period.has(bounds.endDate) ? inferred : null);
  if (!month) throw new EscalaError(409, "ESCALA_REPORT_MONTH_REQUIRED", "Selecione uma grade com mês visível definido");
  const reportDates = operationalDates(input).filter(date => date.startsWith(month + "-"));
  const visible = new Set(reportDates);
  return { workspaceId: workspace.id, revision: workspace.revision, visibleMonth: month, reportDates,
    ...(input.scheduleWorkbookDates ? { workbookDates: input.scheduleWorkbookDates } : {}),
    generationMode: input.generationMode ?? "DAYS_AND_HOURS",
    hasRoster: !isHoursReferenceOnly(input) && input.assignments.some(day => visible.has(day.date) && (day.kind === "WORK" || day.kind === "OFF" || day.kind === "DUTY")),
    sectors: [...new Set([...input.employees.map(person => person.sector), ...input.demands.map(demand => demand.sector)])].sort(compareSectors) };
}
