import { buildCoveragePresence, coverageAt, sectorCoverageGaps, type SectorCoverageGap } from "../staffing/coverage-presence";
import { coverageServiceScopes, type CoverageServiceScope } from "../staffing/coverage-protection";
import { dateRange, dayOfWeek, operationalDates } from "../dates";
import { operationalEscalaInput } from "../roster/eligibility";
import { storeClosingMinutes } from "../hours/store-hours";
import type { EscalaInput } from "../types";
import { isDecember2026Cutover } from "../calendar/planning-calendar";
import { comparableRoster } from "./roster-coverage-scenario";

function missing(gap: SectorCoverageGap): number {
  const roles = new Map<string, number>();
  for (const role of gap.roles) roles.set(role.role, Math.max(roles.get(role.role) ?? 0, role.minimum - role.present, 0));
  return Math.max(
    0,
    gap.minimum - gap.present,
    [...roles.values()].reduce((sum, count) => sum + count, 0),
  );
}

/** Exact report semantics, but across the complete technical horizon. */
export function coverageQuality(input: EscalaInput, dates = dateRange(input.startDate, input.endDate)) {
  const presence = buildCoveragePresence(input),
    daily = new Map<string, number>(),
    closing = new Map<string, number>();
  const peaks = new Map<string, number>();
  const end = storeClosingMinutes(input),
    scope = new Set(dates);
  for (const gap of sectorCoverageGaps(input, presence, dates)) {
    const key = `${gap.sector}\0${gap.date}`,
      count = missing(gap);
    peaks.set(gap.sector, Math.max(peaks.get(gap.sector) ?? 0, count));
    daily.set(key, (daily.get(key) ?? 0) + count * (gap.end - gap.start));
    closing.set(key, (closing.get(key) ?? 0) + count * Math.max(0, Math.min(end, gap.end) - Math.max(end - 60, gap.start)));
  }
  return {
    daily,
    closing,
    peaks,
    present: new Set(
      [...presence.keys()].filter(key => {
        return scope.has(key.slice(0, key.indexOf("\0")));
      }),
    ),
  };
}

/** Dates may rotate inside each protected scope; role and clock dimensions remain distinct. */
export function sectorTotals(values: Map<string, number>, dates?: Set<string>): Map<string, number> {
  const totals = new Map<string, number>();
  for (const [key, value] of values) {
    if (dates && !dates.has(key.slice(key.lastIndexOf("\0") + 1))) continue;
    const sector = key.slice(0, key.lastIndexOf("\0"));
    totals.set(sector, (totals.get(sector) ?? 0) + value);
  }
  return totals;
}

/** Exact civil boundaries shared by both candidates. Dates rotate inside each scope, not across roles or clocks. */
export function roleTimeQuality(
  reference: EscalaInput,
  proposal: EscalaInput,
  coverageReference: EscalaInput,
  includeService = true,
  dates = dateRange(coverageReference.startDate, coverageReference.endDate),
) {
  const visible = new Set(operationalDates(coverageReference));
  const byDate = new Map(dates.map(date => [date, coverageServiceScopes(date, visible)]));
  const inputs = (includeService ? [reference, proposal] : [reference]).map(input => ({ ...input, demands: coverageReference.demands }));
  const presences = inputs.map(input => buildCoveragePresence(input));
  const gaps = inputs.map((input, index) => sectorCoverageGaps(input, presences[index], dates));
  const boundaries = new Map<string, Set<number>>();
  const add = (sector: string, start: number, end: number) => {
    const points = boundaries.get(sector) ?? new Set<number>();
    points.add(start);
    points.add(end);
    boundaries.set(sector, points);
  };
  for (const demand of coverageReference.demands) if (byDate.has(demand.date)) add(demand.sector, demand.start, demand.end);
  for (const presence of presences)
    for (const [key, intervals] of presence) {
      const date = key.slice(0, key.indexOf("\0"));
      if (!byDate.has(date)) continue;
      for (const interval of intervals) add(interval.employee.sector, interval.start, interval.end);
    }
  const closing = storeClosingMinutes(coverageReference);
  const bands = new Map(
    [...boundaries].map(([sector, points]) => {
      points.add(Math.max(0, closing - 60));
      points.add(closing);
      return [sector, [...points].sort((a, b) => a - b)] as const;
    }),
  );
  return inputs.map((_, index) => {
    const deficit = new Map<string, number>(),
      peak = new Map<string, number>(),
      service = new Map<string, number>();
    const sum = (values: Map<string, number>, key: string, value: number) => values.set(key, (values.get(key) ?? 0) + value);
    for (const gap of gaps[index]) {
      const points = bands.get(gap.sector) ?? [];
      const roles = new Map<string | null, number>([[null, missing(gap)]]);
      for (const role of gap.roles) roles.set(role.role, Math.max(roles.get(role.role) ?? 0, role.minimum - role.present, 0));
      for (let point = 0; point < points.length - 1; point++) {
        const start = points[point],
          end = points[point + 1];
        if (start < gap.start || end > gap.end) continue;
        for (const scope of byDate.get(gap.date) ?? [])
          for (const [role, count] of roles) {
            const key = JSON.stringify([scope, gap.sector, role, start, end]);
            sum(deficit, key, count * (end - start));
            peak.set(key, Math.max(peak.get(key) ?? 0, count));
          }
      }
    }
    // Actual service is a fact even when a reference is absent or explicitly zero; it is not a fabricated minimum.
    if (!includeService) return { deficit, peak, service };
    for (const [key] of presences[index]) {
      const split = key.indexOf("\0"),
        date = key.slice(0, split),
        sector = key.slice(split + 1);
      if (!byDate.has(date)) continue;
      const points = bands.get(sector) ?? [];
      for (let point = 0; point < points.length - 1; point++) {
        const start = points[point],
          end = points[point + 1];
        const roles = new Map<string, number>();
        for (const person of coverageAt(presences[index], date, sector, start)) roles.set(person.role, (roles.get(person.role) ?? 0) + 1);
        for (const scope of byDate.get(date) ?? [])
          for (const [role, count] of roles) sum(service, JSON.stringify([scope, sector, role, start, end]), count * (end - start));
      }
    }
    return { deficit, peak, service };
  });
}

