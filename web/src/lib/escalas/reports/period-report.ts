import { holidayLabel } from "../calendar/calendar";
import { addDays, dateRange, monthBounds, operationalDates, visibleDates } from "../dates";
import { isEscalaPlanningParticipant, operationalEscalaInput } from "../roster/eligibility";
import { EscalaError } from "../errors";
import { escalaExportSource, exportEscalaPdf, exportEscalaXlsx, type EscalaExportView, type HolidayWorkReportRow } from "../export/export";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { isHoursReferenceOnly } from "../hours/hours-reference";
import type { HolidayWorkCategory } from "../holidays/holiday-work-hours";
import { mixedWeeklyApplication } from "./mixed-week-report";
import { compareSectors } from "../presentation/order";
import { planningWeekLabel } from "../calendar/planning-calendar";
import type { EscalaExportMode } from "../presentation/presentation";
import { storeClosingLabel } from "../hours/store-hours";
import type { EscalaEmployee, EscalaWorkspace } from "../types";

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
  earlier.dates = dateRange(`${earlier.month}-21`, earlierEnd);
  later.dates = dateRange(`${later.month}-01`, `${later.month}-20`);
  return { sources, dates: [...earlier.dates, ...later.dates] };
}

export function assertPeriodReportDates(selection: PeriodReportSelection, dates = selection.dates) {
  for (const { workspace, month, dates: sourceDates } of selection.sources) {
    const available = new Set(operationalDates(workspace.input));
    const missing = dates.filter(date => sourceDates.includes(date) && !available.has(date));
    if (missing.length)
      throw new EscalaError(
        409,
        "ESCALA_PERIOD_MISSING_DATES",
        `O planejamento ${month} não cobre as datas ${missing.map(displayDay).join(", ")} no recorte salvo.`,
      );
  }
}

const alphabetic = new Intl.Collator("pt-BR", { sensitivity: "base", numeric: true });
const exact = new Intl.Collator("pt-BR", { sensitivity: "variant" });
type ReportEmployee = Pick<EscalaEmployee, "sector" | "name" | "registration" | "id">;

export function comparePeriodPeople(a: ReportEmployee, b: ReportEmployee) {
  return compareSectors(a.sector, b.sector) || alphabetic.compare(a.name, b.name) || exact.compare(a.registration, b.registration) || exact.compare(a.id, b.id);
}

function assertPeriodReportSectors(selection: PeriodReportSelection, sectors: readonly string[]) {
  const available = new Set(
    selection.sources.flatMap(({ workspace }) => {
      const input = operationalEscalaInput(workspace.input);
      return [...input.employees.map(person => person.sector), ...input.demands.map(row => row.sector)];
    }),
  );
  if (sectors.some(sector => !available.has(sector))) {
    throw new EscalaError(400, "ESCALA_PERIOD_INVALID_SECTOR", "Selecione setores dos planejamentos informados.");
  }
}

function describePeriodSources(selection: PeriodReportSelection) {
  return selection.sources
    .map(
      ({ workspace, month }) =>
        `${month.slice(5)}/${month.slice(0, 4)} · ${workspace.status === "PUBLISHED" ? "Publicado" : "Rascunho"} · revisão ${workspace.revision}`,
    )
    .join(" | ");
}

type ReportPerson = EscalaExportView["model"]["people"][number];
type JoinedReportPerson = {
  person: ReportPerson;
  cells: Map<string, ReportPerson["cells"][number]>;
  schedules: Set<string>;
  variants: ReportPerson["proposedVariants"];
  sourceCount: number;
  latestSource: number;
};
type ScheduleOptions = { format: "pdf" | "xlsx"; mode: EscalaExportMode; sectors: readonly string[]; encOnly: boolean };
const personKey = (employee: ReportEmployee) => JSON.stringify([employee.sector, employee.registration.trim()]);
const displayDay = (date: string) => `${date.slice(8)}/${date.slice(5, 7)}`;
const byEmployee = <T extends { employee: ReportEmployee }>(a: T, b: T) => comparePeriodPeople(a.employee, b.employee);

export function isPeriodBindingActive(employee: Pick<EscalaEmployee, "activeFrom" | "activeUntil">, date: string) {
  return date >= employee.activeFrom && (!employee.activeUntil || date <= employee.activeUntil);
}

