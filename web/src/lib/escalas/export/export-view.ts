import { holidayLabel } from "../calendar/calendar";
import type { HolidayWorkCategory } from "../holidays/holiday-work-hours";
import { operationalEscalaInput } from "../roster/eligibility";
import type { EscalaEmployee, EscalaInput, EscalaWorkspace } from "../types";
import { sortHoursEmployees, type EscalaDisplayOrder } from "../presentation/order";
import { buildEscalaPresentation, CARRIED_HOLIDAY_REST_LEGEND, escalaDuration } from "../presentation/presentation";
import { hourEntries } from "./export-hour-rows";
import { latestClockOf } from "../imports/latest-clock";
import { operationalDates, weekStart } from "../dates";
import { usesMixed42Week } from "../validation/labor-rules";
import { ROSTER_COLOR_LEGEND } from "../presentation/roster-colors";

export function reportLegend(model: ReturnType<typeof buildEscalaPresentation>, grid = true, additionalCodes: readonly string[] = []): string {
  if (!model.dates.length) return model.legend;
  const codes = new Set((grid ? model.restPeople : model.people).flatMap(person => person.cells.map(cell => (grid ? cell.restCode : cell.code))));
  for (const code of additionalCodes) codes.add(code);
  const hasCarriedHolidayRest = grid && model.restPeople.some(person => person.cells.some(cell => cell.code === "FE*" || cell.code === "F*"));
  const entries = [
    ["T", "Trabalho"],
    ["T8h", "Trabalho de 8h"],
    ["T9h", "Trabalho de 9h"],
    ["F", "Folga"],
    ["FE", "Feriado, fechado"],
    ["ENC", "Sem horário fixo"],
    ["NP", "Não processado"],
    ["AF", "Afastado ou desligado"],
    ["FV", "Fora do vínculo"],
  ];
  return [
    ...entries.filter(([code]) => codes.has(code) || (grid && codes.has(`${code}*`))).map(([code, meaning]) => `${code} = ${meaning}`),
    hasCarriedHolidayRest ? CARRIED_HOLIDAY_REST_LEGEND : "",
    grid && model.restPeople.some(person => person.cells.some(cell => cell.approvedHolidayRest)) ? "F laranja = folga aceita em feriado fechado" : "",
    model.excluded.length ? "X = Não incluído" : "",
    ROSTER_COLOR_LEGEND,
  ]
    .filter(Boolean)
    .join(". ");
}

export function displayRank(input: EscalaInput, order?: EscalaDisplayOrder) {
  return order ? new Map(sortHoursEmployees(input, order).map((employee, index) => [employee.id, index])) : undefined;
}

export type HolidayWorkReportRow = {
  date: string;
  workedMinutes: number | null;
  category: HolidayWorkCategory;
  employee: Pick<EscalaEmployee, "sector" | "registration" | "name">;
};
export const HOLIDAY_WORK_CATEGORY_LABELS: Record<HolidayWorkCategory, string> = { ENC: "ENC", EMPLOYEE: "Colaborador" };
export const holidayWorkDurationLabel = (minutes: number | null) => (minutes === null ? "Trabalho registrado" : escalaDuration(minutes));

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

export function exportDay(date: string, input: EscalaInput, view?: EscalaExportView) {
  const day = view ? `${date.slice(8)}/${date.slice(5, 7)}` : date.slice(8);
  const holiday = view?.holidays.has(date) ?? Boolean(holidayLabel(input, date));
  return day + (holiday ? "*" : "");
}

export function mixed42ExportNotice(input: EscalaInput): string {
  if (input.defaultWeeklyHours !== 42 || !input.mixed42Sectors?.length) {
    return "";
  }
  const weeks = [...new Set(operationalDates(input).map(date => weekStart(date, input)))];
  if (!input.employees.some(person => weeks.some(week => usesMixed42Week(input, person, week)))) return "";
  return "SIMULAÇÃO / NEGOCIAÇÃO: 3 × 8h + 2 × 9h nos setores selecionados; intervalo de 3h nos dias de 9h. Não é autorização operacional.";
}

export function scheduleForExport(workspace: EscalaWorkspace, omittedHourShifts?: ReadonlySet<string>) {
  const model = buildEscalaPresentation(workspace);
  if (!omittedHourShifts?.size) return model;
  const hoursPeople = model.hoursPeople.flatMap(person => {
    // Horário atual já registrado: não sobra o anterior para aparecer no lugar dele.
    const latest = latestClockOf(person);
    if (latest && omittedHourShifts.has(latest.shiftId)) return [];
    const proposedVariants = person.proposedVariants.filter(variant => !omittedHourShifts.has(variant.shiftId));
    if (proposedVariants.length === person.proposedVariants.length) return [person];
    return proposedVariants.length ? [{ ...person, proposedVariants }] : [];
  });
  return { ...model, hoursPeople };
}
