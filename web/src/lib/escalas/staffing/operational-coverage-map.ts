import { analyzeCoverage, type CoverageAnalysisSlice } from "./coverage-analysis";
import { buildCoveragePresence } from "./coverage-presence";
import { addDays } from "../dates";
import { applyRestEligibility, isEscalaPlanningParticipant, operationalEscalaInput } from "../roster/eligibility";
import { analyzeOperational } from "./operational-analysis";
import { compareSectors } from "../presentation/order";
import type { EscalaInput, EscalaShift } from "../types";

type CoverageMapWindow = { start: number; end: number; present: number; first: number; later: number; meal: number; paidPause: number };
type CoverageMapSignal = {
  sector: string;
  start: number;
  end: number;
  present: number;
  required: number;
  people: number;
  ruler: "CONFIRMED" | "ESTIMATED";
  roles: string[];
};
export type OperationalCoverageMap = {
  date: string;
  start: number | null;
  end: number | null;
  firstEntry: number | null;
  lastExit: number | null;
  closed: boolean;
  incomplete: boolean;
  staleEstimate: boolean;
  windows: CoverageMapWindow[];
  peak: CoverageMapWindow | null;
  pausePeak: CoverageMapWindow | null;
  lowest: CoverageMapWindow | null;
  critical: CoverageMapSignal | null;
  margin: CoverageMapSignal | null;
  demandPeak: CoverageMapSignal | null;
  sectors: { sector: string; peak: number; critical: CoverageMapSignal | null; margin: CoverageMapSignal | null; incomplete: boolean }[];
  shifts: { label: string; people: number; periods: { start: number; end: number }[]; breaks: { start: number; end: number; paid: boolean }[] }[];
};

const categories = ["first", "later", "meal", "paidPause"] as const;
type Category = (typeof categories)[number];
type TimingBand = { start: number; end: number; category: Category };
export type OperationalClockBand = {
  start: number;
  end: number;
  kind: EscalaShift["segments"][number]["kind"];
  block?: "FIRST" | "LATER";
};
type Event = { category: Category; employeeId: string; delta: 1 | -1 };
const byCategory = <T>(make: () => T) => ({ first: make(), later: make(), meal: make(), paidPause: make() });
const validShift = (shift: EscalaShift) =>
  shift.segments.length > 0 &&
  shift.segments.every(
    segment => Number.isInteger(segment.start) && Number.isInteger(segment.end) && segment.start >= 0 && segment.end <= 2880 && segment.end > segment.start,
  );
const compareClock = <T extends { start: number; end: number }>(a: T, b: T) => a.start - b.start || a.end - b.end;

function projectDay(source: EscalaInput, date: string, selected: ReadonlySet<string>): EscalaInput {
  const input = operationalEscalaInput(source),
    previous = addDays(date, -1);
  const overlapsDay = (entry: { date: string }) => entry.date === previous || entry.date === date;
  return {
    ...input,
    employees: input.employees
      .map(applyRestEligibility)
      .filter(person => selected.has(person.sector) && isEscalaPlanningParticipant(person))
      .map(person => ({
        ...person,
        history: person.history.filter(overlapsDay),
        planningHistory: person.planningHistory?.filter(overlapsDay),
        planningFuture: person.planningFuture?.filter(overlapsDay),
      })),
    demands: input.demands.filter(demand => demand.date === date && selected.has(demand.sector)),
    assignments: input.assignments.filter(overlapsDay),
    shifts: input.shifts.filter(validShift),
  };
}

