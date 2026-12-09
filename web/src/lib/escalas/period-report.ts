import { holidayLabel } from "./calendar";
import { addDays, dateRange, monthBounds, operationalDates, visibleDates } from "./dates";
import { isEscalaPlanningParticipant, operationalEscalaInput } from "./eligibility";
import { EscalaError } from "./errors";
import { escalaExportSource, exportEscalaPdf, exportEscalaXlsx, type EscalaExportView, type HolidayWorkReportRow } from "./export";
import { effectiveScheduleMode } from "./fpre136-schedule";
import { isHoursReferenceOnly } from "./hours-reference";
import type { HolidayWorkCategory } from "./holiday-work-hours";
import { compareSectors } from "./order";
import { planningWeekLabel } from "./planning-calendar";
import type { EscalaExportMode } from "./presentation";
import { storeClosingLabel } from "./store-hours";
import type { EscalaEmployee, EscalaWorkspace } from "./types";

export type PeriodReportSource = { workspace: EscalaWorkspace; month: string; dates: string[] };
export type PeriodReportSelection = { sources: [PeriodReportSource, PeriodReportSource]; dates: string[] };
export type PeriodHolidayWorkHours = { workspaceId: string; date: string; employeeId: string; workedMinutes: number | null; category: HolidayWorkCategory };

function savedMonth({ input }: EscalaWorkspace) {
  const dates = visibleDates(input);
  const month = dates[0]?.slice(0, 7);
  if (month) {
    const bounds = monthBounds(month);
    if (dates[0] === bounds.startDate && dates.at(-1) === bounds.endDate) return month;
  }
  throw new EscalaError(400, "ESCALA_PERIOD_NOT_MONTHLY", "Selecione dois planejamentos mensais.");
}

export function selectPeriodReportSources(first: EscalaWorkspace, second: EscalaWorkspace): PeriodReportSelection {
  if (first.id === second.id || first.input.branchCode !== second.input.branchCode) {
    throw new EscalaError(400, "ESCALA_PERIOD_DIFFERENT_BRANCH", "Selecione dois planejamentos distintos da mesma filial.");
  }
  const a = { workspace: first, month: savedMonth(first), dates: [] as string[] };
  const b = { workspace: second, month: savedMonth(second), dates: [] as string[] };
  const sources: PeriodReportSelection["sources"] = a.month < b.month ? [a, b] : [b, a];
  const [earlier, later] = sources;
  const earlierEnd = monthBounds(earlier.month).endDate;
  if (addDays(earlierEnd, 1).slice(0, 7) !== later.month) {
    throw new EscalaError(400, "ESCALA_PERIOD_NOT_CONSECUTIVE", "Selecione dois planejamentos de meses consecutivos.");
  }
  earlier.dates = dateRange(earlier.month + "-21", earlierEnd);
  later.dates = dateRange(later.month + "-01", later.month + "-20");
  return { sources, dates: [...earlier.dates, ...later.dates] };
}

export function assertPeriodReportDates(selection: PeriodReportSelection, dates = selection.dates) {
  for (const { workspace, month, dates: sourceDates } of selection.sources) {
    const available = new Set(operationalDates(workspace.input));
    const missing = dates.filter(date => sourceDates.includes(date) && !available.has(date));
    if (missing.length) throw new EscalaError(409, "ESCALA_PERIOD_MISSING_DATES",
      `O planejamento ${month} não cobre as datas ${missing.map(displayDay).join(", ")} no recorte salvo.`);
  }
}

const alphabetic = new Intl.Collator("pt-BR", { sensitivity: "base", numeric: true });
const exact = new Intl.Collator("pt-BR", { sensitivity: "variant" });
type ReportEmployee = Pick<EscalaEmployee, "sector" | "name" | "registration" | "id">;

export function comparePeriodPeople(a: ReportEmployee, b: ReportEmployee) {
  return compareSectors(a.sector, b.sector) || alphabetic.compare(a.name, b.name)
    || exact.compare(a.registration, b.registration) || exact.compare(a.id, b.id);
}

