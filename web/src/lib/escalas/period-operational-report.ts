import { operationalEscalaInput } from "./eligibility";
import { EscalaError } from "./errors";
import { effectiveScheduleMode } from "./fpre136-schedule";
import { buildOperationalReport, operationalReportContext, type OperationalReportModel } from "./operational-report";
import { type OperationalReportSection, reportDateRequired } from "./operational-report-contracts";
import { renderOperationalReportPdf } from "./operational-report-pdf";
import { compareSectors } from "./order";
import { assertPeriodReportDates, comparePeriodPeople, periodHolidayWorkRows, type PeriodHolidayWorkHours, type PeriodReportSelection, type PeriodReportSource } from "./period-report";

type PeriodOptions = {
  sections: readonly OperationalReportSection[];
  sectors: readonly string[];
  encOnly: boolean;
  date?: string;
};

type Source = PeriodReportSource & { context: ReturnType<typeof operationalReportContext> };
type CalendarPerson = OperationalReportModel["calendar"]["people"][number];
type Person = OperationalReportModel["people"][number];

const requiresRoster = (section: OperationalReportSection) => section !== "journeys" && section !== "variants";
const usesDay = (section: OperationalReportSection) => section === "coverage-map" || section === "presence" || section === "coverage";
const monthLabel = (month: string) => `${month.slice(5)}/${month.slice(0, 4)}`;
const range = (dates: readonly string[]) => `${dates[0]} a ${dates.at(-1)}`;

function modelForSource(source: Source, sector: string, sections: OperationalReportSection[], encOnly: boolean, date?: string) {
  const { workspace, context, dates } = source;
  const available = new Set(context.reportDates);
  return buildOperationalReport(workspace, {
    workspaceId: workspace.id, revision: workspace.revision, month: source.month, format: "pdf", sections, sectors: [sector], date,
  }, { dates: dates.filter(day => available.has(day)), encOnly });
}

function personKey(employee: Person["employee"], workspaceId: string) {
  const registration = employee.registration.trim();
  return registration ? `registration:${registration}` : `${workspaceId}:${employee.id}`;
}

function combineCalendarPerson(first: CalendarPerson, second: CalendarPerson): CalendarPerson {
  const totals = first.totals, later = second.totals;
  return { ...second, cells: [...first.cells, ...second.cells], totals: {
    sundayOff: totals.sundayOff + later.sundayOff, saturdayOff: totals.saturdayOff + later.saturdayOff,
    worked: totals.worked + later.worked, duty: totals.duty + later.duty, unassigned: totals.unassigned + later.unassigned,
    unknownSundays: totals.unknownSundays + later.unknownSundays, unknownSaturdays: totals.unknownSaturdays + later.unknownSaturdays,
    absence: totals.absence + later.absence, holiday: totals.holiday + later.holiday, timedWorkMinutes: totals.timedWorkMinutes + later.timedWorkMinutes,
  } };
}

function combineCycleModels(first: OperationalReportModel, second: OperationalReportModel, dates: string[], encOnly: boolean): OperationalReportModel {
  const people = new Map<string, Person>(), calendar = new Map<string, CalendarPerson>();
  for (const model of [first, second]) {
    const rows = new Map(model.calendar.people.map(row => [row.employeeId, row]));
    for (const person of model.people) {
      const id = personKey(person.employee, model.workspaceId), previous = people.get(id), month = model.options.month;
      const variants = person.proposedVariants.map(variant => ({ ...variant, shiftId: `${month}:${variant.shiftId}`,
        code: variant.code ? `${variant.code} (${monthLabel(month)})` : monthLabel(month) }));
      people.set(id, { ...person, employee: { ...person.employee, id }, cells: [...(previous?.cells ?? []), ...person.cells],
        proposedSchedule: encOnly ? "ENC — Sem horário fixo" : person.proposedSchedule,
        proposedVariants: [...(previous?.proposedVariants ?? []), ...variants] });
      const row = rows.get(person.employee.id);
      if (row) {
        const prior = calendar.get(id), next = { ...row, employeeId: id };
        calendar.set(id, prior ? combineCalendarPerson(prior, next) : next);
      }
    }
  }
  const weeks = new Map<string, string[]>();
  for (const week of [...first.calendar.weeks, ...second.calendar.weeks]) {
    weeks.set(week.start, [...(weeks.get(week.start) ?? []), ...week.dates]);
  }
  const excluded = new Map<string, OperationalReportModel["excluded"][number]>();
  for (const model of [first, second]) for (const row of model.excluded) excluded.set(personKey(row.employee, model.workspaceId), row);
  return { ...first, dates, referencesOnly: first.referencesOnly && second.referencesOnly,
    people: [...people.values()].sort((left, right) => comparePeriodPeople(left.employee, right.employee)),
    excluded: [...excluded.values()],
    operations: { ...first.operations, dates, days: [...first.operations.days, ...second.operations.days] },
    calendar: { people: [...calendar.values()], weeks: [...weeks].map(([start, dates]) => ({ start, dates })), days: [...first.calendar.days, ...second.calendar.days] },
    coverage: null,
  };
}

