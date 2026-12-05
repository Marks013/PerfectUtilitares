import { operationalDates } from "./dates";
import { operationalEscalaInput } from "./eligibility";
import { EscalaError } from "./errors";
import { isHoursReferenceOnly } from "./hours-reference";
import type { OperationalReportContext } from "./operational-report-contracts";
import { compareSectors } from "./order";
import { isCivilMonthPeriod, isPayrollPeriod, planningCompetence } from "./planning-calendar";
import type { EscalaWorkspace } from "./types";

/** Shared by the browser and route: report queries must address the same saved operating calendar. */
export function operationalReportContext(workspace: EscalaWorkspace): OperationalReportContext {
  const input = operationalEscalaInput(workspace.input);
  const month = isPayrollPeriod(input) ? planningCompetence(input)
    : input.visibleMonth ?? (isCivilMonthPeriod(input) ? input.startDate.slice(0, 7) : undefined);
  if (!month) throw new EscalaError(409, "ESCALA_REPORT_MONTH_REQUIRED", "Selecione uma grade com período mensal definido");
  const reportDates = operationalDates(input);
  const visible = new Set(reportDates);
  return { workspaceId: workspace.id, revision: workspace.revision, visibleMonth: month, reportDates,
    ...(input.scheduleWorkbookDates ? { workbookDates: input.scheduleWorkbookDates } : {}),
    generationMode: input.generationMode ?? "DAYS_AND_HOURS",
    hasRoster: !isHoursReferenceOnly(input) && input.assignments.some(day => visible.has(day.date) && (day.kind === "WORK" || day.kind === "OFF" || day.kind === "DUTY")),
    sectors: [...new Set([...input.employees.map(person => person.sector), ...input.demands.map(demand => demand.sector)])].sort(compareSectors) };
}