function clockBands(input: EscalaInput, date: string, selected: ReadonlySet<string>) {
  const shifts = input.shifts.map(shift => {
    const segments = [...shift.segments].sort(compareClock);
    const firstWork = segments.findIndex(segment => segment.kind === "WORK");
    // A paid pause interrupts coverage without starting a new working period.
    const firstInterval = segments.findIndex((segment, position) => position > firstWork && segment.kind === "BREAK");
    return { ...shift, segments, firstInterval };
  });
  const dayRecords = new Map<string, string>();
  for (const person of input.employees)
    for (const row of [...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? [])])
      if (row.date === date) dayRecords.set(row.employeeId, row.kind);
  for (const row of input.assignments) if (row.date === date) dayRecords.set(row.employeeId, row.kind);
  const bands = new Map<string, TimingBand[]>();
  // Reuse the civil-time rules (including midnight spill and protected days). Changing segment tags
  // here only selects distinct clocks for this report; it never changes saved/solver presence.
  for (const category of categories) {
    const index = buildCoveragePresence({
      ...input,
      shifts: shifts.map(({ firstInterval, ...shift }) => ({
        ...shift,
        segments: shift.segments.map((segment, position) => {
          const period =
            segment.kind === "WORK" ? (firstInterval !== -1 && position > firstInterval ? "later" : "first") : segment.kind === "BREAK" ? "meal" : "paidPause";
          return { ...segment, kind: period === category ? "WORK" : "BREAK" };
        }),
      })),
    });
    for (const sector of selected)
      for (const { start, end, employee } of index.get(`${date}\0${sector}`) ?? []) {
        if (dayRecords.get(employee.id) === "DUTY") continue;
        const list = bands.get(employee.id) ?? [];
        list.push({ start, end, category });
        bands.set(employee.id, list);
      }
  }
  return bands;
}

function labeledCoverageBands(bands: ReadonlyMap<string, TimingBand[]>) {
  const labeled = new Map<string, OperationalClockBand[]>();
  for (const [id, ranges] of bands)
    labeled.set(
      id,
      ranges
        .map(
          ({ start, end, category }): OperationalClockBand =>
            category === "first" || category === "later"
              ? { start, end, kind: "WORK", block: category === "first" ? "FIRST" : "LATER" }
              : { start, end, kind: category === "meal" ? "BREAK" : "PAID_BREAK" },
        )
        .sort(compareClock),
    );
  return labeled;
}

function buildWindows(input: EscalaInput, date: string, bands: ReadonlyMap<string, TimingBand[]>) {
  const eventKeys = new Map<number, Event[]>();
  const push = (minute: number, event: Event) => {
    const events = eventKeys.get(minute) ?? [];
    events.push(event);
    eventKeys.set(minute, events);
  };
  let firstEntry: number | null = null,
    lastExit: number | null = null;
  const peakBySector = new Map<string, number>();
  const employeeSector = new Map(input.employees.map(person => [person.id, person.sector]));
  for (const [employeeId, ranges] of bands) {
    if (!employeeSector.has(employeeId)) continue;
    for (const { start, end, category } of ranges) {
      if (category === "first" || category === "later") {
        firstEntry = Math.min(firstEntry ?? start, start);
        lastExit = Math.max(lastExit ?? end, end);
      }
      push(start, { category, employeeId, delta: 1 });
      push(end, { category, employeeId, delta: -1 });
    }
  }
  // Cover reference bands even if nobody works there, but never add 00:00/24:00 artificially.
  if (!input.policy.closedDates.includes(date))
    for (const demand of input.demands)
      if (demand.minimum > 0 && demand.start < demand.end && demand.start >= 0 && demand.end <= 1440) {
        if (!eventKeys.has(demand.start)) eventKeys.set(demand.start, []);
        if (!eventKeys.has(demand.end)) eventKeys.set(demand.end, []);
      }
  const minutes = [...eventKeys.keys()].sort((a, b) => a - b);
  const active = byCategory(() => new Map<string, number>());
  const windows: CoverageMapWindow[] = [];
  for (let i = 0; i < minutes.length - 1; i++) {
    const start = minutes[i],
      end = minutes[i + 1];
    for (const { category, employeeId, delta } of eventKeys.get(start) ?? []) {
      const state = active[category],
        count = (state.get(employeeId) ?? 0) + delta;
      if (count > 0) state.set(employeeId, count);
      else state.delete(employeeId);
    }
    // Deduplicate overlapping/overnight segments. Actual work always takes precedence over pause.
    const presentIds = new Set([...active.first.keys(), ...active.later.keys()]);
    const sectorCount = new Map<string, number>();
    for (const id of presentIds) {
      const sector = employeeSector.get(id);
      if (sector !== undefined) sectorCount.set(sector, (sectorCount.get(sector) ?? 0) + 1);
    }
    for (const [sector, count] of sectorCount) peakBySector.set(sector, Math.max(peakBySector.get(sector) ?? 0, count));
    const next = {
      start,
      end,
      present: presentIds.size,
      first: active.first.size,
      later: presentIds.size - active.first.size,
      meal: [...active.meal.keys()].filter(id => !presentIds.has(id)).length,
      paidPause: [...active.paidPause.keys()].filter(id => !presentIds.has(id) && !active.meal.has(id)).length,
    };
    const previous = windows.at(-1);
    if (previous && previous.present === next.present && categories.every(category => previous[category] === next[category])) previous.end = end;
    else windows.push(next);
  }
  return { windows, firstEntry, lastExit, peakBySector };
}