function assertPeriodReportSectors(selection: PeriodReportSelection, sectors: readonly string[]) {
  const available = new Set(selection.sources.flatMap(({ workspace }) => {
    const input = operationalEscalaInput(workspace.input);
    return [...input.employees.map(person => person.sector), ...input.demands.map(row => row.sector)];
  }));
  if (sectors.some(sector => !available.has(sector))) {
    throw new EscalaError(400, "ESCALA_PERIOD_INVALID_SECTOR", "Selecione setores dos planejamentos informados.");
  }
}

function describePeriodSources(selection: PeriodReportSelection) {
  return selection.sources.map(({ workspace, month }) =>
    `${month.slice(5)}/${month.slice(0, 4)} · ${workspace.status === "PUBLISHED" ? "Publicado" : "Rascunho"} · revisão ${workspace.revision}`).join(" | ");
}

type ReportPerson = EscalaExportView["model"]["people"][number];
type ScheduleOptions = { format: "pdf" | "xlsx"; mode: EscalaExportMode; sectors: readonly string[]; encOnly: boolean };
const personKey = (employee: ReportEmployee) => JSON.stringify([employee.sector, employee.registration.trim()]);
const displayDay = (date: string) => date.slice(8) + "/" + date.slice(5, 7);
const byEmployee = <T extends { employee: ReportEmployee }>(a: T, b: T) => comparePeriodPeople(a.employee, b.employee);

export function periodHolidayWorkRows(selection: PeriodReportSelection, entries: readonly PeriodHolidayWorkHours[],
  sectors: readonly string[], encOnly: boolean): HolidayWorkReportRow[] {
  return selection.sources.flatMap(({ workspace, dates }) => {
    const allowedDates = new Set(dates);
    const people = new Map(workspace.input.employees.filter(person => isEscalaPlanningParticipant(person)
      && (!sectors.length || sectors.includes(person.sector))).map(person => [person.id, person]));
    return entries.flatMap(entry => {
      const { date, workedMinutes, employeeId, category } = entry;
      const employee = people.get(employeeId);
      if (entry.workspaceId !== workspace.id || !employee || !allowedDates.has(date) || employee.activeFrom > date
        || employee.activeUntil && employee.activeUntil < date) return [];
      const expectedCategory = effectiveScheduleMode(employee) === "UNTIMED" ? "ENC" : "EMPLOYEE";
      return category === expectedCategory && (!encOnly || category === "ENC") ? [{ date, workedMinutes, employee, category }] : [];
    });
  }).sort((left, right) => comparePeriodPeople(left.employee, right.employee) || left.date.localeCompare(right.date));
}

function joinPeople(groups: ReportPerson[][], dates: string[]): ReportPerson[] {
  const people = new Map<string, ReportPerson>();
  for (const group of groups) for (const person of group) {
    const key = personKey(person.employee);
    const previous = people.get(key);
    if (!previous) {
      people.set(key, person);
      continue;
    }
    const variants = [...previous.proposedVariants, ...person.proposedVariants];
    const proposedSchedule = [...new Set([previous.proposedSchedule, person.proposedSchedule])].join(" | ");
    people.set(key, { ...person, cells: [...previous.cells, ...person.cells], proposedVariants: variants,
      proposedSchedule, workbookProposedSchedule: proposedSchedule });
  }
  return [...people.values()].sort(byEmployee).map(person => {
    const cells = new Map(person.cells.map(cell => [cell.date, cell]));
    return { ...person, cells: dates.map(date => cells.get(date) ?? {
      date, code: "—", restCode: "—", description: "Fora do recorte aplicável", shiftId: undefined,
      schedule: "", interval: "", daily: "Não apurada",
    }) };
  });
}

function applicable(options: ScheduleOptions, dates: string[]) {
  return (employee: EscalaEmployee) => (!options.sectors.length || options.sectors.includes(employee.sector))
    && (!options.encOnly || effectiveScheduleMode(employee) === "UNTIMED")
    && dates.some(date => date >= employee.activeFrom && (!employee.activeUntil || date <= employee.activeUntil));
}

