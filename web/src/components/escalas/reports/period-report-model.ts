import { addDays, dateRange, monthBounds, operationalDates, visibleDates } from "@/lib/escalas/dates";
import { operationalEscalaInput } from "@/lib/escalas/roster/eligibility";
import { isHoursReferenceOnly } from "@/lib/escalas/hours/hours-reference";
import { reportSectorsInDates } from "@/lib/escalas/reports/operational-report-context";
import { OPERATIONAL_REPORT_SECTIONS } from "@/lib/escalas/reports/operational-report-contracts";
import { compareSectors } from "@/lib/escalas/presentation/order";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { planPeriod } from "../plan/plan-selector";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";

function monthlyPlan(plan: WorkspaceSummary) {
  try {
    const dates = visibleDates(plan.input),
      period = planPeriod(plan);
    const bounds = monthBounds(period.key);
    return dates[0] === bounds.startDate && dates.at(-1) === bounds.endDate ? period : null;
  } catch {
    return null;
  }
}

export function periodReportCandidates(workspace: EscalaWorkspace, plans: readonly WorkspaceSummary[]) {
  const current = monthlyPlan(workspace);
  if (!current) return [];
  const bounds = monthBounds(current.key);
  const neighbors = [addDays(bounds.startDate, -1).slice(0, 7), addDays(bounds.endDate, 1).slice(0, 7)];
  return plans
    .flatMap(plan => {
      if (plan.id === workspace.id) return [];
      const period = monthlyPlan(plan);
      return period && period.branch === current.branch && neighbors.includes(period.key) ? [{ plan, period }] : [];
    })
    .sort((a, b) => a.period.key.localeCompare(b.period.key) || b.plan.revision - a.plan.revision || a.plan.id.localeCompare(b.plan.id));
}

export function periodReportPreview(workspace: EscalaWorkspace, other: EscalaWorkspace, encOnly: boolean) {
  const candidate = periodReportCandidates(workspace, [other])[0];
  if (!candidate) return null;
  const current = planPeriod(workspace);
  const ascending = current.key < candidate.period.key;
  const first = ascending ? workspace : other,
    second = ascending ? other : workspace;
  const firstMonth = ascending ? current.key : candidate.period.key;
  const secondMonth = ascending ? candidate.period.key : current.key;
  const startDate = `${firstMonth}-21`,
    endDate = `${secondMonth}-20`;
  const sources = [first, second].map((source, index) => {
    const month = index === 0 ? firstMonth : secondMonth,
      input = operationalEscalaInput(source.input);
    const expected = index === 0 ? dateRange(startDate, monthBounds(firstMonth).endDate) : dateRange(monthBounds(secondMonth).startDate, endDate);
    const available = new Set(operationalDates(input));
    const dates = expected.filter(day => available.has(day)),
      missing = expected.filter(day => !available.has(day));
    const referencesOnly = isHoursReferenceOnly(input);
    const hasRoster =
      !referencesOnly &&
      input.assignments.some(
        day => day.date.startsWith(month) && available.has(day.date) && (day.kind === "OFF" || day.kind === "WORK" || day.kind === "DUTY"),
      );
    const sectors = reportSectorsInDates(input, expected, encOnly);
    return { source, month, dates, missing, referencesOnly, hasRoster, sectors };
  });
  const sectors = [...new Set(sources.flatMap(source => source.sectors).filter(sector => sector.trim()))].sort(compareSectors);
  const timedDates = sources.filter(source => source.hasRoster).flatMap(source => source.dates);
  const bothHaveRoster = sources.every(source => source.hasRoster);
  const sections = OPERATIONAL_REPORT_SECTIONS.filter(section => {
    if (section === "journeys" || section === "variants") return true;
    if (section === "summary" || section === "calendar") return bothHaveRoster;
    return !encOnly && timedDates.length > 0;
  });
  return { sources, startDate, endDate, sectors, timedDates, sections, bothHaveRoster, referencesOnly: sources.some(source => source.referencesOnly) };
}

export function periodReportPlanLabel(plan: WorkspaceSummary) {
  return `${planPeriod(plan).label} · ${plan.status === "PUBLISHED" ? "Publicado" : "Rascunho"} · revisão ${plan.revision}`;
}

export function periodReportDaySectors(preview: NonNullable<ReturnType<typeof periodReportPreview>>, day: string) {
  const source = preview.sources.find(({ dates }) => dates.includes(day))?.source;
  return source ? reportSectorsInDates(operationalEscalaInput(source.input), [day], false).sort(compareSectors) : [];
}
