import { dateRange, escalaDuration, operationalDates } from "../dates";
import type { ScheduleWorkbookConflict, ScheduleWorkbookDiagnostics } from "./schedule-workbook-contracts";
import type { EscalaInput, EscalaIssue } from "../types";

const remedies: Record<string, Omit<ScheduleWorkbookConflict, "message" | "dates">> = {
  FIVE_BY_TWO: {
    source: "FILE",
    title: "Distribuição da semana 5×2",
    action: "Confira os dias de trabalho e as folgas da semana. Marque F nos dias de folga regular e mantenha FE no feriado fechado.",
  },
  WORK_STREAK: {
    source: "FILE",
    title: "Dias de trabalho seguidos",
    action: "Coloque uma folga antes de atingir o limite e confira o total de trabalho e folgas da semana.",
  },
  CONSECUTIVE_REST_LIMIT: {
    source: "FILE",
    title: "Folgas comuns seguidas",
    action: "Redistribua uma das folgas comuns para outro dia da semana. Preserve feriados, afastamentos e dias bloqueados.",
  },
  CONSECUTIVE_REST_WEEK_BOUNDARY: {
    source: "RULE",
    title: "Três folgas na virada da semana",
    action: "Confira se a equipe fica bem distribuída nessas datas. Se estiver adequada, não é preciso mudar a planilha.",
  },
  CONSECUTIVE_OFF: {
    source: "RULE",
    title: "Folgas precisam ficar juntas",
    action: "Coloque as folgas lado a lado se essa regra foi configurada para a pessoa.",
  },
  SUNDAY_ROTATION: {
    source: "RULE",
    title: "Domingos trabalhados seguidos",
    action: "Confira os domingos indicados e coloque uma folga em um dos domingos editáveis, conforme o cadastro.",
  },
  STORE_CLOSING_EXCEEDED: {
    source: "RULE",
    title: "Saída depois do fechamento",
    action: "Ajuste a coluna “Horário proposto” para encerrar até o fechamento, mantendo a carga de trabalho e o intervalo exigidos.",
  },
  DAILY_LIMIT: {
    source: "RULE",
    title: "Duração diária acima do limite",
    action: "Ajuste as marcações na coluna “Horário proposto”. A pausa não entra no total trabalhado.",
  },
  DISTRIBUTION_DAILY_LIMIT: {
    source: "RULE",
    title: "Duração diária acima do limite",
    action: "Ajuste as marcações na coluna “Horário proposto”. A pausa não entra no total trabalhado.",
  },
  MANUAL_SHIFT_WEEKLY_HOURS: {
    source: "RULE",
    title: "Horário diferente da jornada cadastrada",
    action: "Confira a carga desta pessoa e escolha, na coluna “Horário proposto”, um horário com a duração indicada.",
  },
  WEEKLY_LIMIT: {
    source: "RULE",
    title: "Carga semanal acima do limite",
    action: "Ajuste os dias trabalhados ou os horários dessa semana. Se o cadastro da jornada estiver errado, solicite a conferência da configuração aprovada.",
  },
  DECEMBER_TRANSITION_EXTRA_HOURS: {
    source: "RULE",
    title: "Semana de transição com um dia a mais",
    action: "Confira com a administração o excedente da semana. As horas acima da carga continuam registradas.",
  },
  WEEKLY_MINUTES: {
    source: "RULE",
    title: "Carga semanal diferente do cadastro",
    action: "Confira a quantidade de dias trabalhados e a duração dos horários dessa semana.",
  },
  MEAL_INTERVAL: { source: "RULE", title: "Intervalo menor que o mínimo", action: "Ajuste a saída para a pausa e o retorno na coluna “Horário proposto”." },
  MEAL_INTERVAL_EXCESSIVE: {
    source: "RULE",
    title: "Intervalo acima do permitido",
    action: "Ajuste a duração da pausa na coluna “Horário proposto” ou confira o acordo cadastrado com o administrador.",
  },
  INTER_SHIFT_REST: {
    source: "RULE",
    title: "Descanso entre jornadas",
    action: "Confira a saída do primeiro dia e a entrada do próximo dia trabalhado. Ajuste um horário editável para garantir o descanso indicado.",
  },
  WEEKLY_REST: {
    source: "RULE",
    title: "Descanso semanal insuficiente",
    action: "Confira o horário de saída antes da folga e o horário de retorno. Ajuste uma jornada editável para garantir o repouso indicado.",
  },
  OFF_OCCUPIED: { source: "RULE", title: "Jornada sobre o dia de folga", action: "Ajuste o horário para que a jornada termine antes do início da folga." },
  ABSENCE_OCCUPIED: { source: "RULE", title: "Jornada sobre o afastamento", action: "Ajuste o horário para preservar o afastamento." },
  HOLIDAY_OCCUPIED: { source: "RULE", title: "Jornada sobre feriado fechado", action: "Ajuste o horário para encerrar antes do feriado fechado." },
  FIXED_OFF: { source: "DRAFT", title: "Trabalho em folga fixa", action: "Marque F na data indicada ou confira a folga fixa cadastrada antes de importar." },
  HOLIDAY_REST: {
    source: "RULE",
    title: "Folga em feriado de loja aberta",
    action: "Confira o calendário configurado e use outro dia para a folga semanal, conforme a regra da filial.",
  },
  HOLIDAY_CLOSURE: { source: "RULE", title: "Feriado de loja fechada", action: "Mantenha FE no feriado. Use F apenas para a folga semanal." },
  CLOSED_DATE: {
    source: "RULE",
    title: "Trabalho em dia de fechamento",
    action: "Retire o trabalho da data fechada ou confira o calendário aprovado da filial.",
  },
  DAY_PENDING: { source: "DRAFT", title: "Dia sem marcação", action: "Defina trabalho, folga ou afastamento para esta data na grade." },
  COVERAGE_PENDING: {
    source: "DRAFT",
    title: "Faixas sem estimativa de cobertura",
    action: "Se precisar, consulte a presença prevista por setor e horário na grade.",
  },
  ESTIMATED_COVERAGE_GAP: {
    source: "DRAFT",
    title: "Presença abaixo da estimativa",
    action: "Confira a necessidade real do setor nessa faixa. A estimativa não é um mínimo confirmado.",
  },
  ESTIMATED_SECTOR_EMPTY: {
    source: "DRAFT",
    title: "Faixa sem presença horária conhecida",
    action: "Confira se a distribuição de equipe e horários atende à operação nessa faixa.",
  },
  COVERAGE_DEFICIT: {
    source: "RULE",
    title: "Cobertura mínima da filial",
    action: "Confira a equipe e os horários previstos na faixa indicada. O mínimo foi cadastrado na filial.",
  },
};