function signal(
  sector: string,
  slice: CoverageAnalysisSlice,
  ruler: CoverageMapSignal["ruler"],
  kind: "risk" | "margin" | "demand" = "risk",
): CoverageMapSignal | null {
  const reference = ruler === "CONFIRMED" ? slice.confirmed : slice.estimated;
  if (!reference || reference.required <= 0) return null;
  const window = { sector, start: slice.start, end: slice.end, present: slice.presentKnown, required: reference.required, ruler };
  // An incomplete roster can hide a shortage, not an explicitly configured minimum.
  if (kind === "demand") return ruler === "ESTIMATED" && reference.missing === null ? null : { ...window, people: reference.required, roles: [] };
  if (reference.missing === null || (kind === "margin" && reference.missing !== 0)) return null;
  const people = kind === "margin" ? slice.presentKnown - reference.required : reference.missing;
  const roles =
    kind === "risk" ? reference.roles.filter(role => (people > 0 ? (role.missing ?? 0) > 0 : role.present === role.required)).map(role => role.role) : [];
  const atLimit = kind === "risk" && ruler === "CONFIRMED" && people === 0 && (slice.presentKnown === reference.required || roles.length > 0);
  return people > 0 || atLimit ? { ...window, people, roles } : null;
}

function compareSignals(a: CoverageMapSignal, b: CoverageMapSignal) {
  return (
    Number(b.people > 0) - Number(a.people > 0) ||
    Number(a.ruler === "ESTIMATED") - Number(b.ruler === "ESTIMATED") ||
    b.people - a.people ||
    b.end - b.start - (a.end - a.start) ||
    a.start - b.start ||
    compareSectors(a.sector, b.sector)
  );
}

function strongest(values: (CoverageMapSignal | null)[]) {
  let best: CoverageMapSignal | null = null;
  for (const value of values) if (value && (!best || compareSignals(value, best) < 0)) best = value;
  return best;
}

function selectWindow(windows: CoverageMapWindow[], score: (window: CoverageMapWindow) => number) {
  return windows.reduce<CoverageMapWindow | null>(
    (best, window) =>
      !best || score(window) > score(best) || (score(window) === score(best) && window.end - window.start > best.end - best.start) ? window : best,
    null,
  );
}

function prepareCoverageDay(source: EscalaInput, date: string, selected: ReadonlySet<string>) {
  const input = projectDay(source, date, selected);
  const closed = input.policy.closedDates.includes(date);
  const hasReference = input.demands.some(demand => demand.minimum > 0);
  // Compare the full saved input against its own basis before selecting sectors; filtering first would invalidate estimates.
  const coverage = !closed && hasReference ? analyzeCoverage(source, source, { dates: [date], details: true, referenceOrigin: "PERSISTED" }) : null;
  // Roster existence was established on the full saved month. A single empty day of an
  // hours-only roster must remain an empty/partial day, not turn into a reference-only view.
  const daily = analyzeOperational({ ...input, generationMode: "DAYS_AND_HOURS" }, { dates: [date] });
  const scenarios = new Map(coverage?.sectors.map(row => [row.sector, row]));
  return { input, closed, bands: clockBands(input, date, selected), coverage, daily, scenarios };
}

