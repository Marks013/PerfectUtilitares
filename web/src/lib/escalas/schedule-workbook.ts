import { createHash } from "node:crypto";
import { readSheet } from "read-excel-file/node";
import { prepareXlsxArchive } from "@/lib/spreadsheets/xlsx-security";
import { canonicalBranchCode } from "./branch-code";
import { operationalClosedHolidayDates } from "./calendar";
import { dayOfWeek, visibleDates, weekStart } from "./dates";
import { applyRestEligibility, isEscalaPlanningParticipant } from "./eligibility";
import { EscalaError } from "./errors";
import { withFixedRestSlots } from "./fixed-rest";
import { effectiveScheduleMode } from "./fpre136-schedule";
import { generationScenarioBasis } from "./hours-reference";
import { isLegacyWorkbookDate, usesMixed42Week } from "./labor-rules";
import { isDecember2026Cutover, isPayrollPeriod, planningWeeks } from "./planning-calendar";
import { reducedClockMinutes } from "./reduced-clock";
import { applyBranchRestCalendar } from "./rest-configuration";
import { changesProtectedSchedule, clearImportedLegacyPrefix, clockRangeCanContinue, explicitWorkbookWork, inferWorkbookFixedRest, retainRestOnClosedHoliday } from "./schedule-workbook-planning-rules";
import { scheduleWorksheetLayout, workbookTechnicalReferences } from "./schedule-workbook-columns";
import { SCHEDULE_WORKBOOK_FORMAT, SCHEDULE_WORKBOOK_HOURS_APPENDIX_TITLES, SCHEDULE_WORKBOOK_HOURS_HEADERS, WORKBOOK_PAID_BREAK_MARKER, type ScheduleWorkbookDiagnostics } from "./schedule-workbook-contracts";
import { fitsTurnoWorkBlockLimit, markingKey, markingsFromShift, MAX_TURNO_WORK_BLOCK_MINUTES, minutesClock, readTurnoClockMarks, turnoClockMealIssue, turnoClockWorkMinutes } from "./shift-catalog/domain";
import { manualCatalogShift, materializeManualShiftOverrides, withManualShiftOverride } from "./shift-catalog/manual-override";
import type { TurnoClockMarks } from "./shift-catalog/contracts";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaTrainingTransfer } from "./types";

type WorkbookHeldMark = "AF" | "FE" | "FV";
type WorkbookTraining = { days: ReadonlySet<string>; changes: readonly string[]; only: boolean };
type WorkbookRow = { line: number; registration: string; dates: string[]; clocks: Map<string, TurnoClockMarks>; rests: Set<string>; duties: Set<string>; works: Set<string>; held: Set<string>;
  workDates: ReadonlySet<string>; blankDates?: Set<string>; absenceMarks?: Set<string>; heldMarks?: ReadonlyMap<string, WorkbookHeldMark>; ignoredHiddenRows?: number; unmarkedCalendar?: true; omitsLegacyPrefix?: true; proposedClockEdited?: true; legacyClock?: true; paidBreak?: true; paidBreakDates?: Set<string>; training?: WorkbookTraining };
const label = (date: string) => date.split("-").reverse().join("/");
const text = (value: unknown) => String(value ?? "").trim();
const normalize = (value: unknown) => text(value).normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
const workbookError = (message: string) => new EscalaError(422, "ESCALA_WORKBOOK_CONTENT", message);
const weekdays = ["segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"];
type WorkbookIssue = ScheduleWorkbookDiagnostics["issues"][number];

export class ScheduleWorkbookContentError extends EscalaError {
  constructor(message: string, public readonly details: ScheduleWorkbookDiagnostics, code = "ESCALA_WORKBOOK_CONTENT") {
    super(422, code, message);
  }
}