const dateLabel = (date: string) => date.split("-").reverse().join("/");
const clockColumns = new Set([
  "STORE_CLOSING_EXCEEDED",
  "DAILY_LIMIT",
  "DISTRIBUTION_DAILY_LIMIT",
  "MANUAL_SHIFT_WEEKLY_HOURS",
  "MEAL_INTERVAL",
  "MEAL_INTERVAL_EXCESSIVE",
  "INTER_SHIFT_REST",
  "WEEKLY_REST",
  "OFF_OCCUPIED",
  "ABSENCE_OCCUPIED",
  "HOLIDAY_OCCUPIED",
]);
const calendarColumns = new Set([
  "FIVE_BY_TWO",
  "WORK_STREAK",
  "CONSECUTIVE_REST_LIMIT",
  "CONSECUTIVE_OFF",
  "SUNDAY_ROTATION",
  "FIXED_OFF",
  "HOLIDAY_REST",
  "HOLIDAY_CLOSURE",
  "CLOSED_DATE",
  "DAY_PENDING",
]);

function compactConflicts(issues: EscalaIssue[]): EscalaIssue[] {
  const key = (issue: EscalaIssue, code = issue.code) => JSON.stringify([issue.employeeId, issue.date, code]);
  const seen = new Map(issues.map(issue => [key(issue), issue]));
  const compact: EscalaIssue[] = [];
  const sequences = new Map<string, EscalaIssue>();
  const lastRestWindow = new Map<string, number>();
  for (const issue of [...issues].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""))) {
    const daily = seen.get(key(issue, "DAILY_LIMIT"));
    const distribution = seen.get(key(issue, "DISTRIBUTION_DAILY_LIMIT"));
    const required = seen.get(key(issue, "MANUAL_SHIFT_WEEKLY_HOURS"))?.referenceMinutes;
    const dailyLimit = daily?.referenceMinutes ?? Infinity;
    const distributionLimit = distribution?.referenceMinutes ?? Infinity;
    const limit = Math.min(dailyLimit, distributionLimit);
    if (issue.code === "WEEKLY_MINUTES" && seen.has(key(issue, "WEEKLY_LIMIT"))) continue;
    if ((issue.code === "DAILY_LIMIT" || issue.code === "DISTRIBUTION_DAILY_LIMIT") && required !== undefined && required <= limit) continue;
    if (daily && distribution) {
      if (issue.code === (dailyLimit <= distributionLimit ? "DISTRIBUTION_DAILY_LIMIT" : "DAILY_LIMIT")) continue;
    }
    if (issue.periodStart && ["WORK_STREAK", "SUNDAY_ROTATION"].includes(issue.code)) {
      const id = JSON.stringify([issue.employeeId, issue.code, issue.periodStart]);
      if ((sequences.get(id)?.date ?? "") < (issue.date ?? "")) sequences.set(id, issue);
      continue;
    }
    if (issue.code === "CONSECUTIVE_REST_LIMIT" && issue.employeeId && issue.date && issue.periodEnd) {
      const index = lastRestWindow.get(issue.employeeId);
      const previous = index === undefined ? undefined : compact[index];
      if (previous?.date && previous.periodEnd && issue.date <= previous.periodEnd && index !== undefined) {
        const end = previous.periodEnd > issue.periodEnd ? previous.periodEnd : issue.periodEnd;
        const count = dateRange(previous.date, end).length;
        compact[index] = {
          ...previous,
          periodEnd: end,
          message: `Há ${count} folgas comuns seguidas, de ${dateLabel(previous.date)} a ${dateLabel(end)}. A exceção vale só para uma sequência de exatamente três na virada da semana.`,
        };
        continue;
      }
      lastRestWindow.set(issue.employeeId, compact.length);
    }
    compact.push(issue);
  }
  return [...compact, ...sequences.values()].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
}