function summarizeCoverageDay(day: ReturnType<typeof prepareCoverageDay>, date: string, sector: string): OperationalCoverageMap {
  const { input, closed, bands, coverage, daily, scenarios } = day;
  const demands = input.demands.filter(demand => demand.sector === sector);
  const employees = input.employees.filter(person => person.sector === sector);
  const { windows, firstEntry, lastExit, peakBySector } = buildWindows({ ...input, employees, demands }, date, bands);
  const days = daily.days.filter(day => day.sector === sector);
  const demandPeaks: CoverageMapSignal[] = [];
  const sectors = days.map(day => {
    const scenario = scenarios.get(day.sector);
    const details = scenario?.details ?? [];
    const demand = strongest(details.flatMap(slice => [signal(day.sector, slice, "CONFIRMED", "demand"), signal(day.sector, slice, "ESTIMATED", "demand")]));
    if (demand) demandPeaks.push(demand);
    return {
      sector: day.sector,
      peak: peakBySector.get(day.sector) ?? 0,
      critical: strongest(details.flatMap(slice => [signal(day.sector, slice, "CONFIRMED"), signal(day.sector, slice, "ESTIMATED")])),
      margin: strongest(details.map(slice => signal(day.sector, slice, "CONFIRMED", "margin"))),
      incomplete: day.status === "PARTIAL" || (scenario?.unknownPersonDays ?? 0) > 0 || scenario?.confirmed?.peakMissing === null,
    };
  });
  const groupCounts = new Map<string, number>();
  for (const day of days)
    for (const group of day.shiftGroups)
      if (group.knownWorkPersonMinutes > 0) {
        groupCounts.set(group.shiftId, (groupCounts.get(group.shiftId) ?? 0) + group.people);
      }
  const shifts = input.shifts
    .filter(shift => groupCounts.has(shift.id))
    .map(shift => ({
      label: shift.name,
      people: groupCounts.get(shift.id) ?? 0,
      periods: shift.segments
        .filter(part => part.kind === "WORK")
        .map(({ start, end }) => ({ start, end }))
        .sort(compareClock),
      breaks: shift.segments
        .filter(part => part.kind !== "WORK")
        .map(({ start, end, kind }) => ({ start, end, paid: kind === "PAID_BREAK" }))
        .sort(compareClock),
    }))
    .sort((a, b) => compareClock(a.periods[0], b.periods[0]) || compareSectors(a.label, b.label));
  return {
    date,
    start: windows[0]?.start ?? null,
    end: windows.at(-1)?.end ?? null,
    firstEntry,
    lastExit,
    closed,
    incomplete: sectors.some(row => row.incomplete),
    staleEstimate: Boolean(
      coverage &&
        demands.some(demand => demand.estimated === true && demand.minimum > 0) &&
        (coverage.basis.status === "MISSING" || coverage.basis.status === "STALE"),
    ),
    windows,
    peak: selectWindow(
      windows.filter(window => window.present > 0),
      window => window.present,
    ),
    pausePeak: selectWindow(
      windows.filter(window => window.meal + window.paidPause > 0),
      window => window.meal + window.paidPause,
    ),
    lowest: selectWindow(windows, window => -window.present),
    critical: strongest(sectors.map(row => row.critical)),
    margin: strongest(sectors.map(row => row.margin)),
    demandPeak: strongest(demandPeaks),
    sectors,
    shifts,
  };
}

/** Evaluate clocks and saved coverage once, then keep presentation and totals scoped to each sector. */
export function buildOperationalCoverageMaps(source: EscalaInput, date: string, sectors: readonly string[]) {
  const day = prepareCoverageDay(source, date, new Set(sectors));
  return {
    maps: sectors.map(sector => ({ sector, map: summarizeCoverageDay(day, date, sector) })),
    bands: labeledCoverageBands(day.bands),
  };
}
