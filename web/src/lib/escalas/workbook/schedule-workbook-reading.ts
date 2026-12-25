import { readSheet } from "read-excel-file/node";
import { prepareXlsxArchive } from "@/lib/spreadsheets/xlsx-security";
import { canonicalBranchCode } from "../branch/branch-code";
import { visibleDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { isLegacyWorkbookDate } from "../validation/labor-rules";
import { isDecember2026Cutover } from "../calendar/planning-calendar";
import { scheduleWorksheetLayout, workbookTechnicalReferences } from "./schedule-workbook-columns";
import type { WorkbookLinePeople } from "./schedule-workbook-people";
import { clockValues, isZeroMarksReference, readWeeklyApplications } from "./schedule-workbook-clocks";
import {
  SCHEDULE_WORKBOOK_FORMAT,
  SCHEDULE_WORKBOOK_HOURS_APPENDIX_TITLES,
  SCHEDULE_WORKBOOK_HOURS_HEADERS,
  WORKBOOK_PAID_BREAK_MARKER,
} from "./schedule-workbook-contracts";
import { collectRowError, rowError, ScheduleWorkbookContentError, workbookError, workbookIssuesError, type WorkbookIssue } from "./schedule-workbook-errors";
import { turnoClockWorkMinutes } from "../shift-catalog/domain";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import type { EscalaInput, EscalaTrainingTransfer } from "../types";
import { rehiredWorkbookLines, resolveNumericRegistrations, workbookBinding } from "./schedule-workbook-registration";
import { active, label, normalize, text, type WorkbookHeldMark, type WorkbookRow } from "./schedule-workbook-row";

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

export async function readScheduleWorkbook(bytes: Buffer, input: EscalaInput, collected?: WorkbookIssue[], people?: WorkbookLinePeople) {
  bytes = prepareXlsxArchive(bytes, {
    strict: true,
    allowInertPrinterSettings: true,
    maxEntryUncompressedBytes: 4 * 1024 ** 2,
    maxTotalUncompressedBytes: 16 * 1024 ** 2,
  });
  let source: unknown[][];
  try {
    source = await readSheet(bytes, "Escala");
  } catch {
    throw workbookError("Falta a aba “Escala”. Baixe uma nova planilha de folgas e use como modelo.");
  }
  const dates = visibleDates(input);
  const metadata = text(source[1]?.[0]);
  if (!text(source[0]?.[0]).startsWith(`Filial ${input.branchCode} - `)) throw workbookError("A planilha é de outra filial. Abra o rascunho da mesma filial.");
  if (!metadata.includes(`Jornada escolhida: ${input.defaultWeeklyHours}h.`))
    throw workbookError(`Use a planilha da jornada de ${input.defaultWeeklyHours}h semanais deste rascunho.`);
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
    if (!date || (columns.at(-1) && date <= (columns.at(-1)?.date ?? ""))) {
      valid = false;
      break;
    }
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
  const appendixTitle = (row: unknown[]) => SCHEDULE_WORKBOOK_HOURS_APPENDIX_TITLES.has(text(row[0])) && !row.slice(1).some(text);
  const appendix = modern ? source.findIndex((row, index) => index >= 4 && appendixTitle(row)) : -1;
  if (appendix >= 0) {
    const header = source[appendix + 1];
    const width = SCHEDULE_WORKBOOK_HOURS_HEADERS.length;
    if (
      !header ||
      header.slice(width).some(text) ||
      !SCHEDULE_WORKBOOK_HOURS_HEADERS.every((label, index) => text(header[index]) === label) ||
      source
        .slice(appendix + 2)
        .some(
          row =>
            row.some(text) &&
            (appendixTitle(row) || row.slice(width).some(text) || !text(row[4]).includes("\nIntervalo: ") || !text(row[4]).includes("\nJornada: ")),
        )
    ) {
      throw workbookError(
        "A seção de horários somente para consulta foi alterada. Baixe outra planilha e preencha as folgas e os horários na tabela acima dessa seção.",
      );
    }
  }
  // Matrícula numérica (célula sem formato Texto) tem os zeros completados pelo cadastro quando só uma corresponde.
  const numeric = resolveNumericRegistrations(
    source.slice(4, appendix < 0 ? undefined : appendix),
    5,
    [
      ...input.employees.map(person => ({ registration: person.registration, name: person.name })),
      ...[...trainingRows(input).keys()].map(registration => ({ registration })),
    ],
    2,
  );
  const data = numeric.rows;
  const employeeLines = data.flatMap((row, i) =>
    row.every(cell => !text(cell)) || (text(row[0]).startsWith("Setor: ") && !text(row[1])) ? [] : [{ row, line: i + 5 }],
  );
  const dataLines = employeeLines.filter(({ line }) => !hiddenRows.has(line));
  const ignoredHiddenRows = employeeLines.length - dataLines.length;
  if (!dataLines.length && ignoredHiddenRows) throw workbookError("Não há colaboradores visíveis na aba Escala. Exiba as linhas que deseja importar.");
  const registeredPeople = new Map(input.employees.map(person => [person.registration, person]));
  for (const { row, line } of dataLines) {
    const registration = text(row[1]),
      name = registeredPeople.get(registration)?.name ?? text(row[2]);
    people?.set(line, { ...(registration ? { registration } : {}), ...(name ? { name } : {}) });
  }
  const linkedDaysByRegistration = trainingRows(input);
  const extraRegistrations = new Set(
    dataLines
      .map(({ row }) => text(row[1]))
      .filter(
        registration =>
          !registeredPeople.has(registration) && [...(linkedDaysByRegistration.get(registration)?.values() ?? [])].some(day => day.direction === "INBOUND"),
      ),
  );
  if (dataLines.length === 0 || dataLines.length - extraRegistrations.size > 250) {
    throw workbookError("A aba Escala precisa ter pelo menos 1 colaborador e suporta até 250, além das realocações já vinculadas.");
  }
  const technicalColumn = (columns.at(-1)?.index ?? 4) + 1;
  const technical = modern
    ? workbookTechnicalReferences(
        employeeLines,
        technicalColumn,
        formulas,
        hidden.some(range => technicalColumn + 1 >= range.from && technicalColumn + 1 <= range.to),
      )
    : undefined;
  const legacyColumns = columns.filter(({ date }) => isLegacyWorkbookDate(date));
  const hasLegacyMarks =
    decemberTransition &&
    dataLines.some(({ row }) => {
      const registration = text(row[1]);
      if (!registration) return false;
      const linked = linkedDaysByRegistration.get(registration),
        person = registeredPeople.get(registration);
      return legacyColumns.some(({ index, date }) => {
        if (linked && (linked.has(date) || !person || !active(person, date))) return false;
        const mark = normalize(row[index]);
        return mark && mark !== "np";
      });
    });
  const newPeriodColumns = visibleColumns.filter(({ date }) => !isLegacyWorkbookDate(date));
  const omitsLegacyPrefix = decemberTransition && !hasLegacyMarks && newPeriodColumns.length === 19;
  const keepsOmittedPrefix = decemberTransition && !hasLegacyMarks && newPeriodColumns.length > 0 && input.scheduleWorkbookLegacyPrefixOmitted === true;
  // Na filial 06, os horários propostos se aplicam somente ao novo período 5×2.
  const transition = canonicalBranchCode(input.branchCode) === "06" && decemberTransition;
  const sourceDays = transition || omitsLegacyPrefix || keepsOmittedPrefix ? newPeriodColumns : visibleColumns;
  const importDates = sourceDays.map(day => day.date),
    inScope = new Set(importDates);
  if (sourceDays.some(({ index }) => formulas.get(4)?.has(index))) throw workbookError("Na aba Escala, cole as datas do cabeçalho como valores, sem fórmulas.");
  if (!importDates.length)
    throw workbookError(
      transition
        ? "Mostre na aba Escala os dias de 13 a 31/12/2026 que deseja importar. Os dias 01 a 12 pertencem à escala 6×1."
        : "Não há nenhum dia visível na aba Escala. Mostre os dias que deseja importar.",
    );
  const matchesPeriod = (range: string[]) => range.length && metadata.includes(`${label(range[0])} a ${label(range[range.length - 1])}`);
  if (!matchesPeriod(dates) && !matchesPeriod(columns.map(day => day.date)))
    throw workbookError("As datas não correspondem ao rascunho. Use a planilha do mês correto.");
  const found = new Map<string, number>();
  const repeated = new Set<string>();
  // A rehired person has one line per binding; the marks outside each employment say which is which.
  const rehired = rehiredWorkbookLines(
    input.employees,
    dataLines.map(({ row, line }) => {
      const registration = text(row[1]),
        linked = linkedDaysByRegistration.get(registration);
      const marks = sourceDays.filter(({ date }) => !linked?.has(date)).map(({ index, date }) => [date, normalize(row[index]).toUpperCase()] as const);
      return { line, registration, marks: new Map(marks) };
    }),
  );
  const bindingKey = (registration: string, employeeId?: string) => JSON.stringify([registration, employeeId ?? null]);
  const rows: WorkbookRow[] = [];
  const issues = collected ?? [];
  let weekly: ReturnType<typeof readWeeklyApplications> | undefined;
  const readRow = async (row: unknown[], line: number) => {
    const calculated = formulas.get(line);
    const formulaDate = sourceDays.find(({ index }) => calculated?.has(index))?.date;
    if (calculated?.has(1) || calculated?.has(4) || formulaDate)
      throw rowError(
        line,
        `Cole como valor, sem fórmula: ${calculated?.has(1) ? "Matrícula" : calculated?.has(4) ? "Horário proposto" : label(formulaDate ?? "")}.`,
      );
    if (row[1] != null && typeof row[1] !== "string")
      throw rowError(
        line,
        numeric.problems.get(line) ??
          "A matrícula não está como texto. Na coluna “Matrícula”, formate a célula como Texto e digite a matrícula com os zeros do cadastro.",
      );
    const registration = text(row[1]);
    if (!registration || registration.length > 60) throw rowError(line, "Preencha a coluna “Matrícula” com o valor do cadastro.");
    const binding = rehired.get(line);
    const employeeId = binding && "id" in binding ? binding.id : undefined;
    const key = bindingKey(registration, employeeId);
    const first = binding && "repeats" in binding ? binding.repeats : found.get(key);
    if (first !== undefined) {
      const original = rehired.get(first);
      repeated.add(bindingKey(registration, original && "id" in original ? original.id : undefined));
      throw rowError(line, `Matrícula repetida na linha ${first}. Confira as duas linhas e deixe apenas uma por pessoa.`);
    }
    found.set(key, line);
    const linked = linkedDaysByRegistration.get(registration);
    const staleTrainingDates = [...(technical?.trainingDates.get(registration) ?? [])].filter(date => inScope.has(date) && !linked?.has(date));
    if (staleTrainingDates.length) {
      const message = "A realocação desta pessoa mudou desde a exportação. Baixe uma planilha atualizada e confira os dias novamente.";
      throw new ScheduleWorkbookContentError(`Linha ${line}: ${message}`, {
        issues: [
          {
            line,
            message,
            source: "DRAFT",
            checks: [
              {
                source: "DRAFT",
                title: "Realocação alterada",
                column: "Dias da escala",
                dates: staleTrainingDates.sort(),
                message,
              },
            ],
          },
        ],
      });
    }
    const person = workbookBinding(input.employees, registration, importDates, employeeId);
    const localParticipant = person && isEscalaPlanningParticipant(person) ? person : undefined;
    const trainingOnly = Boolean(
      linked &&
        (localParticipant
          ? !importDates.some(date => !linked.has(date) && active(localParticipant, date))
          : [...linked.values()].some(day => day.direction === "INBOUND")),
    );
    const sector = text(row[0]),
      role = text(row[3]);
    if (sector.length > 160 || role.length > 160) throw rowError(line, "Setor e Cargo aceitam até 160 caracteres. Confira as colunas “Setor” e “Cargo”.");
    const untimed = Boolean(person && effectiveScheduleMode(person) === "UNTIMED");
    const visibleClock = text(row[4]);
    const entered = linked && !trainingOnly ? visibleClock.split(/(?:^|\r?\n)Treinamento:/, 1)[0].trim() : visibleClock;
    const hidden = technical?.references.get(line);
    const savedReference = hidden?.registration === registration ? hidden : undefined;
    // Quem troca o horário pode deixar a linha "Última alteração" na célula: ela só informa.
    const reference = !savedReference
      ? entered
      : savedReference.display === entered
        ? savedReference.reference
        : entered.replace(/\r?\nÚltima alteração dia \d{2}\/\d{2}$/, "");
    const paidBreak = reference.endsWith(WORKBOOK_PAID_BREAK_MARKER);
    const untimedReference = /^ENC(?:\s|$)/i.test(reference) || isZeroMarksReference(reference);
    const rests = new Set<string>(),
      duties = new Set<string>(),
      works = new Set<string>(),
      held = new Set<string>(),
      workDates = new Set<string>();
    const heldMarks = new Map<string, WorkbookHeldMark>();
    const absenceMarks = new Set<string>(),
      blankDates = new Set<string>();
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
      if (trainingOnly) {
        held.add(date);
        continue;
      }
      if (["F", "F*", "FOLGA"].includes(value)) rests.add(date);
      else if (value === "ENC") duties.add(date);
      else if (!value || ["NP", "FE", "FE*", "AF", "FV", "X"].includes(value)) {
        held.add(date);
        if (!value) blankDates.add(date);
        if (value === "AF") absenceMarks.add(date);
        if (value === "AF" || value === "FV" || value === "FE" || value === "FE*") heldMarks.set(date, value === "FE*" ? "FE" : value);
      } else if (/^T\d+$/.test(value)) {
        works.add(date);
        workDates.add(date);
        if (untimedReference) duties.add(date);
      } else if (["T", "T8H", "T9H"].includes(value)) {
        workDates.add(date);
        if (value === "T" && untimed) duties.add(date);
        else if (modern || value === "T") compactWork.set(date, value);
      } else
        issues.push({
          line,
          message: `Marcação não reconhecida em ${label(date)}. Use F para folga, T para trabalho ou mantenha a marcação original.`,
          checks: [
            {
              source: "FILE",
              title: "Marcação de dia não reconhecida",
              column: "Dias da escala",
              dates: [date],
              message: "A célula tem uma marcação que a planilha não aceita.",
              action: "Use F para folga, T para trabalho ou copie a marcação original. Não altere feriados e afastamentos salvos.",
            },
          ],
        });
    }
    const unmarkedCalendar = !trainingOnly && sourceDays.every(({ index }) => !text(row[index]));
    const { clocks, paidBreakDates } =
      trainingOnly || unmarkedCalendar
        ? { clocks: new Map<string, TurnoClockMarks>(), paidBreakDates: new Set<string>() }
        : await clockValues(paidBreak ? reference.slice(0, -WORKBOOK_PAID_BREAK_MARKER.length) : reference, dates, line, workDates, async () => {
            weekly ??= readWeeklyApplications(bytes, input, importDates);
            return (await weekly)?.(registration);
          });
    // A compact T is explicit attendance when the row supplies a usable clock,
    // including older exports. It never supplies the clock by itself.
    for (const [date, value] of compactWork) {
      if (paidBreak || paidBreakDates.has(date)) continue;
      const marks = clocks.get(date);
      if (!marks) {
        if (modern) collectRowError(rowError(line, `Falta um horário para ${label(date)}. Preencha a coluna “Horário proposto”.`), issues, line);
      } else if (value !== "T" && turnoClockWorkMinutes(marks).reduce((sum, minutes) => sum + minutes, 0) !== (value === "T8H" ? 480 : 540)) {
        collectRowError(
          rowError(line, `A marcação em ${label(date)} não corresponde à duração do “Horário proposto”. Confira o horário ou use T.`, marks),
          issues,
          line,
        );
      } else works.add(date);
    }
    if (issues.length > issueStart) return;
    rows.push({
      line,
      registration,
      ...(employeeId ? { employeeId } : {}),
      ...(sector ? { sector } : {}),
      ...(role ? { role } : {}),
      dates: importDates,
      clocks: new Map([...clocks].filter(([date]) => inScope.has(date) && !held.has(date))),
      ...(linked ? { training: { days: protectedDates, changes: trainingChanges, only: trainingOnly } } : {}),
      ...(unmarkedCalendar ? { unmarkedCalendar: true as const } : {}),
      ...(entered && !savedReference ? { legacyClock: true as const } : {}),
      ...(entered && savedReference && savedReference.display !== entered ? { proposedClockEdited: true as const } : {}),
      rests,
      duties,
      works,
      held,
      workDates,
      ...(blankDates.size ? { blankDates } : {}),
      ...(absenceMarks.size ? { absenceMarks } : {}),
      ...(heldMarks.size ? { heldMarks } : {}),
      ...(omitsLegacyPrefix ? { omitsLegacyPrefix: true as const } : {}),
      ...(paidBreak ? { paidBreak: true as const } : {}),
      ...(paidBreakDates.size ? { paidBreakDates: new Set([...paidBreakDates].filter(date => inScope.has(date) && !held.has(date))) } : {}),
    });
  };
  for (const { row, line } of dataLines) {
    try {
      await readRow(row, line);
    } catch (error) {
      collectRowError(error, issues, line);
    }
  }
  if (!collected && issues.length) throw workbookIssuesError({ issues });
  const accepted = rows.filter(row => !repeated.has(bindingKey(row.registration, row.employeeId)));
  if (ignoredHiddenRows && accepted[0])
    Object.assign(accepted[0], {
      ignoredHiddenRows,
      ignoredHiddenSectors: [
        ...new Set(
          employeeLines
            .filter(({ line }) => hiddenRows.has(line))
            .map(({ row }) => text(row[0]))
            .filter(Boolean),
        ),
      ],
    });
  return accepted;
}
