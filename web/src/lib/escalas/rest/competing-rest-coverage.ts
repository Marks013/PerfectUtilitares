import { isEscalaPlanningParticipant } from "../roster/eligibility";
import type { EscalaInput } from "../types";
import { buildCoveragePresence, coverageTimeline } from "../staffing/coverage-presence";
import { dayOfWeek, weekStart } from "../dates";
import { isDecember2026Cutover } from "../calendar/planning-calendar";
import { manualShiftAt } from "../shift-catalog/manual-override";
import { decemberHolidayRestDates, holidayRestDates } from "../holidays/holiday-rest";
import { trainingCoverageLookup } from "../training/training-coverage";

const normalize = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ").toUpperCase();
type CoverageZero = { date: string; sector: string; role: string | null };
type RestCoverageCell = CoverageZero & { eligible: number; off: number };
type CoverageConcentration = RestCoverageCell & { excess: number };
const coverageKey = (date: string, sector: string, role: string | null) => JSON.stringify([date, sector, role]);

function restCoverageCells(input: EscalaInput, closed: ReadonlySet<string>): Map<string, RestCoverageCell> {
  const isTraining = trainingCoverageLookup(input);
  const people = new Map(
    input.employees.filter(isEscalaPlanningParticipant).map(person => [
      person.id,
      {
        ...person,
        sector: normalize(person.sector),
        role: normalize(person.role ?? ""),
      },
    ]),
  );
  const cells = new Map<string, RestCoverageCell>();
  for (const day of input.assignments) {
    if (
      day.date < input.startDate ||
      day.date > input.endDate ||
      closed.has(day.date) ||
      isTraining(day.employeeId, day.date) ||
      (day.kind !== "WORK" && day.kind !== "DUTY" && day.kind !== "OFF")
    )
      continue;
    const person = people.get(day.employeeId);
    if (!person || day.date < person.activeFrom || (person.activeUntil && day.date > person.activeUntil)) continue;
    for (const role of person.role ? [null, person.role] : [null]) {
      const key = coverageKey(day.date, person.sector, role);
      const prior = cells.get(key);
      if (prior) {
        prior.eligible++;
        prior.off += Number(day.kind === "OFF");
      } else cells.set(key, { date: day.date, sector: person.sector, role, eligible: 1, off: Number(day.kind === "OFF") });
    }
  }
  return cells;
}

/** Daily groups only: an employee in another role does not cover a qualified role. */
export function competingRestCoverageZeros(input: EscalaInput): Map<string, CoverageZero> {
  const zeros = new Map<string, CoverageZero>();
  for (const [key, { date, sector, role, eligible, off }] of restCoverageCells(input, new Set(input.policy.closedDates))) {
    if (eligible >= 2 && off === eligible) zeros.set(key, { date, sector, role });
  }
  return zeros;
}

const excessRest = (eligible: number, off: number) => (eligible >= 3 ? Math.max(0, off - Math.ceil((3 * eligible) / 4) + 1) : 0);

function concentrationFromCells(cells: ReadonlyMap<string, RestCoverageCell>): Map<string, CoverageConcentration> {
  const concentrated = new Map<string, CoverageConcentration>();
  for (const [key, cell] of cells) {
    const excess = excessRest(cell.eligible, cell.off);
    if (excess > 0) concentrated.set(key, { ...cell, excess });
  }
  return concentrated;
}

/** Quality signal, not a staffing minimum: at least 75% at rest, among groups of three or more. */
export function competingRestConcentration(input: EscalaInput): Map<string, CoverageConcentration> {
  return concentrationFromCells(restCoverageCells(input, new Set([...input.policy.closedDates, ...holidayRestDates(input)])));
}

/** Positive means fewer excess rests in sectors first, then in roles. */
export function compareCompetingRestConcentration(
  before: ReadonlyMap<string, CoverageConcentration>,
  after: ReadonlyMap<string, CoverageConcentration>,
): number {
  const excess = (cells: ReadonlyMap<string, CoverageConcentration>, atSector: boolean) => {
    let total = 0;
    for (const cell of cells.values()) if ((cell.role === null) === atSector) total += cell.excess;
    return total;
  };
  return excess(before, true) - excess(after, true) || excess(before, false) - excess(after, false);
}

export function preservesCompetingRestCoverage(before: ReadonlyMap<string, CoverageZero>, after: ReadonlyMap<string, CoverageZero>) {
  for (const key of after.keys()) if (!before.has(key)) return false;
  return true;
}

function competingRestSectorCount(zeros: ReadonlyMap<string, CoverageZero>): number {
  let count = 0;
  for (const zero of zeros.values()) if (zero.role === null) count++;
  return count;
}

