import { operationalDates } from "../dates";
import { operationalEscalaInput } from "../roster/eligibility";
import { EscalaError } from "../errors";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { isHoursReferenceOnly } from "../hours/hours-reference";
import type { OperationalReportContext } from "./operational-report-contracts";
import { compareSectors } from "../presentation/order";
import { isCivilMonthPeriod, isPayrollPeriod, planningCompetence } from "../calendar/planning-calendar";
import type { EscalaInput, EscalaWorkspace } from "../types";

/** Use the same cycle limits in the filter and in the operational PDF. */
export function reportSectorsInDates(input: Pick<EscalaInput, "employees" | "demands">, dates: readonly string[], encOnly: boolean) {
  const sectors = new Set<string>();
  for (const person of input.employees) {
    if (
      person.sector.trim() &&
      (!encOnly || (person.planningEnabled !== false && effectiveScheduleMode(person) === "UNTIMED")) &&
      dates.some(date => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil))
    )
      sectors.add(person.sector);
  }
  if (!encOnly) {
    const included = new Set(dates);
    for (const demand of input.demands) if (demand.sector.trim() && included.has(demand.date)) sectors.add(demand.sector);
  }
  return [...sectors];
}

/** Shared by the browser and route: report queries must address the same saved operating calendar. */
export function operationalReportContext(workspace: EscalaWorkspace): OperationalReportContext {
  const input = operationalEscalaInput(workspace.input);
  const month = isPayrollPeriod(input)
    ? planningCompetence(input)
    : (input.visibleMonth ?? (isCivilMonthPeriod(input) ? input.startDate.slice(0, 7) : undefined));
  if (!month) throw new EscalaError(409, "ESCALA_REPORT_MONTH_REQUIRED", "Selecione uma grade com período mensal definido");
  const reportDates = operationalDates(input);
  const visible = new Set(reportDates);
  return {
    workspaceId: workspace.id,
    revision: workspace.revision,
    visibleMonth: month,
    reportDates,
    ...(input.scheduleWorkbookDates ? { workbookDates: input.scheduleWorkbookDates } : {}),
    generationMode: input.generationMode ?? "DAYS_AND_HOURS",
    hasRoster:
      !isHoursReferenceOnly(input) &&
      input.assignments.some(day => visible.has(day.date) && (day.kind === "WORK" || day.kind === "OFF" || day.kind === "DUTY")),
    sectors: [...new Set([...input.employees.map(person => person.sector), ...input.demands.map(demand => demand.sector)])].sort(compareSectors),
  };
}
