import { escapeHtml } from "@/lib/email/html";
import type { EscalaDiagnosticNotice } from "@/lib/escalas/presentation/diagnostics";
import { isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { sortEmployees } from "@/lib/escalas/presentation/order";
import type { EscalaInput } from "@/lib/escalas/types";
import type { EscalaRecoveryContext } from "../workspace/recovery-navigation";
import { groupValidationIssues, reviewNoticeText } from "./validation-guidance";
import type { ReviewTarget } from "./review-target";
import { addDate, displayDate } from "../workspace/workspace-model";

export type ReviewGrouping = "issue" | "person";
export type ReviewPerson = { id: string; registration: string; name: string; sector: string; role: string; onRoster: boolean };
type ReviewProblem = {
  key: string;
  code: string;
  title: string;
  message: string;
  instruction?: string;
  target?: ReviewTarget;
  action?: string;
  context: EscalaRecoveryContext;
};
/** Uma ocorrência de uma pessoa; sem pessoa, o aviso vale para a escala ou para a filial. */
export type ReviewRow = { problem: ReviewProblem; person?: ReviewPerson; dates: string[] };

function describe(notice: EscalaDiagnosticNotice): ReviewProblem {
  const guidance = groupValidationIssues([{ code: notice.code, severity: notice.severity, message: notice.message }])[0]?.guidance;
  const simple = reviewNoticeText(notice.code);
  const generic = ["Atenção", "Informação", "Impedimento"].includes(notice.label);
  const message = simple?.message ?? notice.message;
  const context: EscalaRecoveryContext = {};
  if (notice.code === "COVERAGE_DEFICIT") context.coverageView = "minima";
  return {
    key: JSON.stringify([notice.severity, notice.code, notice.global || notice.employeeIds.length ? "" : notice.message]),
    code: notice.code,
    message,
    context,
    title: simple?.title ?? (generic ? guidance?.title : notice.label) ?? "Revisão da proposta",
    instruction: guidance && guidance.instruction !== message ? guidance.instruction : undefined,
    target: guidance?.target,
    action: guidance?.action,
  };
}

export function buildReviewRows(input: EscalaInput, notices: readonly EscalaDiagnosticNotice[]): ReviewRow[] {
  const employees = sortEmployees(input.employees);
  return notices.flatMap(notice => {
    const problem = describe(notice);
    const affected = new Set(notice.employeeIds);
    const people = employees.filter(person => affected.has(person.id));
    if (!people.length)
      return [{ problem: { ...problem, context: { ...problem.context, ...(notice.dates[0] ? { date: notice.dates[0] } : {}) } }, dates: notice.dates }];
    return people.map(person => ({
      problem,
      person: {
        id: person.id,
        registration: person.registration,
        name: person.name || person.registration,
        sector: person.sector,
        role: person.role,
        onRoster: isEscalaPlanningParticipant(person),
      },
      dates: notice.datesByEmployee[person.id] ?? notice.dates,
    }));
  });
}

/** Para onde o botão da linha leva: a grade abre filtrada na pessoa, no primeiro dia afetado. */
export function rowContext({ problem, person, dates }: ReviewRow): EscalaRecoveryContext {
  const first = dates[0];
  // O horário que invade o afastamento é o do dia anterior.
  const date = first && problem.code === "ABSENCE_OCCUPIED" ? addDate(first, -1) : first;
  return { ...problem.context, ...(person ? { employeeId: person.id } : {}), ...(date ? { date } : {}) };
}

const short = (date: string) => displayDate(date).slice(0, 5);

/** Dias seguidos viram um intervalo: 14/12 a 19/12, 22/12. */
export function datesText(dates: readonly string[]) {
  const runs: [string, string][] = [];
  for (const date of [...new Set(dates)].sort()) {
    const last = runs.at(-1);
    if (last && addDate(last[1], 1) === date) last[1] = date;
    else runs.push([date, date]);
  }
  return runs.map(([start, end]) => (start === end ? short(start) : `${short(start)} a ${short(end)}`)).join(", ");
}

export function groupReviewRows(rows: readonly ReviewRow[], grouping: ReviewGrouping) {
  const groups = new Map<string, ReviewRow[]>();
  for (const row of rows) {
    const key = grouping === "issue" ? row.problem.key : (row.person?.id ?? "");
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const result = [...groups.entries()];
  if (grouping === "person") result.sort(([, a], [, b]) => (a[0].person?.name ?? "").localeCompare(b[0].person?.name ?? "", "pt-BR"));
  return result;
}

const personText = (person: ReviewPerson) =>
  [person.registration, person.name, [person.sector, person.role].filter(Boolean).join(" / ")].filter(Boolean).join(" · ");
const detail = (row: ReviewRow) => (row.problem.message === row.problem.title ? "" : row.problem.message);

export function rowText(row: ReviewRow) {
  return [row.person && personText(row.person), datesText(row.dates), row.problem.title, detail(row)].filter(Boolean).join(" · ");
}

/** Texto para colar em mensagem ou e-mail: um bloco por problema ou por pessoa. */
export function listText(rows: readonly ReviewRow[], grouping: ReviewGrouping) {
  return groupReviewRows(rows, grouping)
    .map(([, group]) => {
      const [first] = group;
      if (grouping === "person")
        return [
          first.person ? personText(first.person) : "Avisos gerais",
          ...group.map(row => `- ${[datesText(row.dates), row.problem.title, detail(row)].filter(Boolean).join(" · ")}`),
        ].join("\n");
      const shared = group.every(row => row.problem.message === first.problem.message) ? detail(first) : "";
      return [
        `${first.problem.title} (${group.length})`,
        ...(shared ? [shared] : []),
        ...group.map(
          row =>
            `- ${[row.person && personText(row.person), datesText(row.dates), shared ? "" : detail(row)].filter(Boolean).join(" · ") || "Vale para a escala"}`,
        ),
      ].join("\n");
    })
    .join("\n\n");
}

const HEADINGS = ["Matrícula", "Nome", "Setor", "Cargo", "Datas", "Problema", "Detalhe"];

/** Colunas para planilha. O HTML marca as células como texto para o Excel manter os zeros da matrícula. */
export function listTable(rows: readonly ReviewRow[]) {
  const cells = rows.map(({ person, dates, problem }) =>
    [person?.registration ?? "", person?.name ?? "", person?.sector ?? "", person?.role ?? "", datesText(dates), problem.title, problem.message].map(value =>
      value.replace(/\s+/g, " ").trim(),
    ),
  );
  return {
    text: [HEADINGS, ...cells].map(line => line.join("\t")).join("\n"),
    html: `<table><tr>${HEADINGS.map(value => `<th>${value}</th>`).join("")}</tr>${cells.map(line => `<tr>${line.map(value => `<td style="mso-number-format:'\\@'">${escapeHtml(value)}</td>`).join("")}</tr>`).join("")}</table>`,
  };
}