/** Positive means fewer empty sector/days first, then fewer empty role/days. */
export function compareCompetingRestPresence(before: ReadonlyMap<string, CoverageZero>, after: ReadonlyMap<string, CoverageZero>): number {
  return competingRestSectorCount(before) - competingRestSectorCount(after) || before.size - after.size;
}

export function withCompetingRestWarning(message: string, zeros: ReadonlyMap<string, CoverageZero>): string {
  if (!zeros.size) return message;
  const sectors = competingRestSectorCount(zeros);
  const byDate = [...zeros.values()].sort(
    (a, b) => a.date.localeCompare(b.date) || a.sector.localeCompare(b.sector) || (a.role ?? "").localeCompare(b.role ?? ""),
  );
  const examples = byDate
    .slice(0, 3)
    .map(({ date, sector, role }) => `${date.slice(8, 10)}/${date.slice(5, 7)}: ${sector}${role ? ` / ${role}` : " (setor inteiro)"}`)
    .join("; ");
  return `${message} Todos os elegíveis ainda estão de folga em ${sectors} combinações de setor e dia (setor inteiro) e ${zeros.size - sectors} de cargo, setor e dia. Exemplos: ${examples}.`;
}

type Day = EscalaInput["assignments"][number];
type Person = EscalaInput["employees"][number];
type Swap = { person: Person; off: Day; work: Day; emptySector: boolean; weight: number; donorRestRatio: number };
type RepairOptions = {
  signal?: AbortSignal;
  pinned: (day: Day) => boolean;
  accepts: (incumbent: EscalaInput, proposal: EscalaInput) => boolean;
};

/** Bounded in-memory repair. The caller still decides coverage and roster validity. */
export function repairCompetingRestCoverage(seed: EscalaInput, options: RepairOptions): EscalaInput {
  if (!isDecember2026Cutover(seed)) return seed;
  return repairRestCoverage(seed, options, false);
}

export function repairConcentratedRestCoverage(seed: EscalaInput, options: RepairOptions): EscalaInput {
  if (seed.generationMode === "HOURS_ONLY") return seed;
  return repairRestCoverage(seed, options, true);
}

