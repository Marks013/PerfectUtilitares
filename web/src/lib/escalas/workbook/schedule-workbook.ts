import { restoreSaturdayClocks, revertSaturdayClocks, withWeekdayClockOnSaturdays } from "../rest/saturday-clock";
import { createHash } from "node:crypto";
import { readSheet } from "read-excel-file/node";
import { prepareXlsxArchive } from "@/lib/spreadsheets/xlsx-security";
import { canonicalBranchCode } from "../branch-code";
import { operationalClosedHolidayDates } from "../calendar";
import { dayOfWeek, visibleDates, weekStart } from "../dates";
import { applyRestEligibility, isEscalaPlanningParticipant } from "../eligibility";
import { withFixedRestSlots } from "../rest/fixed-rest";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { generationScenarioBasis } from "../hours-reference";
import { isLegacyWorkbookDate, usesMixed42Week } from "../validation/labor-rules";
import { isDecember2026Cutover, isPayrollPeriod, planningWeeks } from "../planning-calendar";
import { reducedClockMinutes } from "../reduced-clock";
import { applyBranchRestCalendar, usesFixedWeekendProfile } from "../rest/rest-configuration";
import {
  changesProtectedSchedule,
  clearImportedLegacyPrefix,
  clockRangeCanContinue,
  explicitWorkbookWork,
  inferWorkbookFixedRest,
  nearestRowClock,
  resetSavedClocks,
  type WorkbookClockOptions,
} from "./schedule-workbook-planning-rules";
import { scheduleWorksheetLayout, workbookTechnicalReferences } from "./schedule-workbook-columns";
import type { WorkbookLinePeople } from "./schedule-workbook-people";
import type { WorkbookHolidayRestRemoval } from "./schedule-workbook-holiday-rest";
import { clockValues, isZeroMarksReference, readWeeklyApplications } from "./schedule-workbook-clocks";
import {
  SCHEDULE_WORKBOOK_FORMAT,
  SCHEDULE_WORKBOOK_HOURS_APPENDIX_TITLES,
  SCHEDULE_WORKBOOK_HOURS_HEADERS,
  WORKBOOK_PAID_BREAK_MARKER,
} from "./schedule-workbook-contracts";
import {
  collectRowError,
  paidBreakError,
  rowError,
  ScheduleWorkbookContentError,
  workBlockIssue,
  workbookError,
  workbookIssuesError,
  type WorkbookIssue,
} from "./schedule-workbook-errors";
import {
  fitsTurnoWorkBlockLimit,
  markingKey,
  markingsFromShift,
  minutesClock,
  planningMealContext,
  turnoClockMealIssue,
  turnoClockWorkMinutes,
} from "../shift-catalog/domain";
import { manualCatalogShift, materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaTrainingTransfer } from "../types";

type WorkbookHeldMark = "AF" | "FE" | "FV";
type WorkbookTraining = { days: ReadonlySet<string>; changes: readonly string[]; only: boolean };
type WorkbookRow = {
  line: number;
  registration: string;
  sector?: string;
  role?: string;
  dates: string[];
  clocks: Map<string, TurnoClockMarks>;
  rests: Set<string>;
  duties: Set<string>;
  works: Set<string>;
  held: Set<string>;
  workDates: ReadonlySet<string>;
  blankDates?: Set<string>;
  absenceMarks?: Set<string>;
  heldMarks?: ReadonlyMap<string, WorkbookHeldMark>;
  ignoredHiddenRows?: number;
  ignoredHiddenSectors?: string[];
  unmarkedCalendar?: true;
  omitsLegacyPrefix?: true;
  proposedClockEdited?: true;
  legacyClock?: true;
  paidBreak?: true;
  paidBreakDates?: Set<string>;
  training?: WorkbookTraining;
};
const label = (date: string) => date.split("-").reverse().join("/");
const text = (value: unknown) => String(value ?? "").trim();
const normalize = (value: unknown) =>
  text(value)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