export type WorkbookPreservedMark = { date: string; kind: "OFF" | "WORK" | "DUTY" };

function clockExcess(issue: EscalaIssue) {
  return (issue.actualMinutes ?? 0) - (issue.referenceMinutes ?? Infinity);
}

const clockGroup = (issue: EscalaIssue) => JSON.stringify([issue.employeeId, issue.actualMinutes, issue.referenceMinutes]);

function explainWeeklyClockExcess(input: EscalaInput, issues: EscalaIssue[], scope: ReadonlySet<string>) {
  const work = new Set(input.assignments.filter(day => day.kind === "WORK").map(day => `${day.employeeId}\0${day.date}`));
  const daily = new Map<string, EscalaIssue[]>();
  for (const issue of issues) {
    if (
      issue.code !== "MANUAL_SHIFT_WEEKLY_HOURS" ||
      !issue.employeeId ||
      !issue.date ||
      clockExcess(issue) <= 0 ||
      !scope.has(issue.date) ||
      !work.has(`${issue.employeeId}\0${issue.date}`)
    )
      continue;
    const related = daily.get(issue.employeeId) ?? [];
    related.push(issue);
    daily.set(issue.employeeId, related);
  }
  const explained = new Set<EscalaIssue>(),
    notes = new Map<string, string[]>();
  for (const week of issues) {
    if (week.code !== "WEEKLY_LIMIT" || !week.employeeId || !week.date || !week.periodEnd || clockExcess(week) <= 0) continue;
    const start = week.date,
      end = week.periodEnd;
    const related = (daily.get(week.employeeId) ?? []).filter(day => day.date && day.date >= start && day.date <= end);
    const [first] = related;
    if (
      !first ||
      new Set(related.map(day => day.date)).size !== related.length ||
      related.some(day => clockGroup(day) !== clockGroup(first)) ||
      clockExcess(first) * related.length !== clockExcess(week)
    )
      continue;
    const key = clockGroup(first),
      previous = notes.get(key) ?? [];
    previous.push(`De ${dateLabel(start)} a ${dateLabel(end)}, isso acrescenta ${clockExcess(week)} min. ${week.message}`);
    notes.set(key, previous);
    explained.add(week);
  }
  return { explained, notes };
}

