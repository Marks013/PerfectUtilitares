import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { strToU8, zipSync } from "fflate";
import { holidayLabel } from "./calendar";
import { effectiveScheduleMode } from "./fpre136-schedule";
import type { HolidayWorkCategory } from "./holiday-work-hours";
import { decemberTransitionRestNotice, HOURS_WITHOUT_DAILY_SCHEDULE_LABEL } from "./export-labels";
import { orderPdfRosterGroups, pdfRosterGroupTitle, type PdfRosterGroup, safePdfText, samePdfRosterGroup, wrapText } from "./export-pdf-layout";
import { operationalEscalaInput } from "./eligibility";
import type { EscalaEmployee, EscalaInput, EscalaTrainingTransfer, EscalaWorkspace } from "./types";
import { compareSectors, sortHoursEmployees, sortRestEntries, sortScheduleEntries, type EscalaDisplayOrder } from "./order";
import { analyzeCoverage, type CoverageAnalysis, type CoverageSectorAnalysis } from "./coverage-analysis";
import { buildCoverageReport } from "./coverage-report";
import type { CoverageReport } from "./coverage-report-contracts";
import { coverageObservation, coverageReportRows } from "./operational-report";
import { buildEscalaPresentation, CARRIED_HOLIDAY_REST_LEGEND, escalaDateLabel, escalaDuration, type EscalaExportMode } from "./presentation";
import { mixedWeeklyApplication } from "./mixed-week-report";
import { storeClosingLabel } from "./store-hours";
import { addDays, operationalDates, weekStart } from "./dates";
import { usesMixed42Week } from "./labor-rules";
import { isHoursReferenceOnly } from "./hours-reference";
import { ROSTER_COLOR_LEGEND, ROSTER_STATE_COLORS, rosterStateIndex, rosterPdfColor } from "./roster-colors";
import { planningWeekLabel } from "./planning-calendar";
import { SCHEDULE_WORKBOOK_CLOCK_METADATA, SCHEDULE_WORKBOOK_FORMAT, WORKBOOK_PAID_BREAK_MARKER } from "./schedule-workbook-contracts";

function reportPeriod(value: string): string {
  return value.replace(/(\d{4})-(\d{2})-(\d{2})/g, "$3/$2/$1");
}