const weekdays = ["segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"];
import { resolveNumericRegistrations, workbookBinding } from "./schedule-workbook-registration";
export { ScheduleWorkbookContentError, workbookIssuesError } from "./schedule-workbook-errors";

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
  const untimedPeople = new Set(input.employees.filter(person => effectiveScheduleMode(person) === "UNTIMED").map(person => person.registration));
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
    if (found.has(registration)) {
      repeated.add(registration);
      throw rowError(line, `Matrícula repetida na linha ${found.get(registration)}. Confira as duas linhas e deixe apenas uma por pessoa.`);
    }
    found.set(registration, line);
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
    const person = registeredPeople.get(registration);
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
    const visibleClock = text(row[4]);
    const entered = linked && !trainingOnly ? visibleClock.split(/(?:^|\r?\n)Treinamento:/, 1)[0].trim() : visibleClock;
    const savedReference = technical?.references.get(registration);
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
        if (value === "T" && untimedPeople.has(registration)) duties.add(date);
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
  const accepted = rows.filter(row => !repeated.has(row.registration));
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

const assignmentKey = (day: Pick<EscalaAssignment, "employeeId" | "date">) => `${day.employeeId}\0${day.date}`;
const active = (person: EscalaEmployee, date: string) => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil);
type CatalogClock = { code: number | null; archived: boolean };
type ScheduleWorkbookStats = {
  people: number;
  restChanges: number;
  clockChanges: number;
  preserved: number;
  holidayRestRemovals?: number;
  fixed: { registration: string; days: string[] }[];
  legacyPrefix?: { cleared: number; protected: number; untouched?: number };
};