export function periodHolidayWorkRows(
  selection: PeriodReportSelection,
  entries: readonly PeriodHolidayWorkHours[],
  sectors: readonly string[],
  encOnly: boolean,
): HolidayWorkReportRow[] {
  return selection.sources
    .flatMap(({ workspace, dates }) => {
      const allowedDates = new Set(dates);
      const people = new Map(
        workspace.input.employees
          .filter(person => isEscalaPlanningParticipant(person) && (!sectors.length || sectors.includes(person.sector)))
          .map(person => [person.id, person]),
      );
      return entries.flatMap(entry => {
        const { date, workedMinutes, employeeId, category } = entry;
        const employee = people.get(employeeId);
        if (entry.workspaceId !== workspace.id || !employee || !allowedDates.has(date) || !isPeriodBindingActive(employee, date)) return [];
        const expectedCategory = effectiveScheduleMode(employee) === "UNTIMED" ? "ENC" : "EMPLOYEE";
        return category === expectedCategory && (!encOnly || category === "ENC") ? [{ date, workedMinutes, employee, category }] : [];
      });
    })
    .sort((left, right) => comparePeriodPeople(left.employee, right.employee) || left.date.localeCompare(right.date));
}

function joinPeople(groups: ReportPerson[][], dates: string[]): ReportPerson[] {
  const includedDates = new Set(dates);
  const people = new Map<string, JoinedReportPerson>();
  for (const [sourceIndex, group] of groups.entries())
    for (const person of group) {
      const key = personKey(person.employee);
      const combined: JoinedReportPerson = people.get(key) ?? {
        person,
        cells: new Map(),
        schedules: new Set(),
        variants: [],
        sourceCount: 0,
        latestSource: sourceIndex,
      };
      if (sourceIndex > combined.latestSource || person.employee.activeFrom >= combined.person.employee.activeFrom) {
        combined.person = person;
        combined.latestSource = sourceIndex;
      }
      for (const cell of person.cells) {
        // An inactive snapshot entry must not erase a day from another valid binding.
        if (isPeriodBindingActive(person.employee, cell.date) || !combined.cells.has(cell.date)) combined.cells.set(cell.date, cell);
      }
      // A month without timed work in the cut can fall back to actual shifts from outside it.
      const variants = person.proposedVariants.filter(
        variant => !variant.dates.length || variant.dates.some(date => includedDates.has(date) && isPeriodBindingActive(person.employee, date)),
      );
      if (variants.length === person.proposedVariants.length) combined.schedules.add(person.proposedSchedule);
      else for (const variant of variants) combined.schedules.add(variant.schedule);
      combined.variants.push(...variants);
      combined.sourceCount++;
      people.set(key, combined);
    }
  return [...people.values()]
    .map(({ person, cells, schedules, variants, sourceCount }) => {
      const proposedSchedule = [...schedules].join(" | ") || "Sem trabalho com horário neste período";
      return {
        ...person,
        proposedSchedule,
        proposedVariants: variants,
        workbookProposedSchedule: sourceCount > 1 || variants.length !== person.proposedVariants.length ? proposedSchedule : person.workbookProposedSchedule,
        cells: dates.map(
          date =>
            cells.get(date) ?? {
              date,
              code: "—",
              restCode: "—",
              description: "Fora do recorte aplicável",
              shiftId: undefined,
              schedule: "",
              interval: "",
              daily: "Não apurada",
            },
        ),
      };
    })
    .sort(byEmployee);
}

function applicable(options: ScheduleOptions, dates: string[]) {
  return (employee: EscalaEmployee) =>
    (!options.sectors.length || options.sectors.includes(employee.sector)) &&
    (!options.encOnly || effectiveScheduleMode(employee) === "UNTIMED") &&
    dates.some(date => isPeriodBindingActive(employee, date));
}

export function assertNonOverlappingPeriodBindings(employees: readonly EscalaEmployee[], month: string) {
  const last = new Map<string, EscalaEmployee>();
  for (const employee of [...employees].sort((left, right) => left.activeFrom.localeCompare(right.activeFrom))) {
    if (!employee.registration.trim()) continue;
    const key = personKey(employee);
    const previous = last.get(key);
    if (previous && isPeriodBindingActive(previous, employee.activeFrom)) {
      throw new EscalaError(409, "ESCALA_PERIOD_DUPLICATE_REGISTRATION", `Há vínculos sobrepostos para uma matrícula no mesmo setor do planejamento ${month}.`);
    }
    last.set(key, employee);
  }
}

