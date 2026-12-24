import { EscalaError } from "../errors";
import type { ScheduleWorkbookDiagnostics } from "./schedule-workbook-contracts";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { MAX_TURNO_WORK_BLOCK_MINUTES, minutesClock, turnoClockWorkMinutes } from "../shift-catalog/domain";

export const workbookError = (message: string) => new EscalaError(422, "ESCALA_WORKBOOK_CONTENT", message);
const label = (date: string) => date.split("-").reverse().join("/");

export type WorkbookIssue = ScheduleWorkbookDiagnostics["issues"][number];

export class ScheduleWorkbookContentError extends EscalaError {
  constructor(
    message: string,
    public readonly details: ScheduleWorkbookDiagnostics,
    code = "ESCALA_WORKBOOK_CONTENT",
    status = 422,
  ) {
    super(status, code, message);
  }
}

export function rowError(line: number, message: string, marks?: TurnoClockMarks, source?: WorkbookIssue["source"]) {
  const issue: WorkbookIssue = { line, message, ...(source ? { source } : {}) };
  if (marks) {
    const [before, after] = turnoClockWorkMinutes(marks);
    issue.clock = [...marks];
    issue.workMinutes = before + after;
  }
  return new ScheduleWorkbookContentError(`Linha ${line}: ${message}`, {
    issues: [issue],
  });
}

export function collectRowError(error: unknown, issues: WorkbookIssue[], line: number) {
  if (error instanceof ScheduleWorkbookContentError) issues.push(...error.details.issues);
  else if (error instanceof EscalaError && error.code === "ESCALA_WORKBOOK_CONTENT") issues.push({ line, message: error.message });
  else throw error;
}

export function workbookIssuesError(details: ScheduleWorkbookDiagnostics) {
  const { issues } = details;
  const lines = [...new Set(issues.map(issue => issue.line))].sort((a, b) => a - b);
  const onlyWorkBlocks = !details.general && issues.every(issue => issue.periods?.length);
  const listed = lines.slice(0, 10).join(", ");
  const limit = minutesClock(MAX_TURNO_WORK_BLOCK_MINUTES);
  const message =
    onlyWorkBlocks && lines.length
      ? lines.length === 1
        ? `Linha ${listed}: cada período pode ter no máximo ${limit} de trabalho. Corrija o “Horário proposto” conforme a jornada do rascunho.`
        : `Há ${lines.length} linhas com mais de ${limit} no mesmo período: ${listed}${lines.length > 10 ? ` e mais ${lines.length - 10}` : ""}. Corrija o “Horário proposto” conforme a jornada do rascunho.`
      : issues.length === 1 && !issues[0].checks && !details.general
        ? `Linha ${issues[0].line}: ${issues[0].message}`
        : lines.length > 1
          ? `Importação não concluída. Corrija ${lines.length} linhas da planilha e confira de novo.`
          : lines.length === 1
            ? `Importação não concluída. Confira a linha ${listed} da planilha.`
            : "Importação não concluída. Confira os ajustes do planejamento abaixo.";
  return new ScheduleWorkbookContentError(message, { ...details, issues: [...issues].sort((a, b) => a.line - b.line) });
}

export function paidBreakError(line: number, date: string) {
  return rowError(
    line,
    `Em ${label(date)}, este horário tem pausa remunerada, que a planilha não pode reaplicar. Mantenha ou ajuste o horário no rascunho.`,
    undefined,
    "DRAFT",
  );
}

export function workBlockIssue(line: number, marks: TurnoClockMarks): WorkbookIssue {
  const [before, after] = turnoClockWorkMinutes(marks);
  const [firstIn, firstOut, secondIn, secondOut] = marks;
  const workMinutes = before + after;
  const maxMinutes = MAX_TURNO_WORK_BLOCK_MINUTES;
  const periods: NonNullable<WorkbookIssue["periods"]> = [];
  if (!after || firstOut === secondIn) {
    periods.push({ period: "CONTINUOUS", start: firstIn, end: after ? secondOut : firstOut, minutes: workMinutes, maxMinutes });
  } else {
    if (before > maxMinutes) periods.push({ period: "BEFORE", start: firstIn, end: firstOut, minutes: before, maxMinutes });
    if (after > maxMinutes) periods.push({ period: "AFTER", start: secondIn, end: secondOut, minutes: after, maxMinutes });
  }
  return {
    line,
    message: "Ajuste os períodos de trabalho e mantenha a duração e o intervalo previstos para a jornada do rascunho.",
    clock: [...marks],
    periods,
    workMinutes,
  };
}