export function planScheduleWorkbook(
  draft: EscalaInput,
  fileRows: WorkbookRow[],
  catalog: ReadonlyMap<string, CatalogClock>,
  preserveImplicitLocks = false,
  collected?: WorkbookIssue[],
  _replaceManualClockLines: ReadonlySet<number> = new Set(),
  clockOptions: WorkbookClockOptions = {},
) {
  // The plan is made with one clock per person; the FPRE136 Saturday clock returns on the imported days.
  const input = revertSaturdayClocks(draft);
  const rows = withWeekdayClockOnSaturdays(input, fileRows);
  const effectiveCalendar = applyBranchRestCalendar(input);
  const dates = visibleDates(input),
    visible = new Set(dates);
  const fullWeeks = planningWeeks(input).filter(week => week.dates.length === 7 && week.dates.every(day => visible.has(day)));
  const activeWeeks = new Set(fullWeeks.flatMap(week => week.dates));
  const closed = new Set(effectiveCalendar.policy.closedDates),
    holidays = new Set(input.policy.holidayDates);
  const closedHolidays = operationalClosedHolidayDates(effectiveCalendar);
  const saved = new Map(input.assignments.map(day => [assignmentKey(day), day])),
    employees = new Map(input.employees.map(person => [person.id, person]));
  const bindingOf = (row: WorkbookRow) => employees.get(workbookBinding(input.employees, row.registration, row.dates)?.id ?? "");
  const local = new Map<string, EscalaInput["shifts"]>();
  const legacyPaidClocks = new Map<string, Set<string>>();
  for (const shift of input.shifts) {
    const result = markingsFromShift(shift);
    if (!result.ok) {
      if (result.reason === "PAID_BREAK") {
        // Old exports had only clock pairs; do not reinterpret matching saved paid shifts as unpaid.
        const unpaidGeometry = markingsFromShift({
          segments: shift.segments.map(segment => (segment.kind === "PAID_BREAK" ? { ...segment, kind: "BREAK" } : segment)),
        });
        if (unpaidGeometry.ok) {
          const key = markingKey(unpaidGeometry.markings),
            ids = legacyPaidClocks.get(key) ?? new Set<string>();
          ids.add(shift.id);
          legacyPaidClocks.set(key, ids);
        }
      }
      continue;
    }
    const key = markingKey(result.markings);
    const list = local.get(key) ?? [];
    list.push(shift);
    local.set(key, list);
  }
  const missing = new Map<string, TurnoClockMarks>();
  const usedClocks = new Map<string, TurnoClockMarks>();
  const additionalShifts = new Map<string, EscalaInput["shifts"][number]>();
  const issues = collected ?? [];
  const markingWarnings: WorkbookIssue[] = [];
  // Retain the response shape for older clients; explicit workbook clocks now take priority.
  const manualClockChoices: { line: number; days: number }[] = [];
  const holidayRestRemovals: WorkbookHolidayRestRemoval[] = [];
  const acceptedRows: WorkbookRow[] = [];
  const stats: ScheduleWorkbookStats = { people: 0, fixed: [], restChanges: 0, clockChanges: 0, preserved: 0 };
  const protectedAssignment = (old: EscalaAssignment | undefined) => old && (old.locked || (preserveImplicitLocks && old.locked !== false));
  const shiftsById = new Map(input.shifts.map(shift => [shift.id, shift]));
  const planRow = (row: WorkbookRow) => {
    if (row.training?.changes.length)
      markingWarnings.push({
        line: row.line,
        source: "DRAFT",
        message: "As marcações de treinamento foram mantidas. Para mudar folga ou horário nestes dias, use a Gestão da realocação.",
        checks: [
          {
            source: "DRAFT",
            title: "Realocação preservada",
            column: "Dias da escala",
            dates: [...row.training.changes],
            message: "Estes dias estão vinculados a outra filial e não mudam por planilha.",
          },
        ],
      });
    if (row.training?.only) {
      stats.people++;
      stats.preserved += row.training.days.size;
      acceptedRows.push(row);
      return;
    }
    const issueStart = issues.length;
    const addIssue = (error: ScheduleWorkbookContentError) => collectRowError(error, issues, row.line);
    let preserved = 0,
      restChanges = 0,
      clockChanges = 0;
    const assignmentChanges = new Map<string, EscalaAssignment>();
    const rowHolidayRestRemovals: WorkbookHolidayRestRemoval[] = [];
    const shiftChanges = new Map<string, EscalaInput["shifts"][number]>();
    const registered = bindingOf(row);
    if (!registered) throw rowError(row.line, "Matrícula fora da equipe ativa. Confira a matrícula e a equipe da filial.", undefined, "DRAFT");
    if (!isEscalaPlanningParticipant(registered)) {
      throw rowError(
        row.line,
        "A matrícula está no rascunho, mas a pessoa não está incluída na escala. Retire esta linha do arquivo ou confira a inclusão em Equipe.",
        undefined,
        "DRAFT",
      );
    }
    const eligible = registered.planningEnabled === false ? applyRestEligibility(registered) : registered;
    // Optional clean start: drop the clocks already saved for the imported days so none is duplicated.
    const wantsClock = (date: string) => !row.rests.has(date) && !row.duties.has(date) && (row.clocks.has(date) || row.paidBreakDates?.has(date));
    const savedDay = (date: string) => saved.get(assignmentKey({ employeeId: eligible.id, date }));
    const reset = clockOptions.removeSavedClocks
      ? resetSavedClocks(
          eligible,
          row,
          savedDay,
          date => Boolean(protectedAssignment(savedDay(date)) || row.training?.days.has(date)),
          date => Boolean(wantsClock(date)),
        )
      : undefined;
    const original = reset?.person ?? eligible;
    const untimed = effectiveScheduleMode(original) === "UNTIMED";
    const reduced = reducedClockMinutes(original, shiftsById);
    const partial = row.dates.length < dates.length;
    const rosterDay = (date: string) => saved.get(assignmentKey({ employeeId: original.id, date }));
    const manualAt = (date: string) => original.manualShiftOverrides?.find(choice => date >= choice.effectiveFrom && date <= choice.effectiveUntil);
    const explicitWork = (date: string) => explicitWorkbookWork(row, date, untimed);
    // Neither the AF cell nor its companion folgas prove a weekly rest pattern.
    const absenceWeeks = new Set(
      dates
        .filter(date => active(original, date) && (rosterDay(date)?.kind === "ABSENCE" || (row.absenceMarks?.has(date) && !closed.has(date))))
        .map(date => weekStart(date, input)),
    );
    const fixed = inferWorkbookFixedRest(input, original.fixedOffDays, row.dates, partial, fullWeeks, date => {
      if (
        !visible.has(date) ||
        !active(original, date) ||
        holidays.has(date) ||
        closed.has(date) ||
        row.held.has(date) ||
        absenceWeeks.has(weekStart(date, input))
      )
        return;
      const old = rosterDay(date);
      if (old?.kind === "ABSENCE" || old?.kind === "HOLIDAY") return;
      const keepsAssignment = protectedAssignment(old);
      if (row.rests.has(date) && (!keepsAssignment || old?.kind === "OFF")) return partial || activeWeeks.has(date) ? "OFF" : "UNKNOWN";
      return !protectedAssignment(old) && explicitWork(date) ? "WORK" : "UNKNOWN";
    });
    const warn = (date: string, message: string) => markingWarnings.push({ line: row.line, source: "FILE", message: `${label(date)}: ${message}` });
    const resumedManualShifts = new Map<string, string>();
    const editableDates = row.dates.filter(date => {
      if (!visible.has(date)) return false;
      const old = rosterDay(date);
      const held = row.heldMarks?.get(date);
      if (held === "AF" && active(original, date) && old?.kind !== "ABSENCE") {
        warn(
          date,
          old?.kind === "HOLIDAY" || closed.has(date)
            ? "AF em feriado ou dia fechado não cria afastamento. A marcação do rascunho será mantida."
            : "O AF não corresponde a um afastamento lançado para esta data.",
        );
      } else if (held === "FE" && old?.kind !== "HOLIDAY" && !closedHolidays.has(date)) {
        warn(date, "FE não cria feriado. Confira o calendário da filial.");
      } else if (held === "FV" && active(original, date)) {
        warn(date, "FV não altera o vínculo. Confira as datas de vigência da pessoa.");
      }
      if (!active(original, date)) return false;
      if (held === "FE" && old?.kind === "HOLIDAY" && old.holidayRestApproved && closedHolidays.has(date) && !row.training?.days.has(date)) {
        // FE withdraws only the exception. The holiday, locks and inherited fields stay intact.
        const { holidayRestApproved: _approval, ...holiday } = old;
        assignmentChanges.set(assignmentKey(old), holiday);
        rowHolidayRestRemovals.push({ employeeId: old.employeeId, date });
        restChanges++;
      }
      if (row.held.has(date)) return false;
      const weekday = dayOfWeek(date);
      if (row.rests.has(date) && closedHolidays.has(date) && old?.kind !== "ABSENCE") {
        if (!old?.holidayRestApproved) {
          const fill = old?.kind === "HOLIDAY" ? "" : " Preencha primeiro o feriado na grade.";
          addIssue(
            rowError(
              row.line,
              `${label(date)}: há F em um feriado fechado.${fill} Na Grade de folgas, o administrador pode escolher “Aceitar folga neste feriado” para esta pessoa e data. Depois, confira a planilha novamente. Se não for folga, use FE.`,
              undefined,
              "DRAFT",
            ),
          );
        }
        return false;
      }
      if (row.rests.has(date) && (closed.has(date) || old?.kind === "HOLIDAY")) {
        if (old?.kind !== "ABSENCE" && old?.kind !== "HOLIDAY") {
          const kind = weekday === 6 ? "OFF" : undefined;
          if (kind && old?.kind !== kind) {
            if (protectedAssignment(old)) {
              if (kind === "OFF")
                addIssue(rowError(row.line, `${label(date)} está bloqueado. Confira o bloqueio no rascunho antes de importar a folga.`, undefined, "DRAFT"));
            } else {
              assignmentChanges.set(assignmentKey({ employeeId: original.id, date }), {
                employeeId: original.id,
                date,
                kind,
                locked: false,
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
      const fixedWeekendSaturday = usesFixedWeekendProfile(input) && weekday === 5;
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
      // A saved clock is not a lock on attendance. Reuse its exact shift when an editable rest becomes work.
      if (
        old?.kind === "OFF" &&
        manualShiftId &&
        requested &&
        wantsClock(date) &&
        row.works.has(date) &&
        local.get(markingKey(requested))?.some(shift => shift.id === manualShiftId)
      ) {
        resumedManualShifts.set(date, manualShiftId);
        return true;
      }
      // Real locks, absences, holidays and out-of-scope cells were handled above.
      // An earlier manual clock is not a lock on an explicit workbook change.
      return true;
    });
    const editable = new Set(editableDates);
    const plannedKind = (date: string) => {
      const prior = assignmentChanges.get(assignmentKey({ employeeId: original.id, date })) ?? rosterDay(date);
      if (!editable.has(date)) return prior?.kind;
      if (row.rests.has(date)) return "OFF";
      if (row.duties.has(date) && untimed) return "DUTY";
      return row.clocks.has(date) ? "WORK" : prior?.kind;
    };
    // Days whose removed saved clock the sheet does not restate are rewritten together with the marked ones.
    const restated = new Set(reset?.restated.filter(date => visible.has(date)));
    const activeDates = [...new Set([...editableDates, ...restated])].sort();
    const importedDays = new Set(row.dates);
    const neutralClockDay = (date: string) =>
      importedDays.has(date) &&
      visible.has(date) &&
      active(original, date) &&
      ((row.rests.has(date) && plannedKind(date) === "OFF") ||
        (rosterDay(date)?.kind === "HOLIDAY" && (row.heldMarks?.get(date) === "FE" || (row.rests.has(date) && rosterDay(date)?.holidayRestApproved))) ||
        (rosterDay(date)?.kind === "ABSENCE" && row.heldMarks?.get(date) === "AF"));
    const clockDates = activeDates.filter(wantsClock);
    const weeks = new Map<string, Set<string>>();
    for (const date of clockDates) {
      if (row.paidBreakDates?.has(date)) {
        addIssue(paidBreakError(row.line, date));
        continue;
      }
      const marks = row.clocks.get(date);
      if (!marks) continue;
      const key = markingKey(marks),
        dated = manualAt(date);
      // A saved exception does not introduce another ordinary weekly clock.
      if (dated && markingKey(dated.markings) === key) continue;
      const start = weekStart(date, input),
        kinds = weeks.get(start) ?? new Set<string>();
      kinds.add(key);
      weeks.set(start, kinds);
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
      const key = markingKey(marks),
        real = catalog.get(key);
      const paidIds = legacyPaidClocks.get(key);
      const existingShift = rosterDay(date)?.shiftId ?? "";
      const confirmedUnpaid = row.paidBreakDates && local.get(key)?.some(shift => shift.id === existingShift);
      if (row.paidBreak || (paidIds && (paidIds.has(existingShift) || (!confirmedUnpaid && person.shiftIds.some(id => paidIds.has(id)))))) {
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
      const same =
        aliases.find(shift => activeDates.some(day => saved.get(assignmentKey({ employeeId: person.id, date: day }))?.shiftId === shift.id)) ??
        aliases.find(shift => person.shiftIds.includes(shift.id)) ??
        aliases[0];
      const shiftId = same?.id ?? `xlsx-${createHash("sha256").update(key).digest("hex").slice(0, 20)}`;
      const changingWork = clockDates.some(
        day =>
          markingKey(row.clocks.get(day) ?? ["", "", "", ""]) === key &&
          (!same || saved.get(assignmentKey({ employeeId: person.id, date: day }))?.shiftId !== same.id),
      );
      if ((!real?.code || changingWork) && !fitsTurnoWorkBlockLimit(marks)) {
        issues.push(workBlockIssue(row.line, marks));
        continue;
      }
      if (!real?.code || changingWork) {
        // A clock without a code is registered in the global catalog on apply, and the catalog stays strict.
        const mealIssue = turnoClockMealIssue(marks, real?.code ? planningMealContext(input) : undefined);
        if (mealIssue) {
          addIssue(rowError(row.line, real?.code ? mealIssue : `${mealIssue} Horário novo entra no catálogo global, que não dispensa o intervalo.`, marks));
          continue;
        }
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
    if (schedules.size && effectiveScheduleMode(person) === "UNTIMED")
      throw rowError(row.line, "Esta pessoa está cadastrada sem horário fixo. Retire o horário da coluna “Horário proposto” e altere somente as folgas.");
    if (schedules.size && effectiveScheduleMode(person) === "MISSING") {
      if (partial) throw rowError(row.line, "Cadastre primeiro o horário desta pessoa, sem alterar os dias fora da planilha.");
      // The workbook is an explicit choice of a known clock, not inferred attendance.
      person = { ...person, scheduleMode: "TIMED" };
    }
    let reuse: { schedule: NonNullable<ReturnType<typeof schedules.get>>; from: string; until: string } | undefined;
    let lastRunEnd = "";
    const lastImported = row.dates.at(-1) ?? "";
    const planEnd = visibleDates(input).at(-1);
    const flush = (final = false) => {
      if (!reuse) return;
      const { schedule, from } = reuse;
      let { until } = reuse;
      if (
        final &&
        lastImported === planEnd &&
        lastImported > until &&
        (!person.activeUntil || person.activeUntil > lastImported) &&
        row.dates.every(day => day <= until || (!wantsClock(day) && rosterDay(day)?.kind !== "ABSENCE" && !manualAt(day)))
      ) {
        // The clock the person ends the imported period with keeps going into the next planning.
        until = lastImported;
      }
      // Only a clock that is still in force on the last day of the planning goes on into the next one.
      const reachesEnd = until === lastImported && until === planEnd && (!person.activeUntil || person.activeUntil > until);
      person = withManualShiftOverride(person, {
        catalogCode: schedule.code,
        shiftId: schedule.shiftId,
        markings: schedule.marks,
        effectiveFrom: from,
        effectiveUntil: until,
        ...(reachesEnd && schedule.code !== null ? { continues: true as const } : {}),
      });
      lastRunEnd = until;
      reuse = undefined;
    };
    const clockChangeStart = (date: string, schedule: { shiftId: string; marks: TurnoClockMarks }) => {
      const wanted = clockOptions.clockChangeFrom;
      if (!wanted || wanted >= date) return date;
      const start = row.dates.find(day => day >= wanted && active(person, day)) ?? date;
      if (start >= date) return date;
      const key = markingKey(schedule.marks);
      // The new clock starts on the chosen day, folga or holiday included, unless another clock was asked for before this date.
      const blocked = row.dates.some(
        day =>
          day >= start &&
          day < date &&
          (lastRunEnd >= day ||
            (wantsClock(day) && markingKey(row.clocks.get(day) ?? ["", "", "", ""]) !== key) ||
            (manualAt(day) && manualAt(day)?.shiftId !== schedule.shiftId)),
      );
      return blocked ? date : start;
    };
    for (const date of activeDates) {
      const id = assignmentKey({ employeeId: person.id, date });
      const old = saved.get(id),
        marks = wantsClock(date) ? row.clocks.get(date) : restated.has(date) ? nearestRowClock(date, clockDates, row.clocks) : undefined;
      const checkedSchedule = marks && schedules.get(markingKey(marks));
      const resumedShift = resumedManualShifts.get(date);
      const schedule = checkedSchedule && resumedShift ? { ...checkedSchedule, shiftId: resumedShift } : checkedSchedule;
      const datedShift = resumedShift ?? manualAt(date)?.shiftId;
      if (schedule && !row.rests.has(date) && !datedShift && reduced === undefined && variableWeeks.has(weekStart(date, input))) {
        flush();
        if (partial && !(person.manualShiftBaseIds ?? person.shiftIds).includes(schedule.shiftId)) {
          addIssue(rowError(row.line, `Em ${label(date)}, use um dos horários já autorizados para essa jornada mista.`, schedule.marks));
          continue;
        }
        const option = manualCatalogShift({
          catalogCode: schedule.code,
          shiftId: schedule.shiftId,
          markings: schedule.marks,
          effectiveFrom: date,
          effectiveUntil: date,
        });
        if (!shiftsById.has(option.id)) shiftChanges.set(option.id, option);
        const allowed = [...new Set([...person.shiftIds, schedule.shiftId])];
        person = {
          ...person,
          shiftIds: allowed,
          manualShiftBaseIds: person.manualShiftBaseIds ? [...new Set([...person.manualShiftBaseIds, schedule.shiftId])] : undefined,
        };
      } else if (
        schedule &&
        ((datedShift ?? original.fixedImportedShiftId) !== schedule.shiftId || (old?.kind === "WORK" && old.shiftId !== schedule.shiftId))
      ) {
        if (reuse?.schedule !== schedule || !clockRangeCanContinue(reuse.until, date, neutralClockDay, manualAt, schedule.shiftId)) flush();
        if (!reuse) reuse = { schedule, from: clockChangeStart(date, schedule), until: date };
        else reuse.until = date;
      } else if (!neutralClockDay(date)) flush();
      const off = row.rests.has(date);
      // Cells without an explicit rest or a proposed clock never create attendance.
      const duty = row.duties.has(date) && effectiveScheduleMode(person) === "UNTIMED";
      // Without any clock in the row, a removed saved choice goes back to the base reference.
      const baseShiftId = restated.has(date) && !schedule ? reset?.baseShiftId : undefined;
      if (!off && !schedule && !duty && !baseShiftId) continue;
      const kind = off ? "OFF" : duty ? "DUTY" : "WORK";
      if (kind === "DUTY" && person.scheduleMode !== "UNTIMED") person = { ...person, scheduleMode: "UNTIMED" };
      const shiftId = kind === "WORK" ? (schedule?.shiftId ?? baseShiftId ?? old?.shiftId) : undefined;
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
    flush(true);
    if (JSON.stringify(fixed) !== JSON.stringify(person.fixedOffDays)) {
      stats.fixed.push({ registration: person.registration, days: fixed.map(day => weekdays[day]) });
      person = withFixedRestSlots({ ...person, preferredOffDays: person.preferredOffDays.filter(day => !fixed.includes(day)) }, [
        { enabled: fixed[0] !== undefined, weekday: fixed[0] ?? null },
        { enabled: fixed[1] !== undefined, weekday: fixed[1] ?? null },
      ]);
    }
    employees.set(person.id, person);
    for (const [id, day] of assignmentChanges) saved.set(id, day);
    for (const [id, shift] of shiftChanges) additionalShifts.set(id, shift);
    for (const [key, { marks, code }] of schedules) {
      if (!code) missing.set(key, marks);
      usedClocks.set(key, marks);
    }
    stats.preserved += preserved;
    stats.restChanges += restChanges;
    stats.clockChanges += clockChanges;
    if (rowHolidayRestRemovals.length) {
      holidayRestRemovals.push(...rowHolidayRestRemovals);
      stats.holidayRestRemovals = (stats.holidayRestRemovals ?? 0) + rowHolidayRestRemovals.length;
    }
    stats.people++;
    acceptedRows.push(row);
  };
  for (const row of rows) {
    try {
      planRow(row);
    } catch (error) {
      collectRowError(error, issues, row.line);
    }
  }
  if (!collected && issues.length) throw workbookIssuesError({ issues });
  const onlyTraining = acceptedRows.length > 0 && acceptedRows.every(row => row.training?.only);
  if (onlyTraining)
    return {
      input: draft,
      stats,
      missing: [...missing.values()],
      usedClocks,
      acceptedRows,
      markingWarnings,
      manualClockChoices,
      holidayRestRemovals,
      onlyTraining,
    };
  const importedDates = rows[0]?.dates;
  const transition = isDecember2026Cutover(input);
  const includesLegacyDecember = !isPayrollPeriod(input) && importedDates?.some(isLegacyWorkbookDate);
  const onlyNewPeriod = transition && importedDates !== undefined && importedDates.length > 0 && !includesLegacyDecember;
  const retainsTrainingScope = importedDates && (input.trainingTransfers ?? []).some(link => link.days.some(day => !importedDates.includes(day.date)));
  const clearsLegacyPrefix =
    !retainsTrainingScope && !issues.length && onlyNewPeriod && importedDates.length === 19 && rows.every(row => row.omitsLegacyPrefix === true);
  if (clearsLegacyPrefix) {
    const importedPeople = new Set(
      acceptedRows.flatMap(row => {
        const person = bindingOf(row);
        return person && !row.training?.only ? [person.id] : [];
      }),
    );
    stats.legacyPrefix = clearImportedLegacyPrefix(saved, importedPeople, protectedAssignment);
  }
  const next = materializeManualShiftOverrides({
    ...input,
    // A full-month import is still an imported grid. Keep the same precedence
    // over personal defaults as a partial import, including when it is published.
    scheduleWorkbookDates: retainsTrainingScope ? input.scheduleWorkbookDates : importedDates && [...importedDates],
    scheduleWorkbookLegacyPrefixOmitted: retainsTrainingScope
      ? input.scheduleWorkbookLegacyPrefixOmitted
      : clearsLegacyPrefix || (onlyNewPeriod && input.scheduleWorkbookLegacyPrefixOmitted)
        ? true
        : undefined,
    shifts: [...input.shifts, ...additionalShifts.values()],
    employees: input.employees.map(person => employees.get(person.id) ?? person),
    assignments: [...saved.values()],
    needsRegeneration: false,
    coverageBasis: undefined,
  });
  const imported = new Set(
    acceptedRows.flatMap(row => {
      const person = bindingOf(row);
      return person ? row.dates.map(date => `${person.id}\0${date}`) : [];
    }),
  );
  const output = restoreSaturdayClocks(draft, next, day => !imported.has(assignmentKey(day)));
  return {
    input: { ...output, generationBasis: generationScenarioBasis(output) },
    stats,
    missing: [...missing.values()],
    usedClocks,
    acceptedRows,
    markingWarnings,
    manualClockChoices,
    holidayRestRemovals,
    onlyTraining,
  };
}

export function workbookClockKeys(rows: WorkbookRow[]) {
  const unique = new Map<string, TurnoClockMarks>();
  for (const row of rows) for (const marks of row.clocks.values()) unique.set(markingKey(marks), marks);
  return unique;
}

export { bindWorkbookCatalog } from "./schedule-workbook-planning-rules";