function xml(value: unknown) {
  const text = [...String(value ?? "")].filter((character) => {
    const point = character.codePointAt(0) ?? 0;
    return [9, 10, 13].includes(point) || (point >= 32 && point <= 0xd7ff) || (point >= 0xe000 && point <= 0xfffd) || point >= 0x10000;
  }).join("");
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function column(index: number) {
  let name = "";
  for (let number = index + 1; number > 0; number = Math.floor((number - 1) / 26)) name = String.fromCharCode(65 + (number - 1) % 26) + name;
  return name;
}

const XLSX_STYLES = '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="7"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF243B53"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF5F7FA"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE4E9F7"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF9E7E7"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE9EEF4"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border/><border><left style="thin"><color rgb="FFD1D9E3"/></left><right style="thin"><color rgb="FFD1D9E3"/></right><top style="thin"><color rgb="FFD1D9E3"/></top><bottom style="thin"><color rgb="FFD1D9E3"/></bottom></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="8"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="5" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="6" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

/** Quiet metadata and sector bands leave the strongest contrast for the actual column headings. */
const XLSX_REPORT_STYLES = XLSX_STYLES.replace('<fonts count="2">', '<fonts count="3">')
  .replace('</fonts>', '<font><b/><sz val="10"/><color rgb="FF243B53"/><name val="Calibri"/><family val="2"/></font></fonts>')
  .replace('<cellXfs count="8">', '<cellXfs count="11">')
  .replace('<xf numFmtId="0" fontId="0" fillId="4"', '<xf numFmtId="0" fontId="2" fillId="4"')
  .replace('</cellXfs>', '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>'
    + '<xf numFmtId="0" fontId="2" fillId="6" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>'
    + '<xf numFmtId="0" fontId="2" fillId="6" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs>');

/** Conservative Calibri-width estimate: wide glyphs must not hide wrapped rows. */
type SpreadsheetCell = string | number | { value: number; format: "duration" | "decimal" | "date" };
const dateCell = (date: string): SpreadsheetCell => ({ value: Date.parse(date + "T00:00:00Z") / 86400000 + 25569, format: "date" });
const durationCell = (text: string): SpreadsheetCell => {
  const clock = /^(\d+):([0-5]\d)$/.exec(text);
  return clock ? { value: (Number(clock[1]) * 60 + Number(clock[2])) / 1440, format: "duration" } : text;
};
const decimalCell = (value: number): SpreadsheetCell => ({ value, format: "decimal" });
const spreadsheetValue = (cell: SpreadsheetCell) => typeof cell === "object" ? cell.value : cell;
const spreadsheetText = (cell: SpreadsheetCell): string => typeof cell !== "object" ? String(cell)
  : cell.format === "duration" ? escalaDuration(Math.round(cell.value * 1440))
    : cell.format === "date" ? reportPeriod(new Date((cell.value - 25569) * 86400000).toISOString().slice(0, 10))
    : cell.value.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Number formats change presentation only; the generator keeps the original numeric precision.
const XLSX_TYPED_STYLES = XLSX_REPORT_STYLES
  .replace('<fonts count="3">', '<numFmts count="3"><numFmt numFmtId="164" formatCode="[h]:mm"/><numFmt numFmtId="165" formatCode="#,##0.00"/><numFmt numFmtId="166" formatCode="dd/mm/yyyy"/></numFmts><fonts count="3">')
  .replace('<cellXfs count="11">', '<cellXfs count="20">')
  .replace('</cellXfs>', [164, 165, 1].flatMap(numFmtId => [0, 3].map(fillId =>
    `<xf numFmtId="${numFmtId}" fontId="0" fillId="${fillId}" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>`)).join("")
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>'
    + [0, 3].map(fillId => `<xf numFmtId="166" fontId="0" fillId="${fillId}" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>`).join("") + '</cellXfs>');

function spreadsheetLines(text: string, width: number): number {
  return text.split("\n").reduce((count, line) => count + Math.max(1, Math.ceil([...line].reduce((units, character) =>
    units + (/\s/u.test(character) ? 0.75 : /[MWmw@%]/u.test(character) ? 2 : /[A-ZÀ-Þ]/u.test(character) ? 1.5 : /[^\u0020-\u00ff]/u.test(character) ? 2 : 1.2), 0) / Math.max(1, width - 1))), 0);
}

// Append state styles: existing numeric formats and metadata style indices remain stable.
const XLSX_ROSTER_STYLES = XLSX_TYPED_STYLES.replace('<fills count="7">', '<fills count="14">')
  .replace('</fills>', ROSTER_STATE_COLORS.map(color => `<fill><patternFill patternType="solid"><fgColor rgb="FF${color.slice(1)}"/><bgColor indexed="64"/></patternFill></fill>`).join("") + '</fills>')
  .replace('<cellXfs count="20">', '<cellXfs count="27">')
  .replace('</cellXfs>', ROSTER_STATE_COLORS.map((_, index) => `<xf numFmtId="0" fontId="0" fillId="${7 + index}" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>`).join("") + '</cellXfs>');

const XLSX_HEADER_ROW = 4;

type Worksheet = {
  name: string; rows: SpreadsheetCell[][]; widths: number[]; grid: boolean; identityColumns: number;
  filterRows?: number;
  hiddenLastColumn?: boolean;
};

function sheet({ rows, widths, grid, identityColumns, filterRows = rows.length, hiddenLastColumn }: Worksheet) {
  const header = XLSX_HEADER_ROW, last = `${column(widths.length - 1)}${rows.length}`;
  const visibleWidths = hiddenLastColumn ? widths.slice(0, -1) : widths;
  const lastVisible = column(visibleWidths.length - 1);
  const columns = widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"${index >= visibleWidths.length ? ' hidden="1"' : ""}/>`).join("");
  const merges = [1, 2, 3].map(row => `A${row}:${lastVisible}${row}`);
  if (filterRows < rows.length) merges.push(`A${filterRows + 1}:E${filterRows + 1}`);
  const firstDataCell = `A${header + 1}`;
  const view = grid
    ? `<pane ySplit="${header}" topLeftCell="${firstDataCell}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="${firstDataCell}" sqref="${firstDataCell}"/>`
    : '<selection activeCell="A1" sqref="A1"/>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:${last}"/><sheetViews><sheetView workbookViewId="0" showGridLines="0" zoomScale="${grid ? 85 : 90}" zoomScaleNormal="100">${view}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="22"/><cols>${columns}</cols><sheetData>${rows.map((row, index) => {
    const appendixTitle = index === filterRows;
    const appendixHeader = filterRows < rows.length && index === filterRows + 1;
    const gridRow = grid && index < filterRows;
    const dayCell = (cell: number) => gridRow && cell >= identityColumns;
    const title = index < 3 || appendixTitle;
    const titleWidths = appendixTitle ? visibleWidths.slice(0, 5) : visibleWidths;
    const available = title ? titleWidths.reduce((sum, width) => sum + width, 0) - 2 : 0;
    const lines = Math.max(1, ...row.slice(0, visibleWidths.length).map((value, cell) => index === header - 1 && grid && cell >= identityColumns
      ? spreadsheetText(value).split("\n").length : spreadsheetLines(spreadsheetText(value), title ? available : widths[cell])));
    const height = index < 2 ? Math.max(20, lines * 13 + 4) : index === 2 ? Math.max(22, lines * 13 + 4) : index === header - 1 ? Math.max(42, lines * 14 + 10) : Math.min(409, Math.max(22, lines * 13 + 6));
    return `<row r="${index + 1}" ht="${height}" customHeight="1">${row.map((value, cell) => {
      const raw = spreadsheetValue(value);
      const style = title ? index === 0 || appendixTitle ? 8 : 17 : index === header - 1 || appendixHeader ? dayCell(cell) ? 10 : 1
        : typeof value === "object" ? (value.format === "duration" ? 11 : value.format === "decimal" ? 13 : 18) + (index % 2 ? 0 : 1)
          : typeof raw === "number" ? 15 + (index % 2 ? 0 : 1)
            : dayCell(cell) ? 20 + rosterStateIndex(String(value)) : index % 2 ? 2 : 3;
      const text = `<t xml:space="preserve">${xml(raw)}</t>`;
      return typeof raw === "number" ? `<c r="${column(cell)}${index + 1}" s="${style}"><v>${raw}</v></c>` : `<c r="${column(cell)}${index + 1}" s="${style}" t="inlineStr"><is>${text}</is></c>`;
    }).join("")}</row>`;
  }).join("")}</sheetData><autoFilter ref="A${header}:${lastVisible}${filterRows}"/><mergeCells count="${merges.length}">${merges.map(range => `<mergeCell ref="${range}"/>`).join("")}</mergeCells><printOptions horizontalCentered="1"/><pageMargins left="0.25" right="0.25" top="0.4" bottom="0.4" header="0.15" footer="0.15"/><pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/><headerFooter><oddFooter>&amp;LPerfectUtilitares&amp;RPágina &amp;P de &amp;N</oddFooter></headerFooter></worksheet>`;
}

type ReportPerson = ReturnType<typeof buildEscalaPresentation>["people"][number];

function reportLegend(model: ReturnType<typeof buildEscalaPresentation>, grid = true, additionalCodes: readonly string[] = []): string {
  if (!model.dates.length) return model.legend;
  const codes = new Set((grid ? model.restPeople : model.people).flatMap(person => person.cells.map(cell => grid ? cell.restCode : cell.code)));
  for (const code of additionalCodes) codes.add(code);
  const hasCarriedHolidayRest = grid && model.restPeople.some(person => person.cells.some(cell => cell.code === "FE*" || cell.code === "F*"));
  const entries = [["T", "Trabalho"], ["T8h", "Trabalho de 8h"], ["T9h", "Trabalho de 9h"], ["F", "Folga"], ["FE", "Feriado, fechado"], ["ENC", "Sem horário fixo"], ["NP", "Não processado"], ["AF", "Afastado"], ["FV", "Fora do vínculo"]];
  return [...entries.filter(([code]) => codes.has(code) || (grid && codes.has(`${code}*`))).map(([code, meaning]) => `${code} = ${meaning}`),
    hasCarriedHolidayRest ? CARRIED_HOLIDAY_REST_LEGEND : "",
    model.excluded.length ? "X = Não incluído" : "", ROSTER_COLOR_LEGEND].filter(Boolean).join(". ");
}

/** Keep distinct working times, breaks and paid durations even when grid labels are identical. */
function proposedRows(person: ReportPerson, format: "pdf" | "xlsx", draftForReview = false) {
  const appliedClocks = format === "pdf" ? new Map(person.cells.map(cell => [cell.shiftId, cell.schedule])) : undefined;
  const variants = new Map<string, { code: string; schedule: string; interval: string; daily: string; entry: number; dates: string[]; shiftId?: string; importedReference?: true }>();
  for (const variant of person.proposedVariants) {
    if (draftForReview && !variant.importedReference && !appliedClocks?.has(variant.shiftId)) continue;
    const schedule = appliedClocks?.get(variant.shiftId) ?? variant.schedule;
    const key = JSON.stringify([schedule, variant.interval, variant.daily]);
    const existing = variants.get(key);
    if (existing) { existing.code += " / " + variant.code; existing.dates.push(...variant.dates); }
    else variants.set(key, { ...variant, schedule, dates: [...variant.dates], entry: Number(schedule.slice(0, 2)) * 60 + Number(schedule.slice(3, 5)) });
  }
  if (variants.size) return [...variants.values()].sort((a, b) => a.entry - b.entry || a.schedule.localeCompare(b.schedule));
  const code = !person.cells.length ? effectiveScheduleMode(person.employee) === "UNTIMED" ? "ENC" : "NP"
    : person.cells.some(cell => cell.code === "ENC") ? "ENC" : person.cells.some(cell => cell.code === "NP") ? "NP"
    : person.cells.every(cell => cell.code === "AF") ? "AF" : person.cells.every(cell => cell.code === "FV") ? "FV" : "—";
  const schedule = !draftForReview ? person.proposedSchedule : code === "NP" ? "Horário não processado"
    : code === "ENC" ? "Sem horário fixo" : "Sem trabalho com horário neste período";
  return [{ code, schedule, interval: "Não se aplica", daily: "Não apurada", entry: Infinity, dates: [] as string[], shiftId: undefined, importedReference: undefined }];
}

function appliedDates(dates: string[]): string {
  const ranges: { first: string; last: string }[] = [];
  for (const date of [...new Set(dates)].sort()) {
    const last = ranges.at(-1);
    if (last && date === addDays(last.last, 1)) last.last = date;
    else ranges.push({ first: date, last: date });
  }
  return ranges.length ? "Datas: " + ranges.map(({ first, last }) =>
    reportPeriod(first === last ? first : `${first} a ${last}`)).join("; ") : "";
}

/** Flatten before ordering: a person's later variant must not precede someone else's earlier shift. */
function hourEntries(model: ReturnType<typeof buildEscalaPresentation>, input: EscalaInput, format: "pdf" | "xlsx", rank?: ReadonlyMap<string, number>, draftForReview = false) {
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const rows = model.hoursPeople.flatMap(person => {
    const variants = proposedRows(person, format, draftForReview);
    const hasAppliedVariants = variants.filter(row => row.dates.length).length > 1;
    return variants.map(row => {
      const application = isHoursReferenceOnly(input) ? "" : mixedWeeklyApplication(input, person.employee, row.dates);
      const segments = shifts.get(row.shiftId ?? "")?.segments ?? [];
      const meal = segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? segment.end - segment.start : 0), 0);
      return { employee: person.employee, ...row, application,
        baseReferenceOnly: !row.dates.length && (row.importedReference || person.baseReferenceOnly),
        dateLabel: hasAppliedVariants && !application ? appliedDates(row.dates) : "",
        interval: application && row.daily === "09:00" && meal ? `${row.interval} (${escalaDuration(meal)})` : row.interval };
    });
  });
  return rank ? rows.sort((left, right) => compareDisplayRank(rank, left, right)) : sortScheduleEntries(rows);
}

function compareDisplayRank(rank: ReadonlyMap<string, number>, left: { employee: { id: string } }, right: { employee: { id: string } }) {
  return (rank.get(left.employee.id) ?? rank.size) - (rank.get(right.employee.id) ?? rank.size);
}

function displayRank(input: EscalaInput, order?: EscalaDisplayOrder) {
  return order ? new Map(sortHoursEmployees(input, order).map((employee, index) => [employee.id, index])) : undefined;
}

export type HolidayWorkReportRow = { date: string; workedMinutes: number | null; category: HolidayWorkCategory; employee: Pick<EscalaEmployee, "sector" | "registration" | "name"> };
export const HOLIDAY_WORK_CATEGORY_LABELS: Record<HolidayWorkCategory, string> = { ENC: "ENC", EMPLOYEE: "Colaborador" };
export const holidayWorkDurationLabel = (minutes: number | null) => minutes === null ? "Trabalho registrado" : escalaDuration(minutes);

export type EscalaExportView = {
  model: ReturnType<typeof buildEscalaPresentation>;
  hourly: ReturnType<typeof hourEntries>;
  sources: string;
  referencesOnly: boolean;
  holidays: ReadonlySet<string>;
  holidayWorkRows: readonly HolidayWorkReportRow[];
};

export function escalaExportSource(raw: EscalaWorkspace, dates: readonly string[], format: "pdf" | "xlsx") {
  const input = operationalEscalaInput(raw.input);
  const model = buildEscalaPresentation({ ...raw, input }, dates);
  return { model, hourly: hourEntries(model, input, format), mixedNotice: mixed42ExportNotice(input) };
}

function exportDay(date: string, input: EscalaInput, view?: EscalaExportView) {
  const day = view ? date.slice(8) + "/" + date.slice(5, 7) : date.slice(8);
  const holiday = view?.holidays.has(date) ?? Boolean(holidayLabel(input, date));
  return day + (holiday ? "*" : "");
}

function mixed42ExportNotice(input: EscalaInput): string {
  if (input.defaultWeeklyHours !== 42 || !input.mixed42Sectors?.length) {
    return "";
  }
  const weeks = [...new Set(operationalDates(input).map(date => weekStart(date, input)))];
  if (!input.employees.some(person => weeks.some(week => usesMixed42Week(input, person, week)))) return "";
  return "SIMULAÇÃO / NEGOCIAÇÃO: 3 × 8h + 2 × 9h nos setores selecionados; intervalo de 3h nos dias de 9h. Não é autorização operacional.";
}

function scheduleForExport(workspace: EscalaWorkspace, omittedHourShifts?: ReadonlySet<string>) {
  const model = buildEscalaPresentation(workspace);
  if (!omittedHourShifts?.size) return model;
  const hoursPeople = model.hoursPeople.flatMap(person => {
    const proposedVariants = person.proposedVariants.filter(variant => !omittedHourShifts.has(variant.shiftId));
    if (proposedVariants.length === person.proposedVariants.length) return [person];
    return proposedVariants.length ? [{ ...person, proposedVariants }] : [];
  });
  return { ...model, hoursPeople };
}

type WorkbookIdentity = Pick<EscalaEmployee, "id" | "sector" | "registration" | "name" | "role">;
type TrainingDay = EscalaTrainingTransfer["days"][number];
const trainingDayCode: Record<TrainingDay["kind"], string> = { WORK: "T", DUTY: "ENC", OFF: "F", HOLIDAY: "FE" };

function workbookTraining(input: EscalaInput, dates: readonly string[]) {
  const visible = new Set(dates);
  const incoming = new Map<string, { employee: WorkbookIdentity; days: Map<string, TrainingDay> }>();
  const outgoing = new Map<string, Set<string>>();
  const employees = new Map(input.employees.map(employee => [employee.registration, employee]));
  for (const link of input.trainingTransfers ?? []) {
    const days = link.days.filter(day => day.date >= link.startDate && day.date <= link.endDate && visible.has(day.date));
    if (!days.length) continue;
    if (link.direction === "OUTBOUND") {
      const current = outgoing.get(link.registration) ?? new Set();
      for (const day of days) current.add(day.date);
      outgoing.set(link.registration, current);
      continue;
    }
    const current = incoming.get(link.registration) ?? {
      employee: employees.get(link.registration) ?? { id: link.employeeId, sector: "Treinamento",
        registration: link.registration, name: link.employeeName, role: "—" },
      days: new Map<string, TrainingDay>(),
    };
    for (const day of days) current.days.set(day.date, day);
    incoming.set(link.registration, current);
  }
  return { incoming, outgoing };
}

const trainingClockLabel = (day: TrainingDay) => day.kind === "WORK" ? day.clockLabel?.replaceAll("–", "-") : undefined;

function workbookTrainingClocks(days: Iterable<TrainingDay>): string {
  const clocks = [...days].sort((left, right) => left.date.localeCompare(right.date)).map(trainingClockLabel).filter(Boolean);
  return [...new Set(clocks)].join("\n");
}

export function exportEscalaXlsx(raw: EscalaWorkspace, mode: EscalaExportMode = "both", omittedHourShifts?: ReadonlySet<string>, order?: EscalaDisplayOrder, view?: EscalaExportView): Uint8Array {
  const workspace = { ...raw, input: operationalEscalaInput(raw.input) };
  const referencesOnly = view?.referencesOnly ?? isHoursReferenceOnly(workspace.input);
  if (referencesOnly) mode = "hours";
  const model = view?.model ?? scheduleForExport(workspace, omittedHourShifts);
  const rank = displayRank(workspace.input, order);
  const training = view ? undefined : workbookTraining(workspace.input, model.dates.length ? model.dates : operationalDates(workspace.input));
  const incoming = training?.incoming;
  const outgoing = training?.outgoing;
  const roster = model.restPeople.filter(({ employee, cells }) => {
    const away = outgoing?.get(employee.registration);
    return !away?.size || incoming?.has(employee.registration) || cells.some(cell => cell.restCode !== "FV" && !away.has(cell.date));
  });
  const rosterRegistrations = new Set(roster.map(person => person.employee.registration));
  const hiddenLocals = new Set(model.restPeople.filter(({ employee }) => !rosterRegistrations.has(employee.registration)).map(({ employee }) => employee.id));
  const includeHoursSheet = mode === "hours" || Boolean(view && mode === "both");
  const hourly = includeHoursSheet ? view?.hourly ?? hourEntries(model, workspace.input, "xlsx", rank)
    .filter(row => !hiddenLocals.has(row.employee.id) && (referencesOnly || !row.baseReferenceOnly)) : [];
  const weekly = hourly.some(row => row.application);
  const simulation = workspace.input.simulation && workspace.input.policy.allowShortMealSimulation
    ? " | Simulação: pausa de 15 min dispensada entre mais de 4h e até 6h" : "";
  const mixedNotice = referencesOnly ? "" : mixed42ExportNotice(workspace.input);
  const transitionNotice = referencesOnly ? "" : decemberTransitionRestNotice(workspace.input);
  const trainingNotice = incoming?.size || outgoing?.size
    ? "Treinamento não conta para a cobertura. Edite em Gerenciar realocação e baixe outra planilha depois de alterar." : "";
  const trainingCodes = incoming?.size || outgoing?.size
    ? ["FV", ...[...incoming?.values() ?? []].flatMap(({ days }) => [...days.values()].map(day => trainingDayCode[day.kind]))] : [];
  const legend = [reportLegend(model, true, trainingCodes), trainingNotice].filter(Boolean).join(" | ");
  const metadata = (title: string, description = ""): SpreadsheetCell[][] => [[model.branch],
    [title + ". " + reportPeriod(model.period) + ". " + (view?.sources ?? ("Jornada escolhida: " + workspace.input.defaultWeeklyHours + "h. Revisão " + workspace.revision + ". " + model.state + simulation))],
    [[...(view ? [] : [`Fechamento da loja: ${storeClosingLabel(workspace.input)}`, `Semana: ${planningWeekLabel(workspace.input)}`]),
      model.calendarLabel, model.holidayNotes.length ? "* Feriados: " + model.holidayNotes.join("; ") : "",
      ...(view ? [] : [mixedNotice, transitionNotice]), description].filter(Boolean).join(" | ")]];
  const main = [...metadata("Escala de folgas", view ? `${legend} | Relatório para consulta; não importar como escala mensal.` : `${legend} | ${SCHEDULE_WORKBOOK_FORMAT}`),
    ["Setor", "Matrícula", "Colaborador", "Cargo", "Horário proposto", ...model.dates.map(date => exportDay(date, workspace.input, view) + "\n" + escalaDateLabel(date).split(" ")[1])]];
  const hours = [...metadata(referencesOnly ? HOURS_WITHOUT_DAILY_SCHEDULE_LABEL : "Escala de horários", referencesOnly ? legend
    : ["Horários propostos por colaborador.", trainingNotice].filter(Boolean).join(" ")),
    ["Setor", "Matrícula", "Colaborador", "Cargo", "Código", "Horário", "Intervalo", "Jornada diária", ...(weekly ? ["Aplicação nas semanas"] : [])]];
  const clocks = new Map(workspace.input.shifts.map(shift => [shift.id, shift.segments.filter(segment => segment.kind === "WORK")
    .map(segment => `${escalaDuration(segment.start)}-${escalaDuration(segment.end)}`).join(" / ")]));
  const restRows = [...roster.map(person => ({ employee: person.employee, person })),
    ...[...incoming?.values() ?? []].filter(({ employee }) => !rosterRegistrations.has(employee.registration))
      .map(({ employee }) => ({ employee, person: undefined }))];
  const restPeople = rank ? restRows.sort((left, right) => compareSectors(left.employee.sector, right.employee.sector)
    || compareDisplayRank(rank, left, right)) : sortRestEntries(restRows);
  let hasClockMetadata = false;
  for (const { employee, person } of restPeople) {
    const { cells = [], proposedVariants = [], hasUndatedWorkbookVariants, workbookProposedSchedule: reference = "" } = person ?? {};
    const options = view || hasUndatedWorkbookVariants ? [] : proposedVariants.filter(variant => !variant.importedReference)
      .map(({ shiftId }) => clocks.get(shiftId)).filter(Boolean);
    const display = [...new Set(options)].join("\n") || reference;
    const arrival = incoming?.get(employee.registration);
    const away = outgoing?.get(employee.registration);
    const trainingDates = model.dates.filter(date => arrival?.days.has(date) || away?.has(date));
    const trainingClock = arrival ? workbookTrainingClocks(arrival.days.values()) : "";
    const schedule = person ? [display, trainingClock ? "Treinamento: " + trainingClock : ""].filter(Boolean).join("\n")
      : trainingClock || (arrival && [...arrival.days.values()].some(day => day.kind === "DUTY")
        ? "ENC — Sem horário fixo" : "Sem trabalho com horário neste período");
    const codes = model.dates.map((date, index) => {
      const day = arrival?.days.get(date);
      return day ? trainingDayCode[day.kind] : away?.has(date) ? "FV" : cells[index]?.restCode ?? "FV";
    });
    const row = [employee.sector, employee.registration, employee.name, employee.role, schedule, ...codes];
    // A ordenação das colunas visíveis pode mover a linha sem mover os metadados.
    if (!view && (trainingDates.length || options.length > 1 || options.length === 1 && person?.employee.manualShiftOverrides?.length
      || reference.includes(WORKBOOK_PAID_BREAK_MARKER))) {
      hasClockMetadata = true;
      row.push(SCHEDULE_WORKBOOK_CLOCK_METADATA + JSON.stringify({ registration: employee.registration, display, reference,
        ...(trainingDates.length ? { trainingDates } : {}) }));
    }
    main.push(row);
  }
  const filterRows = main.length;
  const trainingHours = new Map(mode === "hours" ? incoming : undefined);
  const hoursRows: { employee: WorkbookIdentity; schedule: string; cells: SpreadsheetCell[] }[] = [];
  for (const row of hourly) {
    const { employee, schedule } = row;
    const identity = [employee.sector, employee.registration, employee.name, employee.role];
    const trainingDays = trainingHours.get(employee.registration)?.days;
    const trainingClock = trainingDays ? workbookTrainingClocks(trainingDays.values()) : "";
    trainingHours.delete(employee.registration);
    hoursRows.push({ employee, schedule, cells: [...identity, row.code, trainingClock ? schedule + "\nTreinamento: " + trainingClock : schedule,
      row.interval, durationCell(row.daily), ...(weekly ? [row.application] : [])] });
  }
  for (const { employee, days } of trainingHours.values()) {
    const schedule = workbookTrainingClocks(days.values()) || "Sem trabalho com horário neste período";
    const durations = new Set([...days.values()].flatMap(day => day.paidMinutes === undefined ? [] : [day.paidMinutes]));
    const [minutes] = durations;
    hoursRows.push({ employee, schedule, cells: [employee.sector, employee.registration, employee.name, employee.role, "—",
      schedule, "Não informado", durations.size === 0 ? "Não apurada" : durations.size === 1 ? durationCell(escalaDuration(minutes)) : "Variável",
      ...(weekly ? [""] : [])] });
  }
  const orderedHours = trainingHours.size ? rank
    ? hoursRows.sort((left, right) => compareSectors(left.employee.sector, right.employee.sector) || compareDisplayRank(rank, left, right))
    : sortScheduleEntries(hoursRows) : hoursRows;
  hours.push(...orderedHours.map(({ cells }) => cells));
  const exclusionRows = model.excluded.filter(({ employee }) => !incoming?.has(employee.registration));
  const excluded = [...metadata("Colaboradores não incluídos", "Relação separada: não entram na grade nem na cobertura."),
    ["Situação", "Setor", "Matrícula", "Colaborador", "Cargo", "Motivo da não inclusão"]];
  for (const { employee, code, reason } of exclusionRows) {
    excluded.push([code, employee.sector, employee.registration, employee.name, employee.role, reason]);
  }
  const sheets: Worksheet[] = [
    ...(mode !== "hours" ? [{ name: "Escala", identityColumns: 5, rows: main, widths: [16, 10, 30, 22, 24, ...model.dates.map(() => view ? 7.2 : 5.1), ...(hasClockMetadata ? [1] : [])],
      grid: true, filterRows, hiddenLastColumn: hasClockMetadata }] : []),
    ...(includeHoursSheet ? [{ name: "Horarios", identityColumns: 4, rows: hours, widths: [16, 10, 30, 22, 10, 30, 22, 13, ...(weekly ? [32] : [])], grid: false }] : []),
    ...(exclusionRows.length ? [{ name: "Excluidos", identityColumns: 4, rows: excluded, widths: [9, 16, 11, 34, 25, 40], grid: false }] : []),
  ];
  if (view?.holidayWorkRows.length) sheets.push({ name: "Trabalho em feriados", identityColumns: 3, grid: false, widths: [22, 12, 34, 16, 16, 20],
    rows: [...metadata("Trabalho em feriado fechado", "Lançamentos separados da grade e da cobertura. Não é apuração da folha."),
      ["Setor", "Matrícula", "Nome", "Categoria", "Data", "Horas trabalhadas"],
      ...view.holidayWorkRows.map(({ employee, category, date, workedMinutes }) =>
        [employee.sector, employee.registration, employee.name, HOLIDAY_WORK_CATEGORY_LABELS[category], reportPeriod(date),
          durationCell(holidayWorkDurationLabel(workedMinutes))])] });
  // Spreadsheet filters and sorting need contiguous records.
  // Each record already retains its sector; PDF keeps the visual sector bands.
  const definedNames = sheets.map((entry, index) => {
    const name = `'${entry.name}'`;
    const lastVisible = column(entry.widths.length - (entry.hiddenLastColumn ? 2 : 1));
    const last = `$${lastVisible}$${entry.rows.length}`;
    const filter = `$${lastVisible}$${entry.filterRows ?? entry.rows.length}`;
    // Older Calc versions read the filter range from this per-sheet built-in name.
    return `<definedName name="_xlnm.Print_Area" localSheetId="${index}">${name}!$A$1:${last}</definedName>`
      + `<definedName name="_xlnm._FilterDatabase" localSheetId="${index}" hidden="1">${name}!$A$${XLSX_HEADER_ROW}:${filter}</definedName>`;
  }).join("");
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${sheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`),
    "_rels/.rels": strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>${sheets.map((entry, index) => `<sheet name="${entry.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets><definedNames>${definedNames}</definedNames></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    "xl/styles.xml": strToU8(XLSX_ROSTER_STYLES),
  };
  for (const [index, entry] of sheets.entries()) files[`xl/worksheets/sheet${index + 1}.xml`] = strToU8(sheet(entry));
  return zipSync(files, { level: 6 });
}

const decimal = (value: number) => value.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
const nominalRange = (minimum: number | null, maximum: number | null): SpreadsheetCell => minimum === null || maximum === null ? "—"
  : minimum === maximum ? decimalCell(minimum) : `${decimal(minimum)}–${decimal(maximum)}`;

function nominalOrigin(nominal: CoverageSectorAnalysis["nominal"]): string {
  const labels: Record<string, string> = { FPRE136_INFERRED: "Cadastro importado", CONFIGURED_INDIVIDUAL: "Individual", HYPOTHETICAL: "Hipótese", REGISTERED: "Cadastro", INFERRED: "Inferida" };
  return [...nominal.sourceGroups.map(group => `${labels[group.origin] ?? group.origin}: ${decimal(group.weeklyHours)}h (${group.people})`),
    nominal.withoutReferencePeople ? `Sem origem: ${nominal.withoutReferencePeople}` : ""].filter(Boolean).join("; ") || "Não informada";
}

function nominalReportText(row: CoverageSectorAnalysis, input: EscalaInput): string {
  const nominal = row.nominal, selected = nominal.scenarios.find(item => item.weeklyHours === input.defaultWeeklyHours);
  const hours = (value: number | null) => value === null ? "não apurada" : decimal(value) + "h";
  const range = nominalRange(nominal.candidateWeeklyHoursMin, nominal.candidateWeeklyHoursMax);
  return `Nominal semanal: ${hours(nominal.referenceCapacityHours)}; ${nominal.referencePeople} com origem. ${nominalOrigin(nominal)}. `
    + nominal.scenarios.map(item => `${item.weeklyHours}h: ${hours(item.capacityHours)}`).join("; ")
    + `. Atual: ${spreadsheetText(range)} h/sem. ${selected?.lostHours === null || selected?.lostHours === undefined ? "" : `Diferença nominal: ${decimal(selected.lostHours)} h/sem. `}`
    + `WORK conhecido no período: ${escalaDuration(row.knownWorkPersonMinutes)}. Sem relógio: ${row.withoutClockPeople} pessoa(s).`;
}

type CoverageReportRow = CoverageReport["rows"][number];

/** Targets and metrics come from F07. Do not create a coverage section for sectors with no target. */
function coverageReport(report: CoverageReport | null, input: EscalaInput): CoverageReportRow[] {
  const dates = new Set(report?.context.dates ?? []);
  const targeted = new Set(input.demands.filter(demand => dates.has(demand.date)).map(demand => demand.sector));
  return coverageReportRows(report).filter(row => (row.requiredPersonMinutes ?? 0) > 0 || targeted.has(row.sector));
}

function coverageReportCells(row: CoverageReportRow): SpreadsheetCell[] {
  const peak = row.peak;
  const ruler = row.requiredPersonMinutes === 0 ? "Sem referência" : row.ruler === "CONFIRMED" ? "Confirmada" : "Estimada";
  const duration = (minutes: number | null): SpreadsheetCell => minutes === null ? "—" : { value: minutes / 1440, format: "duration" };
  return [row.sector || "Não informado", ruler + (row.status === "UNKNOWN" ? " · parcial" : ""),
    peak?.presentTimed ?? "—", peak?.required ?? (row.status === "NO_REFERENCE" ? 0 : "—"),
    peak?.missing ?? (row.status === "COVERED" ? 0 : "—"), peak ? dateCell(peak.date) : "—",
    peak ? `${escalaDuration(peak.start)}-${escalaDuration(peak.end)}` : "—",
    duration(peak?.durationMinutes ?? null), row.daysWithGap ?? "—", duration(row.deficitPersonMinutes), duration(row.minutesWithGap), coverageObservation(row).replace("Pausa:", "Intervalo:").replace("OFF:", "Folga:").replace("Sem relógio:", "Sem horário definido:")];
}

type PdfLayout = { separateSectors?: boolean; projection?: "BASIC_SCHEDULE" | "ADMIN_FULL"; omittedHourShifts?: ReadonlySet<string>; order?: EscalaDisplayOrder; draftForReview?: boolean; view?: EscalaExportView };
type PdfModel = ReturnType<typeof buildEscalaPresentation>;
type PdfTraining = ReturnType<typeof workbookTraining>;
type PdfRosterRow = PdfRosterGroup & {
  employee: WorkbookIdentity;
  person?: ReportPerson;
  days?: ReadonlyMap<string, TrainingDay>;
};
type PdfHourRow = Pick<ReturnType<typeof hourEntries>[number], "schedule" | "code" | "interval" | "daily" | "application" | "dateLabel"> & PdfRosterGroup & {
  employee: WorkbookIdentity;
};
const pdfTrainingRole = (role: string) => role && role !== "—" ? role + " · Treinamento" : "Treinamento";

/** Hide relocated dates in the PDF only; do not recompute coverage or alter stored assignments. */
function projectPdfLocal(person: ReportPerson, training: PdfTraining) {
  const { registration } = person.employee;
  const away = training.outgoing.get(registration);
  const arrival = training.incoming.get(registration)?.days;
  if (!away?.size && !arrival?.size) return person;
  const omit = (date: string) => away?.has(date) || arrival?.has(date);
  const cells = person.cells.map(cell => omit(cell.date) ? { ...cell,
    code: "FV", restCode: "FV", description: "Fora do vínculo", shiftId: undefined,
    schedule: "Fora do vínculo", interval: "Não se aplica", daily: "Não apurada",
  } : cell);
  if (cells.length && cells.every(cell => cell.code === "FV") && !arrival?.size) return;
  const proposedVariants = person.proposedVariants.flatMap(variant => {
    const dates = variant.dates.filter(date => !omit(date));
    return variant.dates.length && !dates.length ? [] : [{ ...variant, dates }];
  });
  const proposedSchedule = person.proposedVariants.length && !proposedVariants.length
    ? cells.some(cell => cell.code === "ENC") ? "Sem horário fixo" : "Sem trabalho com horário neste período"
    : person.proposedSchedule;
  return { ...person, cells, proposedVariants, proposedSchedule };
}

function pdfRoster(people: ReportPerson[], training?: PdfTraining, rank?: ReadonlyMap<string, number>): PdfRosterRow[] {
  const local = new Set(people.map(({ employee }) => employee.registration));
  const rows: PdfRosterRow[] = people.map(person => ({ employee: person.employee, person,
    baseReferenceOnly: person.baseReferenceOnly && !training?.incoming.has(person.employee.registration),
    days: training?.incoming.get(person.employee.registration)?.days,
  }));
  for (const { employee, days } of training?.incoming.values() ?? []) {
    if (!local.has(employee.registration)) rows.push({ employee, days, baseReferenceOnly: false });
  }
  return !training?.incoming.size ? rows : rank
    ? rows.sort((left, right) => compareDisplayRank(rank, left, right)) : sortRestEntries(rows);
}

function pdfTrainingHours(local: PdfHourRow[], incoming: PdfTraining["incoming"], rank?: ReadonlyMap<string, number>) {
  if (!incoming.size) return local;
  const byRegistration = new Map<string, PdfHourRow[]>();
  const rows = local.filter(row => {
    const { registration } = row.employee;
    if (!incoming.has(registration)) return true;
    const current = byRegistration.get(registration) ?? [];
    if (!row.baseReferenceOnly && row.schedule !== "Fora do vínculo" && row.schedule !== "Sem trabalho com horário neste período") current.push(row);
    byRegistration.set(registration, current);
    return false;
  });
  const join = (values: string[]) => [...new Set(values.filter(Boolean))].join("\n");
  for (const { employee, days } of incoming.values()) {
    const native = byRegistration.get(employee.registration) ?? [];
    const clocks = workbookTrainingClocks(days.values()).split("\n").filter(Boolean);
    const untimed = [...days.values()].some(day => day.kind === "DUTY");
    const schedule = join([...native.map(row => row.schedule), ...clocks]) || (untimed ? "ENC — Sem horário fixo" : "Sem trabalho com horário neste período");
    const durations = [...days.values()].flatMap(day => day.paidMinutes === undefined ? [] : [escalaDuration(day.paidMinutes)]);
    rows.push({
      employee: { ...employee, role: pdfTrainingRole(employee.role) }, baseReferenceOnly: false,
      code: join([...native.map(row => row.code), clocks.length ? "T" : untimed ? "ENC" : "—"]),
      schedule,
      interval: join(native.map(row => row.interval)) || "—",
      daily: join([...native.map(row => row.daily).filter(value => value !== "Não apurada"), ...durations]) || "—",
      dateLabel: "", application: join(native.map(row => row.application)),
    });
  }
  return rank ? rows.sort((left, right) => compareDisplayRank(rank, left, right)) : sortScheduleEntries(rows);
}

export async function exportEscalaPdf(raw: EscalaWorkspace, mode: EscalaExportMode = "both", { separateSectors = true, projection = "ADMIN_FULL", omittedHourShifts, order, draftForReview = false, view }: PdfLayout = {}): Promise<Uint8Array> {
  const workspace = { ...raw, input: operationalEscalaInput(raw.input) };
  const referencesOnly = view?.referencesOnly ?? isHoursReferenceOnly(workspace.input);
  if (referencesOnly) mode = "hours";
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica), bold = await document.embedFont(StandardFonts.HelveticaBold);
  const source = view?.model ?? scheduleForExport(workspace, omittedHourShifts);
  const training = view ? undefined : workbookTraining(workspace.input, source.dates.length ? source.dates : operationalDates(workspace.input));
  const project = (people: ReportPerson[]) => training
    ? people.flatMap(person => projectPdfLocal(person, training) ?? []) : people;
  const model: PdfModel = { ...source, people: project(source.people),
    restPeople: project(source.restPeople), hoursPeople: project(source.hoursPeople),
    excluded: source.excluded.filter(({ employee }) => !training?.incoming.has(employee.registration)),
  };
  const rank = displayRank(workspace.input, order);
  if (rank) model.restPeople = [...model.restPeople].sort((left, right) => compareDisplayRank(rank, left, right));
  const restRows = mode === "hours" ? [] : pdfRoster(model.restPeople, training, rank);
  const localHours = mode === "rest" ? [] : view?.hourly ?? hourEntries(model, workspace.input, "pdf", rank, draftForReview);
  const hourly = mode === "hours" && training ? pdfTrainingHours(localHours, training.incoming, rank) : localHours;
  const dates = workspace.input.scheduleWorkbookDates;
  const analysis = view || projection === "BASIC_SCHEDULE" || referencesOnly || mode === "rest" ? null : analyzeCoverage(workspace.input, workspace.input, { referenceOrigin: "PERSISTED", details: true, dates });
  const coverage = coverageReport(analysis ? buildCoverageReport(workspace.input, workspace.input, { referenceOrigin: "PERSISTED", dates, context: { revision: workspace.revision, kind: "SAVED" } }) : null, workspace.input);
  const hasTraining = Boolean(training?.incoming.size || training?.outgoing.size);
  const reportPeople = hasTraining ? [...restRows, ...hourly]
    : mode === "rest" ? model.restPeople : mode === "hours" ? model.hoursPeople : [...model.restPeople, ...model.hoursPeople];
  const localRegistrations = new Set(workspace.input.employees.map(employee => employee.registration));
  const fallbackTrainingSector = ({ sector, registration }: WorkbookIdentity) =>
    sector === "Treinamento" && Boolean(training?.incoming.has(registration)) && !localRegistrations.has(registration);
  const nativeSectors = (rows: { employee: WorkbookIdentity }[]) => [...new Set(rows.filter(({ employee }) => !fallbackTrainingSector(employee))
    .map(({ employee }) => employee.sector))].sort(compareSectors);
  const trainingSection = nativeSectors(restRows).at(-1) ?? nativeSectors(reportPeople).at(-1);
  // Fold the fallback training band into a regular section instead of allocating a page to it.
  const sectionFor = (employee: WorkbookIdentity) => fallbackTrainingSector(employee) ? trainingSection ?? employee.sector : employee.sector;
  const sectors = [...new Set([...reportPeople.map(({ employee }) => sectionFor(employee)),
    ...model.excluded.map(({ employee }) => employee.sector), ...coverage.map(row => row.sector),
    ...(view?.holidayWorkRows.map(({ employee }) => employee.sector) ?? [])])].sort(compareSectors);
  if (separateSectors && sectors.length) {
    for (const sector of sectors) {
      renderPdfSection(document, font, bold, workspace, mode, {
        ...model, people: model.people.filter(({ employee }) => employee.sector === sector),
        hoursPeople: model.hoursPeople.filter(({ employee }) => employee.sector === sector),
        restPeople: model.restPeople.filter(({ employee }) => employee.sector === sector),
        excluded: model.excluded.filter(({ employee }) => employee.sector === sector),
      }, restRows.filter(({ employee }) => sectionFor(employee) === sector),
      hourly.filter(({ employee }) => sectionFor(employee) === sector),
      coverage.filter(row => row.sector === sector), analysis, draftForReview, hasTraining, sector, view);
    }
  } else renderPdfSection(document, font, bold, workspace, mode, model, restRows, hourly, coverage, analysis, draftForReview, hasTraining, undefined, view);
  const pages = document.getPages();
  pages.forEach((item, index) => { item.drawText(`PerfectUtilitares | Filial ${safePdfText(workspace.input.branchCode, font)} | ${index + 1}/${pages.length}`, { x: 26, y: 16, size: 8, font }); });
  document.setTitle(`${referencesOnly ? HOURS_WITHOUT_DAILY_SCHEDULE_LABEL : "Escala"} - Filial ${workspace.input.branchCode} - ${model.dates[0] ?? workspace.input.startDate}`);
  return document.save();
}

function renderPdfSection(document: PDFDocument, font: PDFFont, bold: PDFFont, workspace: EscalaWorkspace, mode: EscalaExportMode,
  model: PdfModel, restRows: PdfRosterRow[], hourly: PdfHourRow[], coverage: CoverageReportRow[], analysis: CoverageAnalysis | null,
  draftForReview: boolean, hasTraining: boolean, sectionSector?: string, view?: EscalaExportView) {
  const grouped = sectionSector !== undefined;
  const referencesOnly = view?.referencesOnly ?? isHoursReferenceOnly(workspace.input);
  const weekly = hourly.some(row => row.application);
  const capacities = new Map((analysis?.sectors ?? []).map(row => [row.sector, row]));
  const mixedNotice = referencesOnly || view ? "" : mixed42ExportNotice(workspace.input);
  const transitionNotice = referencesOnly || view ? "" : decemberTransitionRestNotice(workspace.input);
  const hasRest = mode !== "hours" && (!grouped || restRows.length > 0);
  const hasHourPeople = hasTraining ? hourly.length > 0 : model.hoursPeople.length > 0;
  const trainingCodes = restRows.flatMap(({ days }) => days ? ["FV", ...[...days.values()].map(day => trainingDayCode[day.kind])] : []);
  let reportTitle = referencesOnly ? HOURS_WITHOUT_DAILY_SCHEDULE_LABEL : hasRest ? "Escala de folgas" : mode !== "rest" && hasHourPeople ? "Escala de horários"
    : grouped && coverage.length ? "Desfalques de cobertura" : mode === "hours" ? "Escala de horários" : "Escala de folgas";
  const width = 842, height = 595; // A4 landscape, including full monthly grids.
  const margin = 26, labelWidth = 260, cellWidth = (width - 2 * margin - labelWidth) / Math.max(1, model.dates.length);
  let page!: PDFPage;
  let y = 0;
  const write = (text: string, x: number, baseline: number, size = 9, strong = false) => page.drawText(safePdfText(text, strong ? bold : font), { x, y: baseline, size, font: strong ? bold : font, color: rgb(0.12, 0.18, 0.26) });
  const newPage = (grid: boolean) => {
    page = document.addPage([width, height]); y = height - margin;
    for (const line of wrapText(model.branch, width - 2 * margin, bold, 12)) { write(line, margin, y, 12, true); y -= 16; }
    if (grouped) for (const line of wrapText("Setor: " + (sectionSector || "Não informado"), width - 2 * margin, bold, 10)) {
      write(line, margin, y, 10, true); y -= 14;
    }
    const title = `${reportTitle} | ${reportPeriod(model.period)}`;
    write(view ? title : `${reportTitle}${referencesOnly ? "" : " | 5x2"} | Jornada ${workspace.input.defaultWeeklyHours}h | ${reportPeriod(model.period)} | Versão ${workspace.revision} | ${model.state}`, margin, y, 9); y -= 15;
    if (view) for (const line of wrapText(view.sources, width - 2 * margin, font, 8)) { write(line, margin, y, 8); y -= 12; }
    if (draftForReview) {
      write("Rascunho para conferência. Há pendências de revisão. Uso interno.", margin, y, 9, true); y -= 14;
    }
    if (view) {
      for (const line of wrapText(model.calendarLabel, width - 2 * margin, font, 8)) { write(line, margin, y, 8); y -= 12; }
    } else {
      write([`Fechamento da loja: ${storeClosingLabel(workspace.input)}`, `Semana: ${planningWeekLabel(workspace.input)}`, model.calendarLabel].filter(Boolean).join(" | "), margin, y, 8); y -= 12;
    }
    if (model.holidayNotes.length) for (const line of wrapText("* Feriados: " + model.holidayNotes.join("; "), width - 2 * margin, font, 7.5)) {
      write(line, margin, y, 7.5); y -= 11;
    }
    for (const notice of [mixedNotice, transitionNotice].filter(Boolean)) {
      for (const line of wrapText(notice, width - 2 * margin, bold, 8)) {
        write(line, margin, y, 8, true); y -= 12;
      }
    }
    if (grid) for (const line of wrapText(reportLegend(model, true, trainingCodes), width - 2 * margin, font, 8)) { write(line, margin, y, 8); y -= 12; }
    if (hasTraining) {
      write("Treinamento conta para a jornada, não para a cobertura.", margin, y, 8);
      y -= 12;
    }
    if (!view && workspace.input.simulation && workspace.input.policy.allowShortMealSimulation) { write("Simulação: pausa de 15 min dispensada entre mais de 4h e até 6h.", margin, y, 8); y -= 13; }
    y -= 5;
    if (grid) {
      write("Escala de folgas", margin, y, 11, true); y -= 20;
      page.drawRectangle({ x: margin, y: y - 20, width: labelWidth, height: 33, color: rgb(0.91, 0.94, 0.97), borderColor: rgb(0.79, 0.83, 0.88), borderWidth: 0.4 });
      write("Matrícula / colaborador", margin, y, 9, true);
      model.dates.forEach((date, index) => {
        const x = margin + labelWidth + index * cellWidth;
        const sunday = new Date(date + "T00:00:00Z").getUTCDay() === 0;
        page.drawRectangle({ x, y: y - 20, width: cellWidth, height: 33, color: rgb(0.94, 0.96, 0.98), borderColor: rgb(0.79, 0.83, 0.88), borderWidth: 0.4 });
        if (sunday) page.drawRectangle({ x, y: y + 11, width: cellWidth, height: 2, color: rgb(0.14, 0.23, 0.33) });
        write(exportDay(date, workspace.input, view), x + 2, y, view ? 6 : 8, true);
        write(escalaDateLabel(date).split(" ")[1], x + 2, y - 12, 7);
      });
      y -= 30;
    }
  };
  const paragraph = (text: string, size = 8.5, strong = false) => {
    for (const line of wrapText(text, width - 2 * margin - 3, strong ? bold : font, size)) {
      if (y < 50) newPage(false);
      write(line, margin, y, size, strong); y -= size + 4;
    }
  };
  const section = (title: string) => { if (y < 85) newPage(false); y -= 8; paragraph(title, 11, true); };
  const textHeight = (text: string, size = 8.5, strong = false) => wrapText(text, width - 2 * margin - 3, strong ? bold : font, size).length * (size + 4);
  const sectionHeight = (title: string) => 8 + textHeight(title, 11, true);
  const cellHeight = (lines: string[][]) => Math.max(...lines.map(values => values.length)) * 11 + 8;
  const headerLines = (headings: string[], widths: number[]) => headings.map((heading, index) => wrapText(heading, widths[index] - 7, bold, 8));
  const firstRowHeight = (lines: string[][]) => {
    const height = cellHeight(lines);
    return height <= 400 ? height : 19; // Oversized rows can start with one line.
  };
  const tableHeadings = (headings: string[], widths: number[]) => {
    const lines = headerLines(headings, widths);
    const rowHeight = cellHeight(lines);
    if (y - rowHeight < 45) newPage(false);
    let x = margin;
    lines.forEach((values, index) => {
      page.drawRectangle({ x, y: y - rowHeight + 11, width: widths[index], height: rowHeight, color: rgb(0.89, 0.92, 0.96), borderColor: rgb(0.79, 0.83, 0.88), borderWidth: 0.4 });
      values.forEach((value, line) => { write(value, x + 3, y - line * 11, 8, true); });
      x += widths[index];
    });
    y -= rowHeight;
  };
  newPage(hasRest);
  if (mode === "hours" && (!grouped || hasHourPeople)) paragraph(reportLegend(model, false), 8);
  /** A logical row can span pages; repeat short context cells beside continued content. */
  const paginatedRow = (lines: string[][], widths: number[], size: number, strong: (column: number, line: string) => boolean, continuePage: () => void) => {
    const count = Math.max(...lines.map(values => values.length));
    const totalHeight = count * 11 + 8;
    if (y - totalHeight < 45 && totalHeight <= 400) continuePage();
    let offset = 0;
    while (offset < count) {
      if (Math.floor((y - 45 - 8) / 11) < 1) continuePage();
      const capacity = Math.max(1, Math.floor((y - 45 - 8) / 11));
      const length = Math.min(count - offset, capacity);
      const fragment = lines.map(values => values.slice(offset, offset + length).length
        ? values.slice(offset, offset + length) : offset && values.length <= length ? values : []);
      const rowHeight = Math.max(...fragment.map(values => values.length)) * 11 + 8;
      let x = margin;
      fragment.forEach((values, index) => {
        page.drawRectangle({ x, y: y - rowHeight + 11, width: widths[index], height: rowHeight, color: rgb(0.98, 0.99, 1), borderColor: rgb(0.79, 0.83, 0.88), borderWidth: 0.4 });
        values.forEach((line, position) => { write(line, x + 3, y - position * 11, size, strong(index, line)); });
        x += widths[index];
      });
      y -= rowHeight;
      offset += length;
      if (offset < count) continuePage();
    }
  };
  let restGroup: PdfRosterGroup | undefined;
  for (const row of view ? restRows : orderPdfRosterGroups(restRows)) {
    const { employee, person, days } = row;
    const localCells = person?.cells ?? [];
    const cells = days ? model.dates.map((date, index) => {
      const day = days.get(date);
      const code = day ? trainingDayCode[day.kind] : "FV";
      return day ? { code, restCode: code } : localCells[index] ?? { code, restCode: code };
    }) : localCells;
    const names = wrapText(`${employee.registration} - ${employee.name}`, labelWidth - 12, bold, 9);
    const roles = wrapText(days ? pdfTrainingRole(employee.role) : employee.role, labelWidth - 12, font, 7.5);
    const schedules = person ? proposedRows(person, "pdf", draftForReview) : [];
    const first = schedules[0];
    const restCodeByDate = new Map(localCells.map(cell => [cell.date, cell.restCode]));
    const variantCodes = schedules.map(entry => new Set(entry.dates.map(date => restCodeByDate.get(date))));
    const nativeSchedule = schedules.length > 1 ? schedules.some(entry => entry.dates.length)
      ? "Horários: " + schedules.map((entry, index) => {
        const sharesGridCode = mode === "rest" && [...variantCodes[index]].some(code =>
          variantCodes.some((other, otherIndex) => index !== otherIndex && other.has(code)));
        if (!sharesGridCode) return entry.schedule;
        return [entry.schedule, schedules.some(other => other !== entry && other.schedule === entry.schedule) ? entry.interval : "",
          appliedDates(entry.dates)].filter(Boolean).join(" · ");
      }).join(" | ") : "Mais de um horário sem aplicação na grade"
      : first ? (first.dates.length ? "Horário: " : "") + first.schedule : "";
    const scheduleLabel = !days ? nativeSchedule : [...new Set([
      ...schedules.filter(entry => entry.dates.length).map(entry => entry.schedule),
      ...workbookTrainingClocks(days.values()).split("\n").filter(Boolean),
    ])].join(" | ") || ([...days.values()].some(day => day.kind === "DUTY") ? "ENC — Sem horário fixo" : nativeSchedule);
    let proposed = wrapText(scheduleLabel, labelWidth - 12, font, 7);
    const identityHeight = names.length * 12 + roles.length * 10 + 4;
    let rowHeight = Math.max(30, identityHeight + proposed.length * 9);
    const sectorLines = wrapText(pdfRosterGroupTitle(row), width - 2 * margin - 8, bold, 9);
    const sectorHeight = sectorLines.length * 12 + 8;
    if (y - rowHeight - (samePdfRosterGroup(restGroup, row) ? 0 : sectorHeight) < 45) { newPage(true); restGroup = undefined; }
    if (!samePdfRosterGroup(restGroup, row)) {
      page.drawRectangle({ x: margin, y: y - sectorHeight + 13, width: width - 2 * margin, height: sectorHeight, color: rgb(0.88, 0.92, 0.97) });
      for (const line of sectorLines) { write(line, margin + 4, y, 9, true); y -= 12; }
      y -= 8; restGroup = row;
    }
    const continueSchedule = y - rowHeight < 45;
    if (continueSchedule) {
      proposed = ["Horários detalhados a seguir."];
      rowHeight = Math.max(30, identityHeight + 9);
    }
    page.drawRectangle({ x: margin, y: y - rowHeight + 12, width: labelWidth, height: rowHeight, color: rgb(0.97, 0.98, 0.99), borderColor: rgb(0.79, 0.83, 0.88), borderWidth: 0.4 });
    names.forEach((line, index) => { write(line, margin + 3, y - index * 12, 9, true); });
    roles.forEach((line, index) => { write(line, margin, y - names.length * 12 - index * 10, 7.5); });
    proposed.forEach((line, index) => { write(line, margin, y - names.length * 12 - roles.length * 10 - index * 9, 7); });
    cells.forEach((cell, index) => {
      const x = margin + labelWidth + index * cellWidth;
      const fill = rgb(...rosterPdfColor(cell.code));
      page.drawRectangle({ x, y: y - rowHeight + 12, width: cellWidth, height: rowHeight, color: fill, borderColor: rgb(0.79, 0.83, 0.88), borderWidth: 0.4 });
      const codeSize = cell.restCode.length > 2 ? 7 : 7.5;
      const isRest = cell.code === "F" || cell.code === "F*";
      const codeFont = isRest ? bold : font;
      write(cell.restCode, x + Math.max(1, (cellWidth - codeFont.widthOfTextAtSize(cell.restCode, codeSize)) / 2), y, codeSize, isRest);
    });
    y -= rowHeight;
    if (continueSchedule) {
      const heading = `Horários — ${employee.registration} - ${employee.name}`;
      const headingLines = wrapText(heading, width - 2 * margin - 3, bold, 8.5);
      const writeHeading = () => {
        for (const line of headingLines) { write(line, margin, y, 8.5, true); y -= 12; }
      };
      if (y - headingLines.length * 12 < 60) { newPage(true); restGroup = undefined; }
      writeHeading();
      for (const line of wrapText(scheduleLabel, width - 2 * margin - 3, font, 7)) {
        if (y < 50) { newPage(true); restGroup = undefined; writeHeading(); }
        write(line, margin, y, 7); y -= 10;
      }
    }
  }
  if (!grouped && !model.people.length && !restRows.length && (mode === "rest" || !hasHourPeople)) paragraph("Nenhum colaborador incluído nesta proposta.");
  if (mode !== "rest" && (!grouped || hourly.length)) {
    reportTitle = referencesOnly ? HOURS_WITHOUT_DAILY_SCHEDULE_LABEL : "Escala de horários";
    if (mode === "both" && !grouped) newPage(false);
    const description = referencesOnly ? "Horários por colaborador, sem marcações de trabalho na grade." : "Horários por colaborador.";
    let hoursGroup: PdfRosterGroup | undefined;
    const capacityShown = new Set<string>();
    const widths = (weekly ? [0.20, 0.10, 0.05, 0.23, 0.13, 0.08, 0.21] : [0.27, 0.18, 0.05, 0.27, 0.15, 0.08]).map(ratio => ratio * (width - 2 * margin));
    const headings = ["Matrícula / colaborador", "Cargo", "Código", "Horário", "Intervalo", "Jornada", ...(weekly ? ["Aplicação nas semanas"] : [])];
    const headerHeight = cellHeight(headerLines(headings, widths));
    const hoursHeader = () => tableHeadings(headings, widths);
    const rows = orderPdfRosterGroups(hourly).map(row => {
      const { employee } = row;
      const cells = [employee.registration + " - " + employee.name, employee.role, row.code,
        [row.schedule, row.dateLabel].filter(Boolean).join("\n"), row.interval, row.daily === "Não apurada" ? "—" : row.daily,
        ...(weekly ? [row.application] : [])];
      const lines = cells.map((value, index) => value.split("\n").flatMap(part => wrapText(part, widths[index] - 7, index === 0 ? bold : font, 8.5)));
      const capacity = capacities.get(employee.sector);
      const group = { employee, baseReferenceOnly: !referencesOnly && row.baseReferenceOnly };
      const title = pdfRosterGroupTitle(group);
      return { ...group, lines, title, sectorHeight: sectionHeight(title) + headerHeight + (capacity ? textHeight(nominalReportText(capacity, workspace.input), 8) : 0) };
    });
    const first = rows[0];
    if (grouped && first && y - sectionHeight(reportTitle) - textHeight(description) - first.sectorHeight - firstRowHeight(first.lines) < 45) newPage(false);
    section(reportTitle);
    paragraph(description);
    for (const row of rows) {
      const { employee, lines, title, sectorHeight } = row;
      if (y - firstRowHeight(lines) - (samePdfRosterGroup(hoursGroup, row) ? 0 : sectorHeight) < 45) { newPage(false); hoursGroup = undefined; }
      if (!samePdfRosterGroup(hoursGroup, row)) {
        section(title); hoursGroup = row;
        const capacity = capacities.get(employee.sector);
        if (capacity && !capacityShown.has(employee.sector)) {
          paragraph(nominalReportText(capacity, workspace.input), 8); capacityShown.add(employee.sector);
        }
        hoursHeader();
      }
      paginatedRow(lines, widths, 8.5, index => index === 0, () => {
        newPage(false); section(title + " (continuação)"); hoursHeader();
      });
    }
  }
  const holidayWorkRows = view?.holidayWorkRows.filter(row => !grouped || row.employee.sector === sectionSector) ?? [];
  if (holidayWorkRows.length) {
    section("Trabalho em feriado fechado");
    paragraph("Horas trabalhadas informadas. Não alteram a grade nem a cobertura e não apuram a folha.");
    for (const { employee, date, workedMinutes, category } of holidayWorkRows) {
      paragraph(`${reportPeriod(date)} | ${employee.registration} - ${employee.name} | ${HOLIDAY_WORK_CATEGORY_LABELS[category]} | ${holidayWorkDurationLabel(workedMinutes)}`);
    }
  }
  if (model.excluded.length) {
    section("Colaboradores não incluídos — relação separada");
    for (const { employee, code, reason } of model.excluded) {
      paragraph(code + " | " + employee.sector + " | " + employee.registration + " - " + employee.name + " | " + employee.role, 9, true);
      paragraph("Motivo: " + reason);
    }
  }
  if (coverage.length) {
    reportTitle = "Desfalques de cobertura";
    const widths = [0.20, 0.19, 0.10, 0.10, 0.07, 0.10, 0.09, 0.15].map(ratio => (width - 2 * margin) * ratio);
    const headings = ["Setor / referência", "Data / faixa do pico", "Escalados na faixa", "Referência na faixa", "Maior falta simultânea (pessoas)", "Duração do pico", "Dias com falta em algum horário", "Horas de equipe em falta no mês"];
    const tableHeader = () => tableHeadings(headings, widths);
    const continuation = () => { newPage(false); tableHeader(); };
    const rows = coverage.map(row => {
      const data = coverageReportCells(row).map(spreadsheetText);
      const cells = [`${data[0]}\n${data[1]}`, `${data[5]}\n${data[6]}`, data[2], data[3], data[4], data[7], data[8], data[9]];
      return cells.map((cell, index) => cell.split("\n").flatMap(part => wrapText(part, widths[index] - 7, index === 0 ? bold : font, 8)));
    });
    const observations = coverage.map(row => `Na faixa do pico: ${coverageReportCells(row)[11]}. Duração somada das faixas com falta: ${spreadsheetText(coverageReportCells(row)[10])}.`);
    const origin = `Revisão ${workspace.revision}. Cada linha indica se a referência é confirmada ou estimada.`;
    const introHeight = sectionHeight(reportTitle) + textHeight(origin, 8) + cellHeight(headerLines(headings, widths));
    const firstBlockHeight = firstRowHeight(rows[0]) + textHeight(observations[0], 8) + 8;
    if (!grouped || y - introHeight - firstBlockHeight < 45) newPage(false);
    section(reportTitle);
    paragraph(origin, 8);
    tableHeader();
    for (const [index, lines] of rows.entries()) {
      const observation = observations[index];
      if (y - cellHeight(lines) - textHeight(observation, 8) - 8 < 45) continuation();
      paginatedRow(lines, widths, 8, index => index === 0, continuation);
      paragraph(observation, 8);
    }
  }
}
