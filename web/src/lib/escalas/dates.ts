import {
  isDecember2026Cutover,
  isMonthlyPlanningPeriod,
  isPayrollPeriod,
  planningWeeks,
  planningWeekStart,
  planningWeekEnd,
  type PlanningCalendar,
  type PlanningPeriod,
} from "./calendar/planning-calendar";

const DAY_MS = 86_400_000;
const branchFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function isDate(value: string): boolean {
  if (!/^(?:19|20)\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  // Aritmética em vez de montar e reler a data: a função roda milhões de vezes ao gerar planilhas.
  const year = Number(value.slice(0, 4)),
    month = Number(value.slice(5, 7)),
    day = Number(value.slice(8));
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= (month === 2 ? (leap ? 29 : 28) : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
}

export function addDays(value: string, days: number): string {
  if (!isDate(value) || !Number.isSafeInteger(days)) throw new Error("Data ou quantidade de dias inválida");
  return new Date(Date.parse(`${value}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Monday=0, Sunday=6. Civil dates never pass through the host timezone. */
export function dayOfWeek(value: string): number {
  if (!isDate(value)) throw new Error("Data inválida");
  return (new Date(`${value}T00:00:00Z`).getUTCDay() + 6) % 7;
}

export function weekStart(value: string, calendar: PlanningCalendar = {}): string {
  return planningWeekStart(value, calendar);
}

export function dateRange(start: string, end: string): string[] {
  if (!isDate(start) || !isDate(end) || end < start) return [];
  const count = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS) + 1;
  if (count > 366) throw new Error("Intervalo de datas muito extenso");
  return Array.from({ length: count }, (_, index) => addDays(start, index));
}

/** Calendar weeks for calculations that also accept unvalidated legacy previews. */
export function planningWeekDates(input: PlanningPeriod & PlanningCalendar): string[][] {
  if (isMonthlyPlanningPeriod(input)) return planningWeeks(input).map(week => week.dates);
  const days = dateRange(input.startDate, input.endDate);
  return days.filter((_, index) => index % 7 === 0).map((_, index) => days.slice(index * 7, index * 7 + 7));
}

/** Actual instant of a civil minute in the explicitly supported branch timezone. */
export function absoluteMinute(date: string, minute: number): number {
  const civil = Date.parse(`${date}T00:00:00Z`) + minute * 60_000;
  let instant = civil + 3 * 3_600_000;
  for (let iteration = 0; iteration < 3; iteration++) {
    const parts = Object.fromEntries(branchFormatter.formatToParts(instant).map(part => [part.type, part.value]));
    const rendered = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
    const delta = civil - rendered;
    if (delta === 0) return instant / 60_000;
    instant += delta;
  }
  throw new Error("Horário civil inexistente ou ambíguo na mudança de fuso");
}

/** Calendar presentation never truncates the solver or the continuity verifier. */
export function monthBounds(month: string): { startDate: string; endDate: string } {
  if (!/^(?:20)\d{2}-(?:0[1-9]|1[0-2])$/.test(month)) throw new Error("Mês inválido.");
  const [year, number] = month.split("-").map(Number);
  return { startDate: `${month}-01`, endDate: new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10) };
}

type PresentationPeriod = { startDate: string; endDate: string; visibleMonth?: string } & PlanningCalendar;

export function escalaDuration(minutes: number): string {
  return `${Math.floor(minutes / 60)
    .toString()
    .padStart(2, "0")}:${(minutes % 60).toString().padStart(2, "0")}`;
}

export function visibleDates(input: PresentationPeriod): string[] {
  if (input.periodMode) {
    if (!isPayrollPeriod(input) || input.visibleMonth) throw new Error("Período de folha inválido.");
    return dateRange(input.startDate, input.endDate);
  }
  if (input.visibleMonth) {
    const month = monthBounds(input.visibleMonth);
    if (month.startDate < input.startDate || month.endDate > input.endDate) throw new Error("O mês não está contido no horizonte técnico.");
    return dateRange(month.startDate, month.endDate);
  }
  // Old monthly revisions did not store their month. Infer only an exact full-month horizon,
  // keeping genuinely weekly legacy proposals unchanged and never rewriting their data.
  const technical = dateRange(input.startDate, input.endDate);
  if (!technical.length) return [];
  const middle = technical[Math.floor(technical.length / 2)].slice(0, 7);
  const month = monthBounds(middle);
  if (weekStart(month.startDate, input) === input.startDate && planningWeekEnd(month.endDate, input) === input.endDate)
    return dateRange(month.startDate, month.endDate);
  return technical;
}

/** Published and editable dates selected by the spreadsheet. Technical dates remain saved for continuity. */
export function operationalDates(input: PresentationPeriod & { scheduleWorkbookDates?: readonly string[] }): string[] {
  return input.scheduleWorkbookDates ? [...input.scheduleWorkbookDates] : visibleDates(input);
}

/** Dates of this month outside the workbook selection, distinct from technical week padding. */
export function workbookHistoryDates(input: PresentationPeriod & { scheduleWorkbookDates?: readonly string[] }): Set<string> {
  if (!input.scheduleWorkbookDates) return new Set();
  const imported = new Set(input.scheduleWorkbookDates);
  return new Set(visibleDates(input).filter(date => !imported.has(date)));
}

/** The transition workbook may intentionally leave its 6×1 prefix unrecorded. */
export function workbookOptionalHistoryDates(input: PresentationPeriod & { scheduleWorkbookLegacyPrefixOmitted?: true }): Set<string> {
  return new Set(input.scheduleWorkbookLegacyPrefixOmitted && isDecember2026Cutover(input) ? dateRange("2026-12-01", "2026-12-12") : []);
}