export function scheduleWorkbookConflictDetails(
  input: EscalaInput,
  issues: EscalaIssue[],
  lines: ReadonlyMap<string, number>,
  preservedMarks?: ReadonlyMap<string, readonly WorkbookPreservedMark[]>,
): ScheduleWorkbookDiagnostics {
  const scope = new Set(operationalDates(input));
  const byLine = new Map<number | undefined, Map<string, ScheduleWorkbookConflict>>();
  const compact = compactConflicts(issues);
  const { explained, notes } = explainWeeklyClockExcess(input, compact, scope);
  for (const issue of compact) {
    if (explained.has(issue)) continue;
    const line = issue.employeeId ? lines.get(issue.employeeId) : undefined;
    const remedy = remedies[issue.code] ?? {
      title: issue.severity === "PENDING" ? "Pendência do rascunho" : "Conflito com o planejamento",
      source: "DRAFT" as const,
    };
    const splitWeek = issue.periodStart && issue.periodEnd && ["FIVE_BY_TWO", "WEEKLY_LIMIT", "WEEKLY_MINUTES", "MIXED_42_WEEK"].includes(issue.code);
    const historyDate = issue.periodStart && [issue.periodStart, issue.date, ...(splitWeek ? [issue.periodEnd] : [])].find(date => date && !scope.has(date));
    const dates = issue.date && !issue.periodEnd && !issue.periodStart ? [issue.date] : undefined;
    let message = issue.message;
    if (issue.code === "MANUAL_SHIFT_WEEKLY_HOURS" && issue.actualMinutes !== undefined && issue.referenceMinutes !== undefined && clockExcess(issue) > 0) {
      const hours = (minutes: number) => escalaDuration(minutes).replace(":", "h");
      message = `Na planilha: ${hours(issue.actualMinutes)} de trabalho por dia. No cadastro: ${hours(issue.referenceMinutes)}. São ${clockExcess(issue)} min a mais por dia.`;
      const weekly = notes.get(clockGroup(issue));
      if (weekly?.length) message += ` ${weekly.join(" ")}`;
    }
    if (
      issue.date &&
      issue.periodEnd &&
      ["FIVE_BY_TWO", "WEEKLY_LIMIT", "WEEKLY_MINUTES", "MIXED_42_WEEK", "DECEMBER_TRANSITION_EXTRA_HOURS"].includes(issue.code) &&
      !(splitWeek && issue.code === "FIVE_BY_TWO")
    ) {
      message = `De ${dateLabel(issue.periodStart ?? issue.date)} a ${dateLabel(issue.periodEnd)}. ${message}`;
    }
    if (issue.periodStart && issue.date && ["INTER_SHIFT_REST", "WEEKLY_REST"].includes(issue.code)) {
      message = `Entre ${dateLabel(issue.periodStart)} e ${dateLabel(issue.date)}. ${message}`;
    }
    const retained =
      issue.code === "FIVE_BY_TWO" && issue.employeeId && issue.date && issue.periodEnd
        ? (preservedMarks?.get(issue.employeeId) ?? []).filter(day => day.date >= (issue.date ?? "") && day.date <= (issue.periodEnd ?? ""))
        : [];
    if (retained.length) {
      const marks = retained.map(day => `${dateLabel(day.date)} (${day.kind === "OFF" ? "folga" : "trabalho"})`).join(", ");
      message += ` As células em branco mantiveram as marcações do rascunho em ${marks}.`;
    }
    if (historyDate)
      message += splitWeek
        ? " A conferência inclui as marcações já registradas no período vizinho."
        : ` A conferência usa a marcação de ${dateLabel(historyDate)} que já está salva, fora das datas importadas.`;
    const check: ScheduleWorkbookConflict = {
      ...remedy,
      message,
      ...(line !== undefined && !historyDate && (clockColumns.has(issue.code) || calendarColumns.has(issue.code))
        ? { column: clockColumns.has(issue.code) ? "Horário proposto" : "Dias da escala" }
        : {}),
      ...(retained.length
        ? { source: "DRAFT" as const, action: "Preencha as células indicadas com a marcação pretendida e confira as folgas e os dias de trabalho na semana." }
        : {}),
      ...(historyDate
        ? {
            source: "HISTORY",
            action: splitWeek
              ? "Confira a semana inteira e ajuste os dias editáveis da planilha. As marcações do período vizinho não serão alteradas."
              : issue.code === "WORK_STREAK"
                ? "Mantenha o histórico. Marque uma folga (F) em um dos dias editáveis da sequência dentro da planilha."
                : issue.code === "SUNDAY_ROTATION"
                  ? "Mantenha os domingos do histórico. Ajuste a folga em um domingo editável da planilha para interromper a sequência."
                  : "Confira o dia preservado no rascunho. Se o registro estiver correto, ajuste a folga ou o horário em uma data que será importada.",
          }
        : {}),
      ...(dates ? { dates } : {}),
    };
    const group = byLine.get(line) ?? new Map<string, ScheduleWorkbookConflict>();
    const key = JSON.stringify([check.source, check.title, check.message, check.action, check.column]);
    const previous = group.get(key);
    if (previous && dates) previous.dates = [...new Set([...(previous.dates ?? []), ...dates])].sort();
    else if (!previous) group.set(key, check);
    byLine.set(line, group);
  }
  const rows = [...byLine]
    .flatMap(([line, checks]) =>
      line === undefined
        ? []
        : [
            {
              line,
              message: "Confira os conflitos indicados para esta linha.",
              checks: [...checks.values()],
            },
          ],
    )
    .sort((a, b) => a.line - b.line);
  const general = byLine.get(undefined);
  return { issues: rows, ...(general ? { general: [...general.values()] } : {}) };
}