function repairRestCoverage(seed: EscalaInput, options: RepairOptions, rebalance: boolean): EscalaInput {
  const isTraining = trainingCoverageLookup(seed);
  const deadline = performance.now() + 1800;
  const stopped = () => options.signal?.aborted || performance.now() >= deadline;
  const closed = new Set(rebalance ? [...seed.policy.closedDates, ...holidayRestDates(seed)] : seed.policy.closedDates);
  const protectedRestDates = decemberHolidayRestDates(seed);
  const closingWeek = weekStart(seed.endDate, seed);
  const isClosingWeek = (date: string) => date >= closingWeek;
  let current = seed;
  let proposals = 0;
  let comparisons = 0;
  for (let round = 0; round < (rebalance ? 12 : 3) && !stopped(); round++) {
    const zeros = competingRestCoverageZeros(current);
    const cells = rebalance ? restCoverageCells(current, closed) : undefined;
    const concentration = cells ? concentrationFromCells(cells) : undefined;
    if (rebalance ? !concentration?.size : !zeros.size) break;
    const zeroCounts = new Map<string, number>();
    for (const { date } of zeros.values()) zeroCounts.set(date, (zeroCounts.get(date) ?? 0) + 1);
    const daysByPerson = new Map<string, Day[]>();
    const positions = new Map<Day, number>();
    current.assignments.forEach((day, index) => {
      positions.set(day, index);
      const days = daysByPerson.get(day.employeeId);
      if (days) days.push(day);
      else daysByPerson.set(day.employeeId, [day]);
    });
    const swaps: Swap[] = [];
    for (const person of current.employees) {
      if (stopped()) break;
      if (!isEscalaPlanningParticipant(person) || person.offMode !== "VARIABLE" || person.offPattern !== "ANY") continue;
      const dates = daysByPerson.get(person.id) ?? [];
      const sector = normalize(person.sector),
        role = normalize(person.role ?? "");
      const days = dates.filter(
        day =>
          day.date >= person.activeFrom &&
          (!person.activeUntil || day.date <= person.activeUntil) &&
          !closed.has(day.date) &&
          !person.fixedOffDays.includes(dayOfWeek(day.date)) &&
          !isTraining(person.id, day.date) &&
          !options.pinned(day) &&
          !manualShiftAt(person, day.date),
      );
      const donors = days.filter(day => (day.kind === "WORK" || day.kind === "DUTY") && !protectedRestDates.has(day.date));
      for (const off of days) {
        if (off.kind !== "OFF") continue;
        const sectorKey = coverageKey(off.date, sector, null),
          roleKey = coverageKey(off.date, sector, role);
        const emptySector = zeros.has(sectorKey);
        const emptyRole = role !== "" && zeros.has(roleKey);
        const sectorExcess = concentration?.get(sectorKey)?.excess ?? 0;
        const roleExcess = concentration?.get(roleKey)?.excess ?? 0;
        if (rebalance ? sectorExcess + roleExcess === 0 : !emptySector && !emptyRole) continue;
        const week = weekStart(off.date, current);
        const weight = rebalance ? 2 * sectorExcess + roleExcess : (zeroCounts.get(off.date) ?? 0);
        for (const work of donors) {
          if (weekStart(work.date, current) !== week) continue;
          const donorSector = cells?.get(coverageKey(work.date, sector, null));
          const donorRole = cells?.get(coverageKey(work.date, sector, role));
          const donorGroups = [donorSector, donorRole].filter(group => group !== undefined);
          // A move must not create or deepen concentration on the donor date.
          if (donorGroups.some(group => excessRest(group.eligible, group.off + 1) > 0)) continue;
          const donorRestRatio = Math.max(0, ...donorGroups.map(group => group.off / group.eligible));
          swaps.push({ person, off, work, emptySector, weight, donorRestRatio });
        }
      }
    }
    swaps.sort(
      (a, b) =>
        Number(b.emptySector) - Number(a.emptySector) ||
        (rebalance ? b.weight - a.weight : Number(isClosingWeek(b.off.date)) - Number(isClosingWeek(a.off.date))) ||
        b.weight - a.weight ||
        a.donorRestRatio - b.donorRestRatio ||
        b.off.date.localeCompare(a.off.date) ||
        a.work.date.localeCompare(b.work.date),
    );
    if (!swaps.length || stopped()) break;
    const presence = current.demands.some(demand => demand.estimated !== true && demand.minimum > 0) ? buildCoveragePresence(current) : undefined;
    const timelines = new Map<string, ReturnType<typeof coverageTimeline>>();
    const demandByRole = new Map<string, EscalaInput["demands"]>();
    for (const demand of current.demands) {
      if (!demand.role || demand.estimated === true || demand.minimum <= 0) continue;
      const key = JSON.stringify([demand.sector, demand.date, demand.role]);
      const list = demandByRole.get(key);
      if (list) list.push(demand);
      else demandByRole.set(key, [demand]);
    }
    const comparedSectors = new Map<string, number>();
    let improved = false;
    for (const { person, off, work } of swaps.slice(0, 1200)) {
      if (stopped() || proposals >= 72 || comparisons >= (rebalance ? 24 : 12)) break;
      const compared = comparedSectors.get(person.sector) ?? 0;
      if (compared >= 3) continue;
      const key = JSON.stringify([person.sector, work.date]);
      let timeline = timelines.get(key);
      if (!timeline && presence) {
        timeline = coverageTimeline(current, work.date, person.sector, presence);
        timelines.set(key, timeline);
      }
      // Cheap donor filter before constructing or validating an alternative.
      const roleNeeds = demandByRole.get(JSON.stringify([person.sector, work.date, person.role])) ?? [];
      if (
        timeline?.some(
          slice =>
            slice.people.some(present => present.id === person.id) &&
            (slice.present <= slice.minimum ||
              roleNeeds.some(
                demand =>
                  demand.start <= slice.start &&
                  demand.end >= slice.end &&
                  slice.people.filter(present => present.role === person.role).length <= demand.minimum,
              )),
        )
      )
        continue;
      const { shiftId, ...formerWork } = work;
      const nextOff = { ...formerWork, kind: "OFF" as const };
      const nextWork = { ...off, kind: work.kind, ...(shiftId ? { shiftId } : {}) };
      const assignments = current.assignments.slice();
      const oldOff = positions.get(off),
        oldWork = positions.get(work);
      if (oldOff === undefined || oldWork === undefined) continue;
      assignments[oldOff] = nextWork;
      assignments[oldWork] = nextOff;
      const proposal = { ...current, assignments };
      proposals++;
      const nextZeros = competingRestCoverageZeros(proposal);
      if (!preservesCompetingRestCoverage(zeros, nextZeros) || stopped()) continue;
      if (
        concentration
          ? compareCompetingRestConcentration(concentration, concentrationFromCells(restCoverageCells(proposal, closed))) <= 0
          : compareCompetingRestPresence(zeros, nextZeros) <= 0
      )
        continue;
      comparisons++;
      comparedSectors.set(person.sector, compared + 1);
      // The deadline prevents new comparisons, not adoption of an already verified result.
      if (!options.accepts(current, proposal) || options.signal?.aborted) continue;
      current = proposal;
      improved = true;
      break;
    }
    if (!improved) break;
  }
  return current;
}