function rowError(line: number, message: string, marks?: TurnoClockMarks, source?: WorkbookIssue["source"]) {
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

function collectRowError(error: unknown, issues: WorkbookIssue[], line: number) {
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
  const message = onlyWorkBlocks && lines.length
    ? lines.length === 1
      ? `Linha ${listed}: cada período pode ter no máximo ${limit} de trabalho. Corrija o “Horário proposto” conforme a jornada do rascunho.`
      : `Há ${lines.length} linhas com mais de ${limit} no mesmo período: ${listed}${lines.length > 10 ? ` e mais ${lines.length - 10}` : ""}. Corrija o “Horário proposto” conforme a jornada do rascunho.`
    : issues.length === 1 && !issues[0].checks && !details.general
      ? `Linha ${issues[0].line}: ${issues[0].message}`
      : lines.length > 1 ? `Importação não concluída. Corrija ${lines.length} linhas da planilha e confira de novo.`
        : lines.length === 1 ? `Importação não concluída. Confira a linha ${listed} da planilha.`
          : "Importação não concluída. Confira os ajustes do planejamento abaixo.";
  return new ScheduleWorkbookContentError(message, { ...details, issues: [...issues].sort((a, b) => a.line - b.line) });
}

function paidBreakError(line: number, date: string) {
  return rowError(line, `Em ${label(date)}, este horário tem pausa remunerada, que a planilha não pode reaplicar. Mantenha ou ajuste o horário no rascunho.`, undefined, "DRAFT");
}

function workBlockIssue(line: number, marks: TurnoClockMarks): WorkbookIssue {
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
  return { line, message: "Ajuste os períodos de trabalho e mantenha a duração e o intervalo previstos para a jornada do rascunho.", clock: [...marks], periods, workMinutes };
}

function parseMarks(value: string): TurnoClockMarks | null {
  const schedule = value.split(" — ")[0].trim().replace(/^T\d+\s+/, "");
  const pattern = /^(\d{2}[:-]\d{2})\s*[-–]\s*(\d{2}[:-]\d{2})(?:\s*\/\s*(\d{2}[:-]\d{2})\s*[-–]\s*(\d{2}[:-]\d{2}))?$/;
  const match = pattern.exec(schedule);
  // In an explicit period, 13-00 can only denote 13:00. Bounds and order are still validated.
  return match ? readTurnoClockMarks([match[1], match[2], match[3] ?? "00:00", match[4] ?? "00:00"].map(mark => mark.replace("-", ":")).join(" "))
    : readTurnoClockMarks(schedule);
}

function clockRanges(value: string, dates: string[], line: number, marks?: TurnoClockMarks) {
  const allowed = new Set(dates);
  return value.split(/;\s*/).map(range => {
    const match = /^(\d{2}\/\d{2}\/\d{4})(?:\s+a\s+(\d{2}\/\d{2}\/\d{4}))?$/.exec(range.trim());
    const from = match?.[1].split("/").reverse().join("-"), until = match?.[2]?.split("/").reverse().join("-") ?? from;
    if (!from || !until || from > until || !allowed.has(from) || !allowed.has(until)) {
      throw rowError(line, "Confira as datas desse horário. O início e o fim devem ser datas válidas dentro do período do rascunho.", marks);
    }
    return dates.filter(date => date >= from && date <= until);
  });
}

/** Pairs clock values with explicit dates of a mixed schedule, never with Txx cells. */
async function clockValues(value: string, dates: string[], line: number, workDates: ReadonlySet<string>, readWeekly: () => Promise<Map<string, TurnoClockMarks> | undefined>) {
  const appliedRanges = (entry: string) => / — Aplicado: (.+?)(?: \(escolha manual\))?$/.exec(entry)?.[1];
  const clocks = new Map<string, TurnoClockMarks>();
  const paidBreakDates = new Set<string>();
  const simple = parseMarks(value);
  if (simple) {
    if (value.includes(" — Aplicado:")) clockRanges(appliedRanges(value) ?? "", dates, line, simple);
    return { clocks: new Map(dates.map(date => [date, simple])), paidBreakDates };
  }
  if (!value || /^(?:(?:ENC|NP|AF|FV)(?:\s+—\s+.+)?|Sem trabalho com horário(?: neste período)?)$/i.test(value)) return { clocks, paidBreakDates };
  if (!value.startsWith("Varia no mês: ")) throw rowError(line, "Corrija o “Horário proposto”. Informe entrada e saída em ordem, no formato HH:MM, e repita o par se houver intervalo.");
  const variants = value.slice("Varia no mês: ".length).split(/\s+\|\s+(?=T\d+\s)/).map(variant => {
    const paidBreak = variant.includes(WORKBOOK_PAID_BREAK_MARKER);
    const ranges = appliedRanges(variant);
    return { ranges, paidBreak, marks: paidBreak ? null : parseMarks(variant) };
  });
  // The hours report can omit registered reduced variants. Only a complete
  // weekly map can replace dates in a legacy file without explicit ranges.
  if (variants.every(({ ranges, marks }) => !ranges && marks)) {
    const weekly = await readWeekly();
    const allowed = new Set(variants.flatMap(({ marks }) => marks ? [markingKey(marks)] : []));
    const found = new Set(weekly && [...weekly.values()].map(markingKey));
    if (weekly?.size && allowed.size === variants.length && found.size === allowed.size
      && [...found].every(key => allowed.has(key)) && [...workDates].every(date => weekly.has(date))) {
      return { clocks: weekly, paidBreakDates };
    }
  }
  for (const { ranges, paidBreak, marks } of variants) {
    if ((!marks && !paidBreak) || !ranges) throw rowError(line, "Há mais de um horário sem indicação clara de datas. Indique um horário ou use a escala com as datas de cada horário.", marks ?? undefined);
    for (const applied of clockRanges(ranges, dates, line, marks ?? undefined)) {
      if (applied.some(date => clocks.has(date) || paidBreakDates.has(date))) {
        throw rowError(line, "Confira as datas desse horário. Use datas do rascunho e informe um único horário por dia.", marks ?? undefined);
      }
      for (const date of applied) {
        if (paidBreak) paidBreakDates.add(date);
        else if (marks) clocks.set(date, marks);
      }
    }
  }
  return { clocks, paidBreakDates };
}

async function readWeeklyApplications(bytes: Buffer, input: EscalaInput, dates: string[]) {
  let hours: unknown[][];
  try { hours = await readSheet(bytes, "Horarios"); }
  catch { return; }
  const application = hours[3]?.findIndex(cell => normalize(cell) === "aplicacao nas semanas");
  if (application === undefined || application < 0) return;
  const layout = scheduleWorksheetLayout(bytes, "Horarios");
  if (layout.formulas.get(4)?.has(application)) throw workbookError("Na aba Horarios, cole os títulos como valores, sem fórmulas.");
  const byPerson = new Map<string, { row: unknown[]; line: number }[]>();
  for (const [index, row] of hours.slice(4).entries()) {
    if (layout.hiddenRows.has(index + 5)) continue;
    const registration = text(row[1]);
    if (!registration) continue;
    const entries = byPerson.get(registration) ?? [];
    entries.push({ row, line: index + 5 });
    byPerson.set(registration, entries);
  }
  // A planilha legada só complementa as linhas que precisam resolver datas de horários variáveis.
  return (registration: string) => {
    const clockMap = new Map<string, TurnoClockMarks>();
    for (const { row, line } of byPerson.get(registration) ?? []) {
      const marks = parseMarks(text(row[5]));
      if (!marks) continue;
      for (const entry of text(row[application]).split("\n")) {
        const parsed = /^(\d{2}\/\d{2})[–-]\d{2}\/\d{2}: \d+ dias? · (.+)$/.exec(entry);
        if (!parsed) continue;
        const days = parsed[2].split(/,\s*/).map(part => /\s(\d{2})$/.exec(part)?.[1]);
        for (const date of dates.filter(date => label(weekStart(date, input)).slice(0, 5) === parsed[1] && days.includes(date.slice(8)))) {
          if (typeof row[1] !== "string") throw workbookError(`Na aba Horarios, linha ${line}, preencha a matrícula como texto, com todos os zeros do cadastro.`);
          if ([1, 5, application].some(column => layout.formulas.get(line)?.has(column))) {
            throw workbookError(`Na aba Horarios, linha ${line}, cole a matrícula, o horário e as datas como valores, sem fórmulas.`);
          }
          const old = clockMap.get(date);
          if (old && markingKey(old) !== markingKey(marks)) throw workbookError(`A aba Horarios informa dois horários para ${label(date)}. Confira a linha ${line} e as outras linhas da mesma pessoa.`);
          clockMap.set(date, marks);
        }
      }
    }
    return clockMap;
  };
}

function trainingRows(input: EscalaInput) {
  type TrainingDay = { direction: EscalaTrainingTransfer["direction"]; kind: EscalaTrainingTransfer["days"][number]["kind"] };
  const result = new Map<string, Map<string, TrainingDay>>();
  for (const link of input.trainingTransfers ?? []) {
    const days = result.get(link.registration) ?? new Map<string, TrainingDay>();
    for (const day of link.days) days.set(day.date, { direction: link.direction, kind: day.kind });
    result.set(link.registration, days);
  }
  return result;
}

function matchesTrainingMark(value: string, day: { direction: EscalaTrainingTransfer["direction"]; kind: EscalaTrainingTransfer["days"][number]["kind"] }) {
  if (!value) return true;
  if (day.direction === "OUTBOUND") return value === "FV" || value === "X";
  if (day.kind === "WORK") return /^(?:T\d*|T8H|T9H)$/.test(value);
  if (day.kind === "DUTY") return value === "ENC";
  if (day.kind === "HOLIDAY") return value === "FE" || value === "FE*";
  return value === "F" || value === "F*" || value === "FOLGA";
}

export async function readScheduleWorkbook(bytes: Buffer, input: EscalaInput, collected?: WorkbookIssue[]) {
  bytes = prepareXlsxArchive(bytes, { strict: true, allowInertPrinterSettings: true, maxEntryUncompressedBytes: 4 * 1024 ** 2, maxTotalUncompressedBytes: 16 * 1024 ** 2 });
  let source: unknown[][];
  try { source = await readSheet(bytes, "Escala"); }
  catch { throw workbookError("Falta a aba “Escala”. Baixe uma nova planilha de folgas e use como modelo."); }
  const dates = visibleDates(input);
  const metadata = text(source[1]?.[0]);
  if (!text(source[0]?.[0]).startsWith(`Filial ${input.branchCode} - `)) throw workbookError("A planilha é de outra filial. Abra o rascunho da mesma filial.");
  if (!metadata.includes(`Jornada escolhida: ${input.defaultWeeklyHours}h.`)) throw workbookError(`Use a planilha da jornada de ${input.defaultWeeklyHours}h semanais deste rascunho.`);
  const head = source[3] ?? [];
  const modern = text(source[2]?.[0]).split(" | ").includes(SCHEDULE_WORKBOOK_FORMAT);
  const calendar = head.slice(5);
  const dayLabel = (value: unknown) => text(value).split(/\s+/)[0]?.replace(/\*$/, "");
  const full = dates.every((date, i) => dayLabel(calendar[i]) === date.slice(8)) && !calendar.slice(dates.length).some(value => text(value));
  const daysByLabel = new Map(dates.map(date => [date.slice(8), date]));
  const columns: { date: string; index: number }[] = [];
  let valid = true;
  for (const [index, cell] of calendar.entries()) {
    if (!text(cell)) continue;
    const date = full ? dates[index] : daysByLabel.size === dates.length ? daysByLabel.get(dayLabel(cell)) : undefined;
    if (!date || columns.at(-1) && date <= (columns.at(-1)?.date ?? "")) { valid = false; break; }
    columns.push({ date, index: index + 5 });
  }
  if (!valid || ["setor", "matricula", "colaborador", "cargo", "horario proposto"].some((title, i) => normalize(head[i]) !== title)) {
    throw workbookError("O cabeçalho ou os dias da aba Escala foram alterados. Baixe uma nova planilha de folgas para preencher.");
  }
  const { hiddenColumns: hidden, hiddenRows, formulas } = scheduleWorksheetLayout(bytes, "Escala");
  if ([1, 2, 3].some(line => formulas.get(line)?.has(0)) || [0, 1, 2, 3, 4].some(column => formulas.get(4)?.has(column))) {
    throw workbookError("Na aba Escala, cole o cabeçalho como valores, sem fórmulas.");
  }
  const visibleColumns = columns.filter(({ index }) => !hidden.some(range => index + 1 >= range.from && index + 1 <= range.to));
  const decemberTransition = isDecember2026Cutover(input);
  const appendixTitle = (row: unknown[]) => SCHEDULE_WORKBOOK_HOURS_APPENDIX_TITLES.has(text(row[0]))
    && !row.slice(1).some(text);
  const appendix = modern ? source.findIndex((row, index) => index >= 4 && appendixTitle(row)) : -1;
  if (appendix >= 0) {
    const header = source[appendix + 1];
    const width = SCHEDULE_WORKBOOK_HOURS_HEADERS.length;
    if (!header || header.slice(width).some(text)
      || !SCHEDULE_WORKBOOK_HOURS_HEADERS.every((label, index) => text(header[index]) === label)
      || source.slice(appendix + 2).some(row => row.some(text) && (
        appendixTitle(row) || row.slice(width).some(text) || !text(row[4]).includes("\nIntervalo: ") || !text(row[4]).includes("\nJornada: ")
      ))) {
      throw workbookError("A seção de horários somente para consulta foi alterada. Baixe outra planilha e preencha as folgas e os horários na tabela acima dessa seção.");
    }
  }
  const data = source.slice(4, appendix < 0 ? undefined : appendix);
  const employeeLines = data.flatMap((row, i) => row.every(cell => !text(cell)) || text(row[0]).startsWith("Setor: ") && !text(row[1])
    ? [] : [{ row, line: i + 5 }]);
  const dataLines = employeeLines.filter(({ line }) => !hiddenRows.has(line));
  const ignoredHiddenRows = employeeLines.length - dataLines.length;
  if (!dataLines.length && ignoredHiddenRows) throw workbookError("Não há colaboradores visíveis na aba Escala. Exiba as linhas que deseja importar.");
  const registeredPeople = new Map(input.employees.map(person => [person.registration, person]));
  const linkedDaysByRegistration = trainingRows(input);
  const extraRegistrations = new Set(dataLines.map(({ row }) => text(row[1])).filter(registration =>
    !registeredPeople.has(registration) && [...(linkedDaysByRegistration.get(registration)?.values() ?? [])].some(day => day.direction === "INBOUND")));
  if (dataLines.length === 0 || dataLines.length - extraRegistrations.size > 250) {
    throw workbookError("A aba Escala precisa ter pelo menos 1 colaborador e suporta até 250, além das realocações já vinculadas.");
  }
  const technicalColumn = (columns.at(-1)?.index ?? 4) + 1;
  const technical = modern ? workbookTechnicalReferences(employeeLines, technicalColumn, formulas,
    hidden.some(range => technicalColumn + 1 >= range.from && technicalColumn + 1 <= range.to)) : undefined;
  const legacyColumns = columns.filter(({ date }) => isLegacyWorkbookDate(date));
  const hasLegacyMarks = decemberTransition && dataLines.some(({ row }) => {
    const registration = text(row[1]);
    if (!registration) return false;
    const linked = linkedDaysByRegistration.get(registration), person = registeredPeople.get(registration);
    return legacyColumns.some(({ index, date }) => {
      if (linked && (linked.has(date) || !person || !active(person, date))) return false;
      const mark = normalize(row[index]);
      return mark && mark !== "np";
    });
  });
  const newPeriodColumns = visibleColumns.filter(({ date }) => !isLegacyWorkbookDate(date));
  const omitsLegacyPrefix = decemberTransition && !hasLegacyMarks && newPeriodColumns.length === 19;
  const keepsOmittedPrefix = decemberTransition && !hasLegacyMarks && newPeriodColumns.length > 0
    && input.scheduleWorkbookLegacyPrefixOmitted === true;
  // Na filial 06, os horários propostos se aplicam somente ao novo período 5×2.
  const transition = canonicalBranchCode(input.branchCode) === "06" && decemberTransition;
  const sourceDays = transition || omitsLegacyPrefix || keepsOmittedPrefix ? newPeriodColumns : visibleColumns;
  const importDates = sourceDays.map(day => day.date), inScope = new Set(importDates);
  if (sourceDays.some(({ index }) => formulas.get(4)?.has(index))) throw workbookError("Na aba Escala, cole as datas do cabeçalho como valores, sem fórmulas.");
  if (!importDates.length) throw workbookError(transition ? "Mostre na aba Escala os dias de 13 a 31/12/2026 que deseja importar. Os dias 01 a 12 pertencem à escala 6×1."
    : "Não há nenhum dia visível na aba Escala. Mostre os dias que deseja importar.");
  const matchesPeriod = (range: string[]) => range.length && metadata.includes(`${label(range[0])} a ${label(range[range.length - 1])}`);
  if (!matchesPeriod(dates) && !matchesPeriod(columns.map(day => day.date))) throw workbookError("As datas não correspondem ao rascunho. Use a planilha do mês correto.");
  const found = new Map<string, number>();
  const repeated = new Set<string>();
  const untimedPeople = new Set(input.employees.filter(person => effectiveScheduleMode(person) === "UNTIMED").map(person => person.registration));
  const rows: WorkbookRow[] = [];
  const issues = collected ?? [];
  let weekly: ReturnType<typeof readWeeklyApplications> | undefined;
  const readRow = async (row: unknown[], line: number) => {
    const calculated = formulas.get(line);
    const formulaDate = sourceDays.find(({ index }) => calculated?.has(index))?.date;
    if (calculated?.has(1) || calculated?.has(4) || formulaDate) throw rowError(line, `Cole como valor, sem fórmula: ${calculated?.has(1)
      ? "Matrícula" : calculated?.has(4) ? "Horário proposto" : label(formulaDate ?? "")}.`);
    if (row[1] != null && typeof row[1] !== "string") throw rowError(line, "A matrícula não está como texto. Na coluna “Matrícula”, formate a célula como Texto e digite a matrícula com os zeros do cadastro.");
    const registration = text(row[1]);
    if (!registration || registration.length > 60) throw rowError(line, "Preencha a coluna “Matrícula” com o valor do cadastro.");
    if (found.has(registration)) {
      repeated.add(registration);
      throw rowError(line, `Matrícula repetida na linha ${found.get(registration)}. Confira as duas linhas e deixe apenas uma por pessoa.`);
    }
    found.set(registration, line);
    const linked = linkedDaysByRegistration.get(registration);
    const staleTrainingDates = [...(technical?.trainingDates.get(registration) ?? [])].filter(date => inScope.has(date) && !linked?.has(date));
    if (staleTrainingDates.length) {
      const message = "A realocação desta pessoa mudou desde a exportação. Baixe uma planilha atualizada e confira os dias novamente.";
      throw new ScheduleWorkbookContentError(`Linha ${line}: ${message}`, { issues: [{ line, message, source: "DRAFT", checks: [{
        source: "DRAFT", title: "Realocação alterada", column: "Dias da escala", dates: staleTrainingDates.sort(), message,
      }] }] });
    }
    const person = registeredPeople.get(registration);
    const localParticipant = person && isEscalaPlanningParticipant(person) ? person : undefined;
    const trainingOnly = Boolean(linked && (localParticipant
      ? !importDates.some(date => !linked.has(date) && active(localParticipant, date))
      : [...linked.values()].some(day => day.direction === "INBOUND")));
    const visibleClock = text(row[4]);
    const entered = linked && !trainingOnly ? visibleClock.split(/(?:^|\r?\n)Treinamento:/, 1)[0].trim() : visibleClock;
    const savedReference = technical?.references.get(registration);
    const reference = savedReference?.display === entered ? savedReference.reference : entered;
    const paidBreak = reference.endsWith(WORKBOOK_PAID_BREAK_MARKER);
    const untimedReference = /^ENC(?:\s|$)/i.test(reference);
    const rests = new Set<string>(), duties = new Set<string>(), works = new Set<string>(), held = new Set<string>(), workDates = new Set<string>();
    const heldMarks = new Map<string, WorkbookHeldMark>();
    const absenceMarks = new Set<string>(), blankDates = new Set<string>();
    const compactWork = new Map<string, string>();
    const trainingChanges: string[] = [];
    const protectedDates = new Set<string>();
    const issueStart = issues.length;
    for (const { index, date } of sourceDays) {
      const value = normalize(row[index]).toUpperCase();
      const trainingDay = linked?.get(date);
      if (trainingDay) {
        protectedDates.add(date);
        held.add(date);
        if (!matchesTrainingMark(value, trainingDay)) trainingChanges.push(date);
        continue;
      }
      if (trainingOnly) { held.add(date); continue; }
      if (["F", "F*", "FOLGA"].includes(value)) rests.add(date);
      else if (value === "ENC") duties.add(date);
      else if (!value || ["NP", "FE", "FE*", "AF", "FV", "X"].includes(value)) {
        held.add(date);
        if (!value) blankDates.add(date);
        if (value === "AF") absenceMarks.add(date);
        if (value === "AF" || value === "FV" || value === "FE" || value === "FE*") heldMarks.set(date, value === "FE*" ? "FE" : value);
      }
      else if (/^T\d+$/.test(value)) {
        works.add(date);
        workDates.add(date);
        if (untimedReference) duties.add(date);
      }
      else if (["T", "T8H", "T9H"].includes(value)) {
        workDates.add(date);
        if (value === "T" && untimedPeople.has(registration)) duties.add(date);
        else if (modern || value === "T") compactWork.set(date, value);
      }
      else issues.push({
        line, message: `Marcação não reconhecida em ${label(date)}. Use F para folga, T para trabalho ou mantenha a marcação original.`,
        checks: [{ source: "FILE", title: "Marcação de dia não reconhecida", column: "Dias da escala", dates: [date],
          message: "A célula tem uma marcação que a planilha não aceita.", action: "Use F para folga, T para trabalho ou copie a marcação original. Não altere feriados e afastamentos salvos." }],
      });
    }
    const unmarkedCalendar = !trainingOnly && sourceDays.every(({ index }) => !text(row[index]));
    const { clocks, paidBreakDates } = trainingOnly || unmarkedCalendar
      ? { clocks: new Map<string, TurnoClockMarks>(), paidBreakDates: new Set<string>() }
      : await clockValues(
        paidBreak ? reference.slice(0, -WORKBOOK_PAID_BREAK_MARKER.length) : reference, dates, line, workDates,
        async () => {
          weekly ??= readWeeklyApplications(bytes, input, importDates);
          return (await weekly)?.(registration);
        },
      );
    // A compact T is explicit attendance when the row supplies a usable clock,
    // including older exports. It never supplies the clock by itself.
    for (const [date, value] of compactWork) {
      if (paidBreak || paidBreakDates.has(date)) continue;
      const marks = clocks.get(date);
      if (!marks) {
        if (modern) collectRowError(rowError(line, `Falta um horário para ${label(date)}. Preencha a coluna “Horário proposto”.`), issues, line);
      }
      else if (value !== "T" && turnoClockWorkMinutes(marks).reduce((sum, minutes) => sum + minutes, 0) !== (value === "T8H" ? 480 : 540)) {
        collectRowError(rowError(line, `A marcação em ${label(date)} não corresponde à duração do “Horário proposto”. Confira o horário ou use T.`, marks), issues, line);
      } else works.add(date);
    }
    if (issues.length > issueStart) return;
    rows.push({ line, registration, dates: importDates, clocks: new Map([...clocks].filter(([date]) => inScope.has(date) && !held.has(date))),
      ...(linked ? { training: { days: protectedDates, changes: trainingChanges, only: trainingOnly } } : {}),
      ...(unmarkedCalendar ? { unmarkedCalendar: true as const } : {}),
      ...(entered && !savedReference ? { legacyClock: true as const } : {}),
      ...(entered && savedReference && savedReference.display !== entered ? { proposedClockEdited: true as const } : {}),
      rests, duties, works, held, workDates, ...(blankDates.size ? { blankDates } : {}), ...(absenceMarks.size ? { absenceMarks } : {}), ...(heldMarks.size ? { heldMarks } : {}),
      ...(omitsLegacyPrefix ? { omitsLegacyPrefix: true as const } : {}), ...(paidBreak ? { paidBreak: true as const } : {}),
      ...(paidBreakDates.size ? { paidBreakDates: new Set([...paidBreakDates].filter(date => inScope.has(date) && !held.has(date))) } : {}) });
  };
  for (const { row, line } of dataLines) {
    try { await readRow(row, line); } catch (error) { collectRowError(error, issues, line); }
  }
  if (!collected && issues.length) throw workbookIssuesError({ issues });
  const accepted = rows.filter(row => !repeated.has(row.registration));
  if (ignoredHiddenRows && accepted[0]) accepted[0].ignoredHiddenRows = ignoredHiddenRows;
  return accepted;
}

const assignmentKey = (day: Pick<EscalaAssignment, "employeeId" | "date">) => `${day.employeeId}\0${day.date}`;
const active = (person: EscalaEmployee, date: string) => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil);
type CatalogClock = { code: number | null; archived: boolean };
type ScheduleWorkbookStats = {
  people: number; restChanges: number; clockChanges: number; preserved: number;
  fixed: { registration: string; days: string[] }[];
  legacyPrefix?: { cleared: number; protected: number; untouched?: number };
};
type PreservedHolidayRest = { line: number; holiday: string; rest: string };

