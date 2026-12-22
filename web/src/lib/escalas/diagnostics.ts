import { dateRange, operationalDates } from "./dates";
import type { EscalaInput, EscalaIssue } from "./types";
import { buildCoveragePresence, coverageAt, coverageTimeline, type CoveragePresence } from "./coverage-presence";
import { NIGHT_CREDIT_NOTICE } from "./reference-notices";

export type CoverageGap = {
  date: string; sector: string; role?: string; start: number; end: number;
  present: number; minimum: number; missing: number; estimated: boolean;
};
export type EscalaDiagnosticNotice = {
  code: string; severity: EscalaIssue["severity"]; label: string; message: string; count: number;
  dates: string[]; employeeIds: string[]; global: boolean;
  /** Datas de cada pessoa: um aviso geral reúne várias, e a lista mostra uma linha por pessoa. */
  datesByEmployee: Record<string, string[]>;
};

const globalNotices: Record<string, { code?: string; label: string; message: string }> = {
  DAY_PENDING: { label: "Escala ainda não gerada", message: "Gere a proposta para definir trabalho e folgas." },
  SHORT_REFERENCE_PRESERVED: { label: "Referências curtas", message: "A duração original foi mantida, sem ampliação automática. A carga contratual individual não foi presumida; confira antes da aplicação." },
  HISTORY_UNVERIFIED: { label: "Continuidade anterior", message: "Histórico anterior não conferido. A continuidade usa apenas os registros disponíveis; nenhuma folga anterior foi presumida." },
  MISSING_SCHEDULE: { code: "SCHEDULE_UNVERIFIED", label: "Horários não apurados", message: "Há pessoas planejadas por presença diária. Horas, intervalos e cobertura horária dessas pessoas não foram apurados." },
  UNTIMED_REST_UNVERIFIED: { code: "SCHEDULE_UNVERIFIED", label: "Horários não apurados", message: "Há pessoas planejadas por presença diária. Horas, intervalos e cobertura horária dessas pessoas não foram apurados." },
  NIGHT_RULE_PENDING: { code: "NIGHT_REVIEW", label: "Horários noturnos", message: "As referências noturnas exigem conferência específica; os minutos civis não representam a hora noturna reduzida." },
  NIGHT_CREDIT_PENDING: { code: "NIGHT_REVIEW", label: "Horários noturnos", message: NIGHT_CREDIT_NOTICE },
  POLICY_PENDING: { label: "Regras da filial", message: "Norma e responsável pela conferência ainda não informados. A proposta apoia a revisão, sem certificar conformidade." },
  POLICY_VALIDITY: { label: "Vigência das regras", message: "A norma informada não abrange todo o período do planejamento." },
  COVERAGE_REVIEW_PENDING: { label: "Cobertura estimada", message: "A cobertura automática estima a distribuição da equipe; não comprova a necessidade operacional." },
  COVERAGE_PENDING: { label: "Cobertura não definida", message: "Parte do período ou dos setores não tem faixas de referência. A conferência de cobertura considera somente as faixas existentes." },
  COMPENSATION_REQUIRED: { label: "Distribuição acima de oito horas", message: "Há jornadas propostas acima de oito horas sem compensação confirmada. Essa autorização não foi presumida." },
  COLLECTIVE_AGREEMENT_REQUIRED: { label: "Acordo coletivo", message: "A distribuição acima de oito horas na transição depende de instrumento coletivo vigente ainda não conferido." },
  CCT_SUNDAY_CERTIFICATE: { label: "Autorização para domingos", message: "Há trabalho proposto aos domingos sem certidão sindical conferida para a filial." },
  CCT_HOLIDAY_CERTIFICATE: { label: "Autorização para feriados", message: "Há trabalho proposto em feriados sem certidão sindical conferida para a filial." },
  CCT_NIGHT_CERTIFICATE: { label: "Autorização após vinte horas", message: "Há prorrogação ou trabalho noturno após vinte horas sem certidão sindical conferida." },
  CCT_VALIDITY: { label: "Vigência do instrumento coletivo", message: "O planejamento ultrapassa a vigência do instrumento coletivo informado." },
  SUNDAY_RULE_PENDING: { label: "Revezamento dominical", message: "Há pessoas com regra dominical ainda não conferida. O cargo, sozinho, não comprova o enquadramento." },
  TRANSITION_WEEK_PENDING: { label: "Semana de transição", message: "Há semana que atravessa mudança de carga. Confira o limite aplicado à semana completa; nenhum rateio diário foi presumido." },
};
const issueLabels: Record<string, string> = {
  WORK_STREAK: "Sequência de trabalho", INTER_SHIFT_REST: "Descanso entre jornadas", WEEKLY_REST: "Repouso semanal",
  CONSECUTIVE_OFF: "Folgas consecutivas", DAY_PENDING: "Dia sem definição", MEAL_INTERVAL: "Intervalo para refeição",
  CLOSED_DATE: "Trabalho em data fechada", HOLIDAY_WORK: "Trabalho em feriado", HOLIDAY_REST: "Descanso em feriado",
};
const coverageCodes = new Set(["COVERAGE_DEFICIT", "ESTIMATED_COVERAGE_GAP"]);