function availableSectors(sources: readonly Source[], encOnly: boolean) {
  const sectors = new Set<string>();
  for (const { workspace, dates } of sources) {
    const activeDates = new Set(dates);
    const input = operationalEscalaInput(workspace.input);
    for (const person of input.employees) {
      if (dates.some(day => person.activeFrom <= day && (!person.activeUntil || person.activeUntil >= day))
        && (!encOnly || effectiveScheduleMode(person) === "UNTIMED")) sectors.add(person.sector);
    }
    if (!encOnly) for (const demand of input.demands) if (activeDates.has(demand.date)) sectors.add(demand.sector);
  }
  return sectors;
}

export async function exportPeriodOperationalPdf(selection: PeriodReportSelection, options: PeriodOptions, entries: readonly PeriodHolidayWorkHours[] = []): Promise<Uint8Array> {
  const { dates } = selection, { sections, encOnly, date } = options;
  const [first, second] = selection.sources.map(source => ({ ...source, context: operationalReportContext(source.workspace) }));
  const sources = [first, second] as const;
  const dated = sections.filter(section => date && usesDay(section));
  const wholeCycle = sections.filter(section => !dated.includes(section) && section !== "coverage");
  const coverage = sections.includes("coverage") && !date;
  if (encOnly && sections.some(usesDay)) throw new EscalaError(400, "ESCALA_PERIOD_ENC_SECTION", "Selecione seções compatíveis com os colaboradores sem horário fixo.");
  if ((date && !dates.includes(date)) || (!date && reportDateRequired(sections))) {
    throw new EscalaError(400, "ESCALA_PERIOD_REPORT_DATE", "Selecione um dia do período de 21 a 20.");
  }
  const datedSource = date ? sources.find(source => source.dates.includes(date)) : undefined;
  const missingRoster = dated.length && datedSource && !datedSource.context.hasRoster ? datedSource
    : (wholeCycle.some(requiresRoster) || coverage) ? sources.find(source => !source.context.hasRoster) : undefined;
  if (missingRoster) throw new EscalaError(409, "ESCALA_PERIOD_REPORT_NO_ROSTER", `Confira a grade salva de ${monthLabel(missingRoster.month)} para emitir as seções selecionadas.`);
  if (wholeCycle.some(requiresRoster) || coverage) assertPeriodReportDates(selection);
  if (dated.length && date) assertPeriodReportDates(selection, [date]);

  const allSectors = availableSectors(sources, false);
  if (options.sectors.some(sector => !allSectors.has(sector))) throw new EscalaError(400, "ESCALA_PERIOD_REPORT_SECTOR", "Selecione setores presentes no recorte de 21 a 20.");
  const eligible = encOnly ? availableSectors(sources, true) : allSectors;
  const sectors = (options.sectors.length ? options.sectors.filter(sector => eligible.has(sector)) : [...eligible]).sort(compareSectors);
  if (!sectors.length) throw new EscalaError(422, "ESCALA_PERIOD_REPORT_EMPTY", encOnly ? "Nenhum colaborador ENC nos setores selecionados." : "Nenhum setor com dados no período selecionado.");
  const holidayRows = wholeCycle.length ? periodHolidayWorkRows(selection, entries, sectors, encOnly) : [];
  const holidayBySector = new Map<string, typeof holidayRows>();
  for (const row of holidayRows) {
    const list = holidayBySector.get(row.employee.sector);
    if (list) list.push(row);
    else holidayBySector.set(row.employee.sector, [row]);
  }
  const parts = sectors.flatMap(sector => {
    const combined = wholeCycle.length ? [{ sector, model: combineCycleModels(
      modelForSource(first, sector, wholeCycle, encOnly), modelForSource(second, sector, wholeCycle, encOnly), dates, encOnly,
    ), holidayWorkRows: holidayBySector.get(sector) }] : [];
    const coverageParts = coverage ? sources.map(source => ({ sector, sourcePeriod: range(source.dates), model: modelForSource(source, sector, ["coverage"], false) })) : [];
    const dailyModel = dated.length && datedSource ? modelForSource(datedSource, sector, dated, false, date) : undefined;
    if (dailyModel) {
      const peerOrder = new Map([...dailyModel.people].sort((left, right) => comparePeriodPeople(left.employee, right.employee))
        .map((person, position) => [person.employee.id, position]));
      dailyModel.presence.sort((left, right) => (peerOrder.get(left.employeeId) ?? 0) - (peerOrder.get(right.employeeId) ?? 0));
    }
    return [...combined, ...coverageParts, ...(dailyModel ? [{ sector, model: dailyModel }] : [])];
  });
  const [start, ...rest] = parts;
  if (!start) throw new EscalaError(400, "ESCALA_PERIOD_REPORT_SECTIONS", "Selecione pelo menos uma seção para emitir o relatório.");
  return renderOperationalReportPdf([start, ...rest], { period: range(dates), encOnly, sources: sources.map(({ month, workspace, context }) =>
    `${monthLabel(month)}: ${workspace.status === "PUBLISHED" ? "Publicado" : "Rascunho"}, revisão ${workspace.revision}${context.hasRoster ? "" : " (somente referências)"}`).join(" | ") });
}