function buildPeriodSchedule(selection: PeriodReportSelection, options: ScheduleOptions, entries: readonly PeriodHolidayWorkHours[]): EscalaExportView {
  const prepared = selection.sources.map(({ workspace, dates, month }) => {
    const { model, hourly, mixedNotice } = escalaExportSource(workspace, dates, options.format);
    const accepts = applicable(options, dates);
    const referenceOnly = isHoursReferenceOnly(workspace.input);
    const part = `${displayDay(dates[0])}–${displayDay(dates[dates.length - 1])}`;
    const simulation = workspace.input.simulation && workspace.input.policy.allowShortMealSimulation
      ? "Simulação de intervalo reduzido" : "";
    const calendar = [month, planningWeekLabel(workspace.input), storeClosingLabel(workspace.input), model.calendarLabel,
      simulation, mixedNotice].filter(Boolean).join(" · ");
    const filter = <T extends { employee: EscalaEmployee }>(entries: T[]) => entries.filter(({ employee }) => accepts(employee));
    const keys = new Set<string>();
    for (const employee of operationalEscalaInput(workspace.input).employees.filter(accepts)) {
      const key = personKey(employee);
      if (keys.has(key)) throw new EscalaError(409, "ESCALA_PERIOD_DUPLICATE_REGISTRATION", `Há matrículas repetidas em um setor do planejamento ${month}.`);
      keys.add(key);
    }
    return { model, calendar, referenceOnly, people: filter(model.people), restPeople: filter(model.restPeople),
      hoursPeople: filter(model.hoursPeople), excluded: filter(model.excluded),
      hourly: filter(hourly).map(row => ({ ...row, application: [
        referenceOnly ? `Referência ${part}` : row.dates.length ? row.dates.map(displayDay).join(", ") : part,
        row.application,
      ].filter(Boolean).join(" · ") })) };
  });
  if (options.mode !== "hours" && prepared.some(source => source.referenceOnly)) {
    throw new EscalaError(409, "ESCALA_PERIOD_REFERENCES_ONLY", "Um dos planejamentos contém somente referências. Selecione Horários para emitir o relatório.");
  }
  const model = prepared[1].model;
  const referencesOnly = prepared.every(source => source.referenceOnly);
  const people = joinPeople(prepared.map(source => source.people), selection.dates);
  const restPeople = joinPeople(prepared.map(source => source.restPeople), selection.dates);
  const hoursPeople = joinPeople(prepared.map(source => source.hoursPeople), selection.dates);
  const excluded = [...new Map(prepared.flatMap(source => source.excluded).map(row => [personKey(row.employee), row])).values()].sort(byEmployee);
  const hourly = prepared.flatMap(source => source.hourly).sort(byEmployee);
  const holidayWorkRows = periodHolidayWorkRows(selection, entries, options.sectors, options.encOnly);
  const hasRows = options.mode !== "hours" && restPeople.length || options.mode !== "rest" && hourly.length || excluded.length || holidayWorkRows.length;
  if (!hasRows) throw new EscalaError(409, "ESCALA_PERIOD_EMPTY",
    options.encOnly ? "Nenhum colaborador ENC nos setores selecionados." : "Nenhum colaborador disponível para este relatório nos setores selecionados.");
  const holidays = new Set(selection.sources.flatMap(({ workspace, dates }) => dates.filter(date => holidayLabel(workspace.input, date))));
  return {
    model: { ...model, people, restPeople, hoursPeople, excluded, dates: referencesOnly ? [] : selection.dates,
      period: `${selection.dates[0]} a ${selection.dates.at(-1)}`, holidayNotes: prepared.flatMap(source => source.model.holidayNotes),
      calendarLabel: prepared.map(source => source.calendar).join(" | ") },
    hourly, referencesOnly, holidays, holidayWorkRows,
    sources: [describePeriodSources(selection), options.encOnly ? "Somente ENC (não subordinado a horário)" : ""].filter(Boolean).join(" | "),
  };
}

export async function renderPeriodSchedule(selection: PeriodReportSelection, options: ScheduleOptions, entries: readonly PeriodHolidayWorkHours[] = []): Promise<Uint8Array> {
  assertPeriodReportDates(selection);
  assertPeriodReportSectors(selection, options.sectors);
  const view = buildPeriodSchedule(selection, options, entries);
  const { workspace } = selection.sources[1];
  return options.format === "pdf" ? exportEscalaPdf(workspace, options.mode, { view, separateSectors: true, projection: "BASIC_SCHEDULE" })
    : exportEscalaXlsx(workspace, options.mode, undefined, undefined, view);
}