/** Recalculate exact slices instead of trying to recover an interval from a prose warning. */
function coverageGaps(input: EscalaInput, visible: ReadonlySet<string>, index: CoveragePresence): CoverageGap[] {
  type Demand = EscalaInput["demands"][number];
  const sectorDayKey = ({ date, sector }: Demand) => `${date}\0${sector}`;
  const groups = new Map<string, { demand: Demand; demands: Demand[] }>();
  const demandsBySectorDay = new Map<string, Demand[]>();
  for (const demand of input.demands) {
    if (!visible.has(demand.date)) continue;
    const sectorDay = sectorDayKey(demand);
    const sectorDemands = demandsBySectorDay.get(sectorDay) ?? [];
    sectorDemands.push(demand);
    demandsBySectorDay.set(sectorDay, sectorDemands);
    // Zero-minimum references still contribute endpoints to the timeline.
    if (demand.minimum <= 0) continue;
    const key = JSON.stringify([demand.date, demand.sector, demand.role ?? "", demand.estimated === true]);
    const group = groups.get(key) ?? { demand, demands: [] };
    group.demands.push(demand); groups.set(key, group);
  }
  const gaps: CoverageGap[] = [];
  const timelineCache = new Map<string, ReturnType<typeof coverageTimeline>>();
  for (const { demand, demands } of groups.values()) {
    const key = sectorDayKey(demand);
    let timeline = timelineCache.get(key);
    if (!timeline) {
      const local = { ...input, demands: demandsBySectorDay.get(key) ?? [] };
      timeline = coverageTimeline(local, demand.date, demand.sector, index);
      timelineCache.set(key, timeline);
    }
    let previous: CoverageGap | undefined;
    for (const slice of timeline) {
      const references = demands.filter(item => item.start <= slice.start && item.end >= slice.end);
      if (!references.length) { previous = undefined; continue; }
      const minimum = Math.max(...references.map(item => item.minimum));
      const present = coverageAt(index, demand.date, demand.sector, slice.start, demand.role).length;
      if (present >= minimum) { previous = undefined; continue; }
      if (previous && previous.end === slice.start && previous.present === present && previous.minimum === minimum) previous.end = slice.end;
      else {
        previous = { date: demand.date, sector: demand.sector, ...(demand.role ? { role: demand.role } : {}), start: slice.start, end: slice.end, present, minimum, missing: minimum - present, estimated: demand.estimated === true };
        gaps.push(previous);
      }
    }
  }
  return gaps.sort((left, right) => left.sector.localeCompare(right.sector, "pt-BR") || (left.role ?? "").localeCompare(right.role ?? "", "pt-BR") || left.date.localeCompare(right.date) || left.start - right.start || left.end - right.end || Number(left.estimated) - Number(right.estimated));
}

/** Concise operational view; callers retain the original issues for the technical audit trail. */
export function buildEscalaDiagnostics(input: EscalaInput, issues: readonly EscalaIssue[]) {
  const dates = operationalDates(input);
  const visible = new Set(dates), presence = buildCoveragePresence(input), coverage = coverageGaps(input, visible, presence);
  const groups = new Map<string, Omit<EscalaDiagnosticNotice, "dates" | "employeeIds" | "datesByEmployee"> & { dates: Set<string>; employeeIds: Set<string>; datesByEmployee: Map<string, Set<string>> }>();
  let technicalIssueCount = 0;
  for (const issue of issues) {
    const definition = input.simulation && issue.code === "HOLIDAY_WORK" && issue.severity !== "ERROR"
      ? { label: "Trabalho em feriados", message: "Há jornadas propostas em feriados sem autorização informada. Essa autorização não foi presumida; confira antes da aplicação." }
      : globalNotices[issue.code];
    const firstDate = issue.date, lastDate = issue.periodEnd;
    if (!definition && firstDate && !visible.has(firstDate)
      && !(lastDate && dates.some(date => date >= firstDate && date <= lastDate))) { technicalIssueCount++; continue; }
    // Exact recalculation replaces abbreviated coverage messages, but legacy data without demands remains visible.
    if (input.demands.length && coverageCodes.has(issue.code)) continue;
    const code = definition?.code ?? issue.code, global = Boolean(definition);
    const key = JSON.stringify([code, global ? "" : issue.severity, global ? "" : issue.message, global ? "" : issue.employeeId ?? ""]);
    const group = groups.get(key) ?? { code, severity: issue.severity, label: definition?.label ?? issueLabels[code] ?? (issue.severity === "ERROR" ? "Impedimento" : issue.severity === "PENDING" ? "Atenção" : "Informação"),
      message: definition?.message ?? issue.message, count: 0, dates: new Set<string>(), employeeIds: new Set<string>(), datesByEmployee: new Map<string, Set<string>>(), global };
    if (["ERROR", "PENDING", "WARNING"].indexOf(issue.severity) < ["ERROR", "PENDING", "WARNING"].indexOf(group.severity)) group.severity = issue.severity;
    group.count++;
    if (issue.date) group.dates.add(issue.date);
    if (issue.periodEnd) group.dates.add(issue.periodEnd);
    if (issue.employeeId) {
      group.employeeIds.add(issue.employeeId);
      const own = group.datesByEmployee.get(issue.employeeId) ?? new Set<string>();
      // Uma ocorrência de período (semana) vale para todos os dias do intervalo.
      const span = issue.date && issue.periodEnd ? dateRange(issue.date, issue.periodEnd) : [issue.date, issue.periodEnd];
      for (const date of span) if (date) own.add(date);
      group.datesByEmployee.set(issue.employeeId, own);
    }
    groups.set(key, group);
  }
  const notices: EscalaDiagnosticNotice[] = Array.from(groups.values(), group => ({
    ...group, dates: [...group.dates].sort(), employeeIds: [...group.employeeIds].sort(),
    datesByEmployee: Object.fromEntries([...group.datesByEmployee].map(([id, own]) => [id, [...own].sort()])),
  }));
  notices.sort((left, right) => ["ERROR", "PENDING", "WARNING"].indexOf(left.severity) - ["ERROR", "PENDING", "WARNING"].indexOf(right.severity) || Number(left.global) - Number(right.global) || left.label.localeCompare(right.label, "pt-BR"));
  return { coverage, notices, technicalIssueCount, totalIssueCount: issues.length };
}