function buildPeriodSchedule(selection: PeriodReportSelection, options: ScheduleOptions, entries: readonly PeriodHolidayWorkHours[]): EscalaExportView {
  const prepared = selection.sources.map(({ workspace, dates, month }) => {
    const accepts = applicable(options, dates);
    assertNonOverlappingPeriodBindings(operationalEscalaInput(workspace.input).employees.filter(accepts), month);
    const { model, hourly, mixedNotice } = escalaExportSource(workspace, dates, options.format);
    const referenceOnly = isHoursReferenceOnly(workspace.input);
    const dateSet = new Set(dates);
    const simulation = workspace.input.simulation && workspace.input.policy.allowShortMealSimulation ? "Simulação de intervalo reduzido" : "";
    const calendar = [month, planningWeekLabel(workspace.input), storeClosingLabel(workspace.input), model.calendarLabel, simulation, mixedNotice]
      .filter(Boolean)
      .join(" · ");
    const filter = <T extends { employee: EscalaEmployee }>(entries: T[]) => entries.filter(({ employee }) => accepts(employee));
    return {
      model,
      calendar,
      referenceOnly,
      people: filter(model.people),
      restPeople: filter(model.restPeople),
      hoursPeople: filter(model.hoursPeople),
      excluded: filter(model.excluded),
      hourly: filter(hourly).flatMap(row => {
        const workDates = row.dates.filter(date => dateSet.has(date) && isPeriodBindingActive(row.employee, date));
        if (row.dates.length && !workDates.length) return [];
        const active = dates.filter(date => isPeriodBindingActive(row.employee, date));
        const part = `${displayDay(active[0])}–${displayDay(active[active.length - 1])}`;
        const trimmed = workDates.length !== row.dates.length;
        return [
          {
            ...row,
            dates: workDates,
            dateLabel: trimmed ? "" : row.dateLabel,
            application: [
              referenceOnly ? `Referência ${part}` : workDates.length ? workDates.map(displayDay).join(", ") : part,
              trimmed ? mixedWeeklyApplication(workspace.input, row.employee, workDates) : row.application,
            ]
              .filter(Boolean)
              .join(" · "),
          },
        ];
      }),
    };
  });
  if (options.mode !== "hours" && prepared.some(source => source.referenceOnly)) {
    throw new EscalaError(409, "ESCALA_PERIOD_REFERENCES_ONLY", "Um dos planejamentos contém somente referências. Selecione Horários para emitir o relatório.");
  }
  const model = prepared[1].model;
  const referencesOnly = prepared.every(source => source.referenceOnly);
  const people = joinPeople(
    prepared.map(source => source.people),
    selection.dates,
  );
  const restPeople = joinPeople(
    prepared.map(source => source.restPeople),
    selection.dates,
  );
  const hoursPeople = joinPeople(
    prepared.map(source => source.hoursPeople),
    selection.dates,
  );
  const excluded = [...new Map(prepared.flatMap(source => source.excluded).map(row => [personKey(row.employee), row])).values()].sort(byEmployee);
  const hourly = prepared.flatMap(source => source.hourly).sort(byEmployee);
  const holidayWorkRows = periodHolidayWorkRows(selection, entries, options.sectors, options.encOnly);
  const hasRows = (options.mode !== "hours" && restPeople.length) || (options.mode !== "rest" && hourly.length) || excluded.length || holidayWorkRows.length;
  if (!hasRows)
    throw new EscalaError(
      409,
      "ESCALA_PERIOD_EMPTY",
      options.encOnly ? "Nenhum colaborador ENC nos setores selecionados." : "Nenhum colaborador disponível para este relatório nos setores selecionados.",
    );
  const holidays = new Set(selection.sources.flatMap(({ workspace, dates }) => dates.filter(date => holidayLabel(workspace.input, date))));
  return {
    model: {
      ...model,
      people,
      restPeople,
      hoursPeople,
      excluded,
      dates: referencesOnly ? [] : selection.dates,
      period: `${selection.dates[0]} a ${selection.dates.at(-1)}`,
      holidayNotes: prepared.flatMap(source => source.model.holidayNotes),
      calendarLabel: prepared.map(source => source.calendar).join(" | "),
    },
    hourly,
    referencesOnly,
    holidays,
    holidayWorkRows,
    sources: [describePeriodSources(selection), options.encOnly ? "Somente ENC (não subordinado a horário)" : ""].filter(Boolean).join(" | "),
  };
}

export async function renderPeriodSchedule(
  selection: PeriodReportSelection,
  options: ScheduleOptions,
  entries: readonly PeriodHolidayWorkHours[] = [],
): Promise<Uint8Array> {
  assertPeriodReportDates(selection);
  assertPeriodReportSectors(selection, options.sectors);
  const view = buildPeriodSchedule(selection, options, entries);
  const { workspace } = selection.sources[1];
  return options.format === "pdf"
    ? exportEscalaPdf(workspace, options.mode, { view, separateSectors: true, projection: "BASIC_SCHEDULE" })
    : exportEscalaXlsx(workspace, options.mode, undefined, undefined, view);
}