export function planScheduleWorkbook(input: EscalaInput, rows: WorkbookRow[], catalog: ReadonlyMap<string, CatalogClock>, preserveImplicitLocks = false, collected?: WorkbookIssue[], replaceManualClockLines: ReadonlySet<number> = new Set()) {
  const effectiveCalendar = applyBranchRestCalendar(input);
  const dates = visibleDates(input), visible = new Set(dates);
  const fullWeeks = planningWeeks(input).filter(week => week.dates.length === 7 && week.dates.every(day => visible.has(day)));
  const activeWeeks = new Set(fullWeeks.flatMap(week => week.dates));
  const closed = new Set(effectiveCalendar.policy.closedDates), holidays = new Set(input.policy.holidayDates);
  const closedHolidays = operationalClosedHolidayDates(effectiveCalendar);
  const saved = new Map(input.assignments.map(day => [assignmentKey(day), day])), employees = new Map(input.employees.map(person => [person.registration, person]));
  const local = new Map<string, EscalaInput["shifts"]>();
  const legacyPaidClocks = new Map<string, Set<string>>();
  for (const shift of input.shifts) {
    const result = markingsFromShift(shift);
    if (!result.ok) {
      if (result.reason === "PAID_BREAK") {
        // Old exports had only clock pairs; do not reinterpret matching saved paid shifts as unpaid.
        const unpaidGeometry = markingsFromShift({ segments: shift.segments.map(segment =>
          segment.kind === "PAID_BREAK" ? { ...segment, kind: "BREAK" } : segment) });
        if (unpaidGeometry.ok) {
          const key = markingKey(unpaidGeometry.markings), ids = legacyPaidClocks.get(key) ?? new Set<string>();
          ids.add(shift.id); legacyPaidClocks.set(key, ids);
        }
      }
      continue;
    }
    const key = markingKey(result.markings);
    const list = local.get(key) ?? [];
    list.push(shift); local.set(key, list);
  }
  const missing = new Map<string, TurnoClockMarks>();
  const usedClocks = new Map<string, TurnoClockMarks>();
  const additionalShifts = new Map<string, EscalaInput["shifts"][number]>();
  const issues = collected ?? [];
  const markingWarnings: WorkbookIssue[] = [];
  const manualClockChoices: { line: number; days: number }[] = [];
  const acceptedRows: WorkbookRow[] = [];
  const preservedHolidayRests: PreservedHolidayRest[] = [];
  const stats: ScheduleWorkbookStats = { people: 0, fixed: [], restChanges: 0, clockChanges: 0, preserved: 0 };
  const protectedAssignment = (old: EscalaAssignment | undefined) => old && (old.locked || preserveImplicitLocks && old.locked !== false);
  const shiftsById = new Map(input.shifts.map(shift => [shift.id, shift]));
  const planRow = (row: WorkbookRow) => {
    if (row.training?.changes.length) markingWarnings.push({ line: row.line, source: "DRAFT",
      message: "As marcações de treinamento foram mantidas. Para mudar folga ou horário nestes dias, use a Gestão da realocação.",
      checks: [{ source: "DRAFT", title: "Realocação preservada", column: "Dias da escala", dates: [...row.training.changes],
        message: "Estes dias estão vinculados a outra filial e não mudam por planilha." }] });
    if (row.training?.only) {
      stats.people++;
      stats.preserved += row.training.days.size;
      acceptedRows.push(row);
      return;
    }
    const issueStart = issues.length;
    const addIssue = (error: ScheduleWorkbookContentError) => collectRowError(error, issues, row.line);
    let preserved = 0, restChanges = 0, clockChanges = 0, manualClockDays = 0;
    const assignmentChanges = new Map<string, EscalaAssignment>();
    const shiftChanges = new Map<string, EscalaInput["shifts"][number]>();
    const registered = employees.get(row.registration);
    if (!registered) throw rowError(row.line, "Matrícula fora da equipe ativa. Confira a matrícula e a equipe da filial.", undefined, "DRAFT");
    if (!isEscalaPlanningParticipant(registered)) {
      throw rowError(row.line, "A matrícula está no rascunho, mas a pessoa não está incluída na escala. Retire esta linha do arquivo ou confira a inclusão em Equipe.", undefined, "DRAFT");
    }
    const original = registered.planningEnabled === false ? applyRestEligibility(registered) : registered;
    const untimed = effectiveScheduleMode(original) === "UNTIMED";
    const reduced = reducedClockMinutes(original, shiftsById);
    const partial = row.dates.length < dates.length;
    const rosterDay = (date: string) => saved.get(assignmentKey({ employeeId: original.id, date }));
    const manualAt = (date: string) => original.manualShiftOverrides?.find(choice => date >= choice.effectiveFrom && date <= choice.effectiveUntil);
    const explicitWork = (date: string) => explicitWorkbookWork(row, date, untimed, manualAt(date)?.markings);
    // Neither the AF cell nor its companion folgas prove a weekly rest pattern.
    const absenceWeeks = new Set(dates.filter(date => active(original, date) && (rosterDay(date)?.kind === "ABSENCE"
      || row.absenceMarks?.has(date) && !closed.has(date))).map(date => weekStart(date, input)));
    const fixed = inferWorkbookFixedRest(input, original.fixedOffDays, row.dates, partial, fullWeeks, date => {
      if (!visible.has(date) || !active(original, date) || holidays.has(date) || closed.has(date) || row.held.has(date)
        || absenceWeeks.has(weekStart(date, input))) return;
      const old = rosterDay(date);
      if (old?.kind === "ABSENCE" || old?.kind === "HOLIDAY") return;
      const keepsAssignment = protectedAssignment(old) || partial && (manualAt(date) || original.manualShiftByDate?.[date]);
      if (row.rests.has(date) && (!keepsAssignment || old?.kind === "OFF")) return partial || activeWeeks.has(date) ? "OFF" : "UNKNOWN";
      return !protectedAssignment(old) && explicitWork(date) ? "WORK" : "UNKNOWN";
    });
    const warn = (date: string, message: string) => markingWarnings.push({ line: row.line, source: "FILE", message: `${label(date)}: ${message}` });
    const wantsClock = (date: string) => !row.rests.has(date) && !row.duties.has(date)
      && (row.clocks.has(date) || row.paidBreakDates?.has(date));
    const resumedManualShifts = new Map<string, string>();
    const editableDates = row.dates.filter(date => {
      if (!visible.has(date)) return false;
      const old = rosterDay(date);
      const held = row.heldMarks?.get(date);
      if (held === "AF" && active(original, date) && old?.kind !== "ABSENCE") {
        warn(date, old?.kind === "HOLIDAY" || closed.has(date) ? "AF em feriado ou dia fechado não cria afastamento. A marcação do rascunho será mantida." : "O AF não corresponde a um afastamento lançado para esta data.");
      } else if (held === "FE" && old?.kind !== "HOLIDAY" && !closedHolidays.has(date)) {
        warn(date, "FE não cria feriado. Confira o calendário da filial.");
      } else if (held === "FV" && active(original, date)) {
        warn(date, "FV não altera o vínculo. Confira as datas de vigência da pessoa.");
      }
      if (!active(original, date) || row.held.has(date)) return false;
      const weekday = dayOfWeek(date);
      if (row.rests.has(date) && (closed.has(date) || old?.kind === "HOLIDAY")) {
        if (old?.kind !== "ABSENCE" && old?.kind !== "HOLIDAY") {
          const kind = closedHolidays.has(date) ? "HOLIDAY" : weekday === 6 ? "OFF" : undefined;
          if (kind && old?.kind !== kind) {
            if (protectedAssignment(old)) {
              if (kind === "OFF") addIssue(rowError(row.line, `${label(date)} está bloqueado. Confira o bloqueio no rascunho antes de importar a folga.`, undefined, "DRAFT"));
            } else {
              assignmentChanges.set(assignmentKey({ employeeId: original.id, date }), {
                employeeId: original.id, date, kind, locked: false,
              });
              if (kind === "OFF") restChanges++;
              return false;
            }
          }
        }
        if (old?.kind !== "OFF") preserved++;
        return false;
      }
      if (old?.kind === "ABSENCE" || old?.kind === "HOLIDAY" || closed.has(date)) {
        if (row.rests.has(date) || row.works.has(date) || wantsClock(date) || row.duties.has(date)) {
          warn(date, "O dia está protegido pelo afastamento, feriado ou fechamento da filial. Nenhuma marcação ou horário foi alterado.");
          preserved++;
        }
        return false;
      }
      if (row.duties.has(date) && !untimed) {
        warn(date, "ENC só vale para quem trabalha sem horário fixo. O dia foi mantido; confira o cadastro.");
        return false;
      }
      if (row.duties.has(date) && (row.clocks.has(date) || row.paidBreakDates?.has(date))) {
        addIssue(rowError(row.line, "Essa pessoa não tem controle de horário. Alterne somente as folgas."));
        return false;
      }
      if (row.works.has(date) && !row.duties.has(date) && !wantsClock(date)) {
        warn(date, "O código de turno não traz um horário. O dia foi mantido; preencha o “Horário proposto”.");
        return false;
      }
      const fixedWeekendSaturday = input.policy.planningProfile === "FIXED_WEEKEND_ENTRY_ONLY" && weekday === 5;
      if (row.rests.has(date) && holidays.has(date) && weekday !== 6 && !fixedWeekendSaturday && !input.policy.holidayRestAllowed) {
        if (!fixed.includes(weekday)) {
          addIssue(rowError(row.line, `${label(date)} está cadastrado como feriado. Mantenha a marcação do rascunho para esse dia.`, undefined, "RULE"));
        }
        preserved++;
        return false;
      }
      const overridesFixedPreference = original.fixedOffDays.includes(weekday) && explicitWork(date);
      if (protectedAssignment(old)) {
        const oldShift = old?.shiftId ? shiftsById.get(old.shiftId) : undefined;
        if (changesProtectedSchedule(old?.kind, oldShift, row.rests.has(date), row.duties.has(date), wantsClock(date), row.clocks.get(date))) {
          if (!partial) addIssue(rowError(row.line, `${label(date)} está bloqueado. Mantenha a marcação do rascunho para esse dia.`, undefined, "DRAFT"));
          else warn(date, "Dia bloqueado no rascunho. Nenhuma marcação ou horário foi alterado.");
          preserved++;
        }
        return false;
      }
      if (original.fixedOffDays.includes(weekday) && !overridesFixedPreference && !row.rests.has(date)) return false;
      const manual = manualAt(date);
      const manualShiftId = original.manualShiftByDate?.[date] ?? manual?.shiftId;
      const requested = row.clocks.get(date);
      const savedWorkOrRest = old?.kind === "WORK" || old?.kind === "OFF";
      const differs = manual && savedWorkOrRest && requested && markingKey(requested) !== markingKey(manual.markings)
        && changesProtectedSchedule(old.kind, old.shiftId ? shiftsById.get(old.shiftId) : undefined, false, false, true, requested);
      const needsChoice = partial && row.legacyClock && differs && row.workDates.has(date) && !holidays.has(date);
      const replaceClock = !holidays.has(date) && row.workDates.has(date) && wantsClock(date)
        && (reduced !== undefined || row.proposedClockEdited && manual && savedWorkOrRest && row.works.has(date)
          || needsChoice && replaceManualClockLines.has(row.line));
      // A saved clock is not a lock on attendance. Reuse its exact shift when an editable rest becomes work.
      if (old?.kind === "OFF" && manualShiftId && requested && wantsClock(date) && row.works.has(date)
        && local.get(markingKey(requested))?.some(shift => shift.id === manualShiftId)) {
        resumedManualShifts.set(date, manualShiftId);
        return true;
      }
      if (!partial || !manualShiftId || row.rests.has(date) || overridesFixedPreference && !differs || replaceClock) return true;
      if (needsChoice) manualClockDays++;
      else if (requested && ((old?.kind === "WORK"
        && changesProtectedSchedule(old.kind, old.shiftId ? shiftsById.get(old.shiftId) : undefined, false, false, true, requested))
        || old?.kind === "OFF" && row.works.has(date))) {
        warn(date, "O horário deste dia foi mantido. Para substituir uma escolha manual, edite o “Horário proposto” no arquivo exportado deste planejamento.");
      }
      if (row.rests.has(date) && old?.kind !== "OFF" || row.clocks.has(date) && old?.kind === "WORK") preserved++;
      return false;
    });
    const editable = new Set(editableDates);
    const plannedKind = (date: string) => {
      const prior = assignmentChanges.get(assignmentKey({ employeeId: original.id, date })) ?? rosterDay(date);
      if (!editable.has(date)) return prior?.kind;
      if (row.rests.has(date)) return "OFF";
      if (row.duties.has(date) && untimed) return "DUTY";
      return row.clocks.has(date) ? "WORK" : prior?.kind;
    };
    const retainedRests = retainRestOnClosedHoliday({ calendar: effectiveCalendar, person: original, fullWeeks,
      importedDates: row.dates, requestedRests: row.rests, closedHolidays, fixed, plannedKind, savedDay: rosterDay });
    const activeDates = editableDates.filter(date => !retainedRests.has(date));
    const importedDays = new Set(row.dates);
    const neutralClockDay = (date: string) => importedDays.has(date) && visible.has(date) && active(original, date)
      && (rosterDay(date)?.kind === "OFF" && row.rests.has(date)
        || rosterDay(date)?.kind === "HOLIDAY" && row.heldMarks?.get(date) === "FE"
        || rosterDay(date)?.kind === "ABSENCE" && row.heldMarks?.get(date) === "AF");
    const clockDates = activeDates.filter(wantsClock);
    const weeks = new Map<string, Set<string>>();
    for (const date of clockDates) {
      if (row.paidBreakDates?.has(date)) { addIssue(paidBreakError(row.line, date)); continue; }
      const marks = row.clocks.get(date);
      if (!marks) continue;
      const key = markingKey(marks), dated = manualAt(date);
      // A saved exception does not introduce another ordinary weekly clock.
      if (dated && markingKey(dated.markings) === key) continue;
      const start = weekStart(date, input), kinds = weeks.get(start) ?? new Set<string>();
      kinds.add(key); weeks.set(start, kinds);
    }
    const variableWeeks = new Set([...weeks].filter(([, kinds]) => kinds.size > 1).map(([start]) => start));
    if (reduced === undefined && clockDates.some(date => variableWeeks.has(weekStart(date, input)) && !usesMixed42Week(input, original, date))) {
      addIssue(rowError(row.line, "Use um horário por pessoa, exceto nas semanas já configuradas com horários de 8h e 9h."));
    }
    let person = original;
    const schedules = new Map<string, { shiftId: string; marks: TurnoClockMarks; code: number | null }>();
    const checkedClocks = new Set<string>();
    for (const date of clockDates) {
      const marks = row.clocks.get(date);
      if (!marks) continue;
      const key = markingKey(marks), real = catalog.get(key);
      const paidIds = legacyPaidClocks.get(key);
      const existingShift = rosterDay(date)?.shiftId ?? "";
      const confirmedUnpaid = row.paidBreakDates && local.get(key)?.some(shift => shift.id === existingShift);
      if (row.paidBreak || paidIds && (paidIds.has(existingShift) || !confirmedUnpaid && person.shiftIds.some(id => paidIds.has(id)))) {
        addIssue(paidBreakError(row.line, date));
        continue;
      }
      if (checkedClocks.has(key)) continue;
      checkedClocks.add(key);
      if (real?.archived) {
        const label = real.code === null ? "O horário informado" : `O turno de código ${real.code}`;
        addIssue(rowError(row.line, `${label} foi retirado. Restaure-o no catálogo ou escolha outro horário.`, marks, "DRAFT"));
        continue;
      }
      const aliases = local.get(key) ?? [];
      const same = aliases.find(shift => activeDates.some(day => saved.get(assignmentKey({employeeId: person.id, date: day}))?.shiftId === shift.id))
        ?? aliases.find(shift => person.shiftIds.includes(shift.id)) ?? aliases[0];
      const shiftId = same?.id ?? "xlsx-" + createHash("sha256").update(key).digest("hex").slice(0, 20);
      const changingWork = clockDates.some(day => markingKey(row.clocks.get(day) ?? ["","","",""]) === key
        && (!same || saved.get(assignmentKey({ employeeId: person.id, date: day }))?.shiftId !== same.id));
      if ((!real?.code || changingWork) && !fitsTurnoWorkBlockLimit(marks)) {
        issues.push(workBlockIssue(row.line, marks));
        continue;
      }
      if (!real?.code || changingWork) {
        const mealIssue = turnoClockMealIssue(marks);
        if (mealIssue) { addIssue(rowError(row.line, mealIssue, marks)); continue; }
      }
      if (reduced !== undefined && changingWork) {
        const [first, second] = turnoClockWorkMinutes(marks);
        if (first + second !== reduced) {
          addIssue(rowError(row.line, `Esse horário precisa manter a jornada cadastrada de ${minutesClock(reduced)}.`, marks, "RULE"));
          continue;
        }
      }
      schedules.set(key, { shiftId, marks, code: real?.code ?? null });
    }
    if (issues.length > issueStart) return;
    if (schedules.size && effectiveScheduleMode(person) === "UNTIMED") throw rowError(row.line, "Esta pessoa está cadastrada sem horário fixo. Retire o horário da coluna “Horário proposto” e altere somente as folgas.");
    if (schedules.size && effectiveScheduleMode(person) === "MISSING") {
      if (partial) throw rowError(row.line, "Cadastre primeiro o horário desta pessoa, sem alterar os dias fora da planilha.");
      // The workbook is an explicit choice of a known clock, not inferred attendance.
      person = { ...person, scheduleMode: "TIMED" };
    }
    let reuse: { schedule: NonNullable<ReturnType<typeof schedules.get>>; from: string; until: string } | undefined;
    const flush = () => {
      if (!reuse) return;
      const { schedule, from, until } = reuse;
      person = withManualShiftOverride(person, { catalogCode: schedule.code, shiftId: schedule.shiftId, markings: schedule.marks,
        effectiveFrom: from, effectiveUntil: until });
      reuse = undefined;
    };
    for (const date of activeDates) {
      const id = assignmentKey({ employeeId: person.id, date });
      const old = saved.get(id), marks = wantsClock(date) ? row.clocks.get(date) : undefined;
      const checkedSchedule = marks && schedules.get(markingKey(marks));
      const resumedShift = resumedManualShifts.get(date);
      const schedule = checkedSchedule && resumedShift ? { ...checkedSchedule, shiftId: resumedShift } : checkedSchedule;
      const datedShift = resumedShift ?? manualAt(date)?.shiftId;
      if (schedule && !row.rests.has(date) && datedShift !== schedule.shiftId && reduced === undefined && variableWeeks.has(weekStart(date, input))) {
        flush();
        if (partial && !(person.manualShiftBaseIds ?? person.shiftIds).includes(schedule.shiftId)) {
          addIssue(rowError(row.line, `Em ${label(date)}, use um dos horários já autorizados para essa jornada mista.`, schedule.marks));
          continue;
        }
        if (datedShift) {
          addIssue(rowError(row.line, `${label(date)} já tem um horário escolhido manualmente. Mantenha o horário do rascunho para esse dia.`, schedule.marks));
          continue;
        }
        const option = manualCatalogShift({ catalogCode: schedule.code, shiftId: schedule.shiftId, markings: schedule.marks, effectiveFrom: date, effectiveUntil: date });
        if (!shiftsById.has(option.id)) shiftChanges.set(option.id, option);
        const allowed = [...new Set([...person.shiftIds, schedule.shiftId])];
        person = { ...person, shiftIds: allowed, manualShiftBaseIds: person.manualShiftBaseIds ? [...new Set([...person.manualShiftBaseIds, schedule.shiftId])] : undefined };
      } else if (schedule && ((datedShift ?? original.fixedImportedShiftId) !== schedule.shiftId
        || old?.kind === "WORK" && old.shiftId !== schedule.shiftId)) {
        if (reuse?.schedule !== schedule || !clockRangeCanContinue(reuse.until, date, neutralClockDay, manualAt, schedule.shiftId)) flush();
        if (!reuse) reuse = { schedule, from: date, until: date };
        else reuse.until = date;
      } else if (!neutralClockDay(date)) flush();
      const off = row.rests.has(date);
      // Cells without an explicit rest or a proposed clock never create attendance.
      const duty = row.duties.has(date) && effectiveScheduleMode(person) === "UNTIMED";
      if (!off && !schedule && !duty) continue;
      const kind = off ? "OFF" : duty ? "DUTY" : "WORK";
      if (kind === "DUTY" && person.scheduleMode !== "UNTIMED") person = { ...person, scheduleMode: "UNTIMED" };
      const shiftId = kind === "WORK" ? schedule?.shiftId ?? old?.shiftId : undefined;
      if (old?.kind === kind && old.shiftId === shiftId) continue;
      if (!off && kind === "WORK" && !shiftId) {
        addIssue(rowError(row.line, `Falta um horário para ${label(date)}. Preencha a coluna “Horário proposto”.`));
        continue;
      }
      if (off !== (old?.kind === "OFF")) restChanges++;
      if (kind === "WORK" && shiftId !== old?.shiftId) clockChanges++;
      assignmentChanges.set(id, { employeeId: person.id, date, kind, ...(shiftId ? { shiftId } : {}), locked: false });
    }
    if (issues.length > issueStart) return;
    flush();
    if (JSON.stringify(fixed) !== JSON.stringify(person.fixedOffDays)) {
      stats.fixed.push({ registration: person.registration, days: fixed.map(day => weekdays[day]) });
      person = withFixedRestSlots({ ...person, preferredOffDays: person.preferredOffDays.filter(day => !fixed.includes(day)) }, [
        { enabled: fixed[0] !== undefined, weekday: fixed[0] ?? null },
        { enabled: fixed[1] !== undefined, weekday: fixed[1] ?? null },
      ]);
    }
    employees.set(row.registration, person);
    for (const [id, day] of assignmentChanges) saved.set(id, day);
    for (const [id, shift] of shiftChanges) additionalShifts.set(id, shift);
    for (const [key, { marks, code }] of schedules) {
      if (!code) missing.set(key, marks);
      usedClocks.set(key, marks);
    }
    for (const [rest, holiday] of retainedRests) preservedHolidayRests.push({ line: row.line, holiday, rest });
    stats.preserved += preserved + retainedRests.size;
    stats.restChanges += restChanges;
    stats.clockChanges += clockChanges;
    stats.people++;
    if (manualClockDays) manualClockChoices.push({ line: row.line, days: manualClockDays });
    acceptedRows.push(row);
  };
  for (const row of rows) {
    try { planRow(row); } catch (error) { collectRowError(error, issues, row.line); }
  }
  if (!collected && issues.length) throw workbookIssuesError({ issues });
  const onlyTraining = acceptedRows.length > 0 && acceptedRows.every(row => row.training?.only);
  if (onlyTraining) return { input, stats, missing: [...missing.values()], usedClocks, acceptedRows, preservedHolidayRests, markingWarnings, manualClockChoices, onlyTraining };
  const importedDates = rows[0]?.dates;
  const transition = isDecember2026Cutover(input);
  const includesLegacyDecember = !isPayrollPeriod(input) && importedDates?.some(isLegacyWorkbookDate);
  const onlyNewPeriod = transition && importedDates !== undefined && importedDates.length > 0 && !includesLegacyDecember;
  const retainsTrainingScope = importedDates && (input.trainingTransfers ?? []).some(link => link.days.some(day => !importedDates.includes(day.date)));
  const clearsLegacyPrefix = !retainsTrainingScope && !issues.length && onlyNewPeriod && importedDates.length === 19 && rows.every(row => row.omitsLegacyPrefix === true);
  if (clearsLegacyPrefix) {
    const importedPeople = new Set(acceptedRows.flatMap(row => {
      const person = employees.get(row.registration);
      return person && !row.training?.only ? [person.id] : [];
    }));
    stats.legacyPrefix = clearImportedLegacyPrefix(saved, importedPeople, protectedAssignment);
  }
  const next = materializeManualShiftOverrides({ ...input,
    // A full-month import is still an imported grid. Keep the same precedence
    // over personal defaults as a partial import, including when it is published.
    scheduleWorkbookDates: retainsTrainingScope ? input.scheduleWorkbookDates : importedDates && [...importedDates],
    scheduleWorkbookLegacyPrefixOmitted: retainsTrainingScope ? input.scheduleWorkbookLegacyPrefixOmitted
      : clearsLegacyPrefix || onlyNewPeriod && input.scheduleWorkbookLegacyPrefixOmitted ? true : undefined,
    shifts: [...input.shifts, ...additionalShifts.values()], employees: input.employees.map(person => employees.get(person.registration) ?? person),
    assignments: [...saved.values()], needsRegeneration: false, coverageBasis: undefined });
  return { input: { ...next, generationBasis: generationScenarioBasis(next) }, stats, missing: [...missing.values()], usedClocks, acceptedRows, preservedHolidayRests, markingWarnings, manualClockChoices, onlyTraining };
}

export function workbookClockKeys(rows: WorkbookRow[]) {
  const unique = new Map<string, TurnoClockMarks>();
  for (const row of rows) for (const marks of row.clocks.values()) unique.set(markingKey(marks), marks);
  return unique;
}

export { bindWorkbookCatalog } from "./schedule-workbook-planning-rules";