export type ComparisonScope = CoverageServiceScope;

type CoverageComparisonSector = {
  sector: string;
  horizon: number;
  month: number;
  sundays: number;
  monthSundays: number;
  closing: number;
  peak: number;
};
type CoverageComparisonBand = {
  scope: ComparisonScope;
  sector: string;
  role: string | null;
  start: number;
  end: number;
  maximum: number;
  peak: number;
};
export type DatedDeficitBand = Omit<CoverageComparisonBand, "scope" | "peak"> & { date: string };
export type CoverageComparisonBounds = {
  sectors: CoverageComparisonSector[];
  bands: CoverageComparisonBand[];
  dailyBands?: DatedDeficitBand[];
  advisoryEstimateDates?: string[];
};

export const DECEMBER_ADVISORY_DATES = dateRange("2026-12-01", "2026-12-05");

export function protectedDates(input: EscalaInput, advisoryDates: readonly string[]) {
  return dateRange(input.startDate, input.endDate).filter(date => !advisoryDates.includes(date));
}

/** Store positive headcount gaps; absence of a band means zero allowable deficit. */
function datedDeficitBands(input: EscalaInput, ruler: EscalaInput, estimated: boolean, dates = dateRange(ruler.startDate, ruler.endDate)) {
  const demands = ruler.demands.filter(demand => (demand.estimated === true) === estimated);
  const groups = new Map<string, DatedDeficitBand[]>();
  if (!demands.length) return groups;
  for (const gap of sectorCoverageGaps({ ...input, demands }, undefined, dates)) {
    const counts = new Map<string | null, number>([[null, missing(gap)]]);
    for (const role of gap.roles) counts.set(role.role, Math.max(counts.get(role.role) ?? 0, role.minimum - role.present));
    for (const [role, maximum] of counts) {
      if (maximum <= 0) continue;
      const key = JSON.stringify([gap.date, gap.sector, role]);
      const group = groups.get(key) ?? [];
      const last = group.at(-1);
      if (last?.end === gap.start && last.maximum === maximum) last.end = gap.end;
      else group.push({ date: gap.date, sector: gap.sector, role, start: gap.start, end: gap.end, maximum });
      groups.set(key, group);
    }
  }
  return groups;
}

export function datedDeficitRegression(
  reference: EscalaInput,
  proposal: EscalaInput,
  ruler: EscalaInput,
  estimateDates: string[],
  protectEstimates: boolean,
): RosterCoverageRegression | undefined {
  for (const estimated of protectEstimates ? [false, true] : [false]) {
    const dates = estimated ? estimateDates : undefined;
    const increase = datedDeficitIncreases(datedDeficitBands(reference, ruler, estimated, dates), datedDeficitBands(proposal, ruler, estimated, dates)).next()
      .value;
    if (!increase) continue;
    const { date, sector, role, start, end, before, after } = increase;
    const duration = end - start;
    return {
      date,
      sector,
      ...(role ? { role } : {}),
      scope: "MONTH",
      start,
      end,
      before: before * duration,
      after: after * duration,
      delta: (after - before) * duration,
      metric: "DEFICIT_PERSON_MINUTES",
    };
  }
  return undefined;
}

function* datedDeficitIncreases(before: Map<string, DatedDeficitBand[]>, after: Map<string, DatedDeficitBand[]>) {
  for (const [key, proposalBands] of after) {
    const referenceBands = before.get(key) ?? [];
    // Reports prioritize empty bands. The comparison cursor needs chronological order.
    referenceBands.sort((a, b) => a.start - b.start);
    proposalBands.sort((a, b) => a.start - b.start);
    let position = 0;
    for (const band of proposalBands) {
      let start = band.start;
      while (start < band.end) {
        while (position < referenceBands.length && referenceBands[position].end <= start) position++;
        const old = referenceBands[position];
        const matched = old && old.start <= start;
        const maximum = matched ? old.maximum : 0;
        const end = Math.min(band.end, matched ? old.end : (old?.start ?? band.end));
        if (band.maximum > maximum) yield { date: band.date, sector: band.sector, role: band.role, start, end, before: maximum, after: band.maximum };
        start = end;
      }
    }
  }
}

/** Clock edits compare each mandatory band, including later gaps omitted from the review summary. */
export function firstMandatoryCoverageIncrease(before: EscalaInput, after: EscalaInput) {
  const dates = before.scheduleWorkbookDates;
  return datedDeficitIncreases(datedDeficitBands(before, before, false, dates), datedDeficitBands(after, before, false, dates)).next().value;
}

/** This explicit notice does not change the estimate source, findings, or publication gates. */
export function decemberEstimatedCoverageNotice(reference: EscalaInput, proposal: EscalaInput): string | undefined {
  if (!isDecember2026Cutover(reference) || !isDecember2026Cutover(proposal) || !comparableRoster(reference, proposal)) return undefined;
  const label = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  const examples: string[] = [];
  for (const { date, sector, role, start, end, before, after } of datedDeficitIncreases(
    datedDeficitBands(reference, reference, true),
    datedDeficitBands(proposal, reference, true),
  )) {
    const delta = after - before;
    examples.push(
      `${date.slice(8, 10)}/${date.slice(5, 7)} ${label(start)}–${label(end)}, ${sector}${role ? ` / ${role}` : ""} (+${delta} ${delta === 1 ? "pessoa" : "pessoas"} de desfalque estimado)`,
    );
    if (examples.length === 3) break;
  }
  return examples.length ? `Aviso de cobertura estimada (não é mínimo obrigatório): ${examples.join("; ")}.` : undefined;
}

export function comparisonDates(input: EscalaInput) {
  const month = new Set(operationalDates(input));
  const sundays = new Set(dateRange(input.startDate, input.endDate).filter(day => dayOfWeek(day) === 6));
  const monthSundays = new Set([...sundays].filter(day => month.has(day)));
  return { month, sundays, monthSundays };
}

/** Saved deficit ceilings share the verifier's scope and band semantics. Omitted ceilings are zero. */
export function frozenCoverageComparison(rawReference: EscalaInput, mode?: RosterCoverageMode): CoverageComparisonBounds | null {
  const operational = operationalEscalaInput(rawReference);
  const softEstimates = mode === "DECEMBER_PRESENCE_PRIORITY" && isDecember2026Cutover(operational);
  const reference = softEstimates ? { ...operational, demands: operational.demands.filter(demand => demand.estimated !== true) } : operational;
  // Only a server-admitted origin supplies bounds to the worker with this exception.
  const advisoryEstimateDates = (mode === "DECEMBER_DEMAND" || softEstimates) && isDecember2026Cutover(reference) ? [...DECEMBER_ADVISORY_DATES] : undefined;
  const dates = protectedDates(reference, advisoryEstimateDates ?? []);
  const { month, sundays, monthSundays } = comparisonDates(reference);
  const saved = coverageQuality(reference, dates);
  const coverage = sectorTotals(saved.daily),
    visible = sectorTotals(saved.daily, month);
  const sunday = sectorTotals(saved.daily, sundays),
    visibleSunday = sectorTotals(saved.daily, monthSundays);
  const closing = sectorTotals(saved.closing);
  const sectors = [...coverage].map(([sector, horizon]) => ({
    sector,
    horizon,
    month: visible.get(sector) ?? 0,
    sundays: sunday.get(sector) ?? 0,
    monthSundays: visibleSunday.get(sector) ?? 0,
    closing: closing.get(sector) ?? 0,
    peak: saved.peaks.get(sector) ?? 0,
  }));
  const [{ deficit, peak }] = roleTimeQuality(reference, reference, reference, false, dates);
  const bands: CoverageComparisonBand[] = [];
  for (const [key, value] of deficit) {
    if (!value) continue;
    const [scope, sector, role, start, end] = JSON.parse(key) as [ComparisonScope, string, string | null, number, number];
    bands.push({ scope, sector, role, start, end, maximum: value / (end - start), peak: peak.get(key) ?? 0 });
    if (bands.length > 12_000) return null;
  }
  const dailyBands = advisoryEstimateDates ? [...datedDeficitBands(reference, reference, true, dates).values()].flat() : undefined;
  return sectors.length <= 250 && (dailyBands?.length ?? 0) <= 12_000
    ? { sectors, bands, ...(advisoryEstimateDates ? { advisoryEstimateDates, dailyBands } : {}) }
    : null;
}

export type RosterCoverageRegression = {
  sector: string;
  scope: ComparisonScope;
  before: number;
  after: number;
  delta: number;
  metric: "DEFICIT_PERSON_MINUTES" | "CLOSING_DEFICIT_PERSON_MINUTES" | "PEAK_MISSING" | "DAILY_PRESENCE" | "SERVICE_PERSON_MINUTES";
  date?: string;
  start?: number;
  end?: number;
  role?: string;
};

/** Merit can be measured on an invalid old roster without ever returning it as a usable solution. */
export type RosterCoverageMode = "DECEMBER_DEMAND" | "DECEMBER_PRESENCE_PRIORITY";
