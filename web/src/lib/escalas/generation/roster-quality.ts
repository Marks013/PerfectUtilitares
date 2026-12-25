import { trainingCoverageLookup } from "../training/training-coverage";
import { dayOfWeek } from "../dates";
import { isAdministrativeEscalaSector, operationalEscalaInput } from "../roster/eligibility";
import { currentLeadership } from "../roster/leadership";
import { movementLevel } from "../roster/movement";
import { preservesRestDistribution } from "../rest/rest-quality";
import { regularRestQuality } from "../rest/rest-spacing";
import { storeClosingMinutes } from "../hours/store-hours";
import type { EscalaInput, EscalaValidation } from "../types";
import { protectedRestFrom, validateEscalaProposal } from "../validation/validation";
import type { RestProtection } from "../validation/rest-protection";
import { weekendBalance } from "../rest/weekend-balance";
import { isDecember2026Cutover } from "../calendar/planning-calendar";
import {
  comparisonDates,
  coverageQuality,
  datedDeficitRegression,
  DECEMBER_ADVISORY_DATES,
  protectedDates,
  roleTimeQuality,
  sectorTotals,
  type ComparisonScope,
  type RosterCoverageMode,
  type RosterCoverageRegression,
} from "./roster-coverage-bands";
import { comparableRoster } from "./roster-coverage-scenario";
export {
  coverageQuality,
  decemberEstimatedCoverageNotice,
  firstMandatoryCoverageIncrease,
  frozenCoverageComparison,
  type CoverageComparisonBounds,
  type RosterCoverageMode,
  type RosterCoverageRegression,
} from "./roster-coverage-bands";
export { alignPersistedCoverageTarget, completeRoster, sameCoverageScenario } from "./roster-coverage-scenario";

function improves(before: Map<string, number>, after: Map<string, number>): boolean {
  return [...before].some(([key, value]) => (after.get(key) ?? 0) < value);
}
function noIncrease(before: Map<string, number>, after: Map<string, number>): boolean {
  return [...after].every(([key, value]) => value <= (before.get(key) ?? 0));
}
function leaders(input: EscalaInput) {
  const people = new Map(input.employees.filter(person => person.planningEnabled !== false).map(person => [person.id, person]));
  const present = new Set<string>();
  for (const day of input.assignments) {
    const person = people.get(day.employeeId);
    if (!person || (day.kind !== "WORK" && day.kind !== "DUTY") || day.date < person.activeFrom || (person.activeUntil && day.date > person.activeUntil))
      continue;
    const role = currentLeadership(person);
    if (!role || role.role === "NONE") continue;
    for (const sector of role.sectors) if (movementLevel(input, sector, day.date) === "HIGH") present.add(`${sector}\0${day.date}`);
  }
  return present;
}

/** Soft concentration metric for the first partial December week, not a coverage minimum. */
function decemberOpeningRestExcess(input: EscalaInput, dates: readonly string[]): number {
  if (dates.length < 2) return 0;
  const isTraining = trainingCoverageLookup(input);
  const days = new Set(dates);
  const current = new Map(input.assignments.filter(day => days.has(day.date)).map(day => [`${day.employeeId}\0${day.date}`, day.kind]));
  const groups = new Map<string, string[]>();
  for (const person of input.employees) {
    if (person.planningEnabled === false || !dates.some(date => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil))) continue;
    for (const group of ["all", JSON.stringify([person.sector]), JSON.stringify([person.sector, person.role])]) {
      const ids = groups.get(group);
      if (ids) ids.push(person.id);
      else groups.set(group, [person.id]);
    }
  }
  const seen = new Set<string>();
  let excess = 0;
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    const signature = JSON.stringify(ids.sort());
    if (seen.has(signature)) continue;
    seen.add(signature);
    for (const date of dates) {
      let eligible = 0,
        off = 0;
      for (const id of ids) {
        if (isTraining(id, date)) continue;
        const kind = current.get(`${id}\0${date}`);
        if (kind === "OFF" || kind === "WORK" || kind === "DUTY") eligible++;
        if (kind === "OFF") off++;
      }
      excess += Math.max(0, off - Math.ceil((2 * eligible) / dates.length));
    }
  }
  return excess;
}
function largestIncrease(before: Map<string, number>, after: Map<string, number>) {
  let worst: { key: string; before: number; after: number; delta: number } | undefined;
  for (const [key, value] of after) {
    const previous = before.get(key) ?? 0,
      delta = value - previous;
    if (delta > 0 && (!worst || delta > worst.delta || (delta === worst.delta && key < worst.key))) worst = { key, before: previous, after: value, delta };
  }
  return worst;
}

function roleTimeRegression(worst: NonNullable<ReturnType<typeof largestIncrease>>, metric: RosterCoverageRegression["metric"]): RosterCoverageRegression {
  const [scope, sector, role, start, end] = JSON.parse(worst.key) as [ComparisonScope, string, string | null, number, number];
  const [before, after] = metric === "SERVICE_PERSON_MINUTES" ? [worst.after, worst.before] : [worst.before, worst.after];
  return { scope, sector, ...(role ? { role } : {}), start, end, before, after, delta: after - before, metric };
}

export function compareRosterCoverage(
  rawReference: EscalaInput,
  rawProposal: EscalaInput,
  rawCoverageReference = rawReference,
  mode?: RosterCoverageMode,
): {
  comparable: boolean;
  regressed: boolean;
  improved: boolean;
  reason: RosterSelectionReason;
  regression?: RosterCoverageRegression;
} {
  const reference = operationalEscalaInput(rawReference),
    proposal = operationalEscalaInput(rawProposal);
  const operationalRuler = rawCoverageReference === rawReference ? reference : operationalEscalaInput(rawCoverageReference);
  const result = (reason: RosterSelectionReason, regressed = false, improved = false, comparable = true) => ({ comparable, regressed, improved, reason });
  const reject = (reason: RosterSelectionReason, regression: RosterCoverageRegression) => ({ ...result(reason, true), regression });
  if (!comparableRoster(reference, proposal) || !comparableRoster(operationalRuler, proposal)) return result("REFERENCE_NOT_COMPARABLE", false, false, false);
  // Also applies to already saved cutovers and direct drafts: no estimate-only
  // veto for the first partial block when selecting or reusing a proposal.
  const december = [reference, proposal, operationalRuler].every(isDecember2026Cutover);
  const softEstimates = december && mode === "DECEMBER_PRESENCE_PRIORITY";
  const protectDecemberDemand = december && (mode === "DECEMBER_DEMAND" || softEstimates);
  const coverageReference = softEstimates
    ? { ...operationalRuler, demands: operationalRuler.demands.filter(demand => demand.estimated !== true) }
    : operationalRuler;
  const dates = protectedDates(coverageReference, december ? DECEMBER_ADVISORY_DATES : []);
  const before = coverageQuality({ ...reference, demands: coverageReference.demands }, dates);
  const after = coverageQuality({ ...proposal, demands: coverageReference.demands }, dates);
  const { month, sundays, monthSundays } = comparisonDates(coverageReference);
  let improved = false;
  const scopes: [ComparisonScope, Set<string> | undefined][] = [
    ["HORIZON", undefined],
    ["MONTH", month],
    ["SUNDAYS", sundays],
    ["MONTH_SUNDAYS", monthSundays],
  ];
  for (const [scope, dates] of scopes) {
    const oldTotals = sectorTotals(before.daily, dates),
      newTotals = sectorTotals(after.daily, dates);
    const loss = largestIncrease(oldTotals, newTotals);
    if (loss)
      return reject("SECTOR_COVERAGE", {
        sector: loss.key,
        scope,
        metric: "DEFICIT_PERSON_MINUTES",
        before: loss.before,
        after: loss.after,
        delta: loss.delta,
      });
    improved ||= improves(oldTotals, newTotals);
  }
  const oldClosing = sectorTotals(before.closing),
    newClosing = sectorTotals(after.closing);
  const closingLoss = largestIncrease(oldClosing, newClosing);
  if (closingLoss) {
    const end = storeClosingMinutes(coverageReference);
    return reject("CLOSING_COVERAGE", {
      sector: closingLoss.key,
      scope: "HORIZON",
      start: Math.max(0, end - 60),
      end,
      metric: "CLOSING_DEFICIT_PERSON_MINUTES",
      before: closingLoss.before,
      after: closingLoss.after,
      delta: closingLoss.delta,
    });
  }
  const peakLoss = largestIncrease(before.peaks, after.peaks);
  if (peakLoss)
    return reject("SECTOR_PEAK", {
      sector: peakLoss.key,
      scope: "HORIZON",
      metric: "PEAK_MISSING",
      before: peakLoss.before,
      after: peakLoss.after,
      delta: peakLoss.delta,
    });
  const emptyDay = [...before.present].find(key => !after.present.has(key));
  if (emptyDay) {
    const [date, sector] = emptyDay.split("\0");
    return reject("DAILY_PRESENCE", { date, sector, scope: "HORIZON", metric: "DAILY_PRESENCE", before: 1, after: 0, delta: -1 });
  }
  const [oldRoles, newRoles] = roleTimeQuality(reference, proposal, coverageReference, true, dates);
  const missedRole = largestIncrease(oldRoles.deficit, newRoles.deficit);
  if (missedRole) return reject("ROLE_TIME_COVERAGE", roleTimeRegression(missedRole, "DEFICIT_PERSON_MINUTES"));
  const peakRole = largestIncrease(oldRoles.peak, newRoles.peak);
  if (peakRole) return reject("ROLE_TIME_COVERAGE", roleTimeRegression(peakRole, "PEAK_MISSING"));
  if (december) {
    const datedLoss = datedDeficitRegression(reference, proposal, coverageReference, dates, protectDecemberDemand && !softEstimates);
    if (datedLoss) return reject(datedLoss.role ? "ROLE_TIME_COVERAGE" : "SECTOR_COVERAGE", datedLoss);
  }
  if (protectDecemberDemand) {
    const dayLoss = largestIncrease(before.daily, after.daily);
    if (dayLoss) {
      const [sector, date] = dayLoss.key.split("\0");
      return reject("SECTOR_COVERAGE", {
        sector,
        date,
        scope: "MONTH",
        metric: "DEFICIT_PERSON_MINUTES",
        before: dayLoss.before,
        after: dayLoss.after,
        delta: dayLoss.delta,
      });
    }
  }
  const serviceLoss = largestIncrease(newRoles.service, oldRoles.service);
  if (serviceLoss) return reject("ROLE_TIME_PRESENCE", roleTimeRegression(serviceLoss, "SERVICE_PERSON_MINUTES"));
  improved ||= improves(oldClosing, newClosing) || improves(oldRoles.deficit, newRoles.deficit);
  return result(improved ? "OPERATIONAL_IMPROVEMENT" : "ACCEPTED", false, improved);
}

/** An admitted December ruler is a prerequisite to ranking, not a tradeoff. */
export function preservesAdmittedDecemberCoverage(merit: ReturnType<typeof compareRosterCoverage>): boolean {
  return merit.comparable && !merit.regressed;
}

/** Publication pendings are not all operationally interchangeable: an unresolved meal cannot seed or replace a calculated roster. */
export function isOperationallyReusable(validation: EscalaValidation): boolean {
  return validation.valid && !validation.issues.some(issue => issue.code === "DAY_PENDING" || issue.code === "MEAL_INTERVAL_EXCESSIVE");
}
export function isReusableRoster(input: EscalaInput, restProtection?: RestProtection): boolean {
  return operationalEscalaInput(input).assignments.length > 0 && isOperationallyReusable(validateEscalaProposal(input, restProtection));
}

/** Reject an inferior complete candidate; never assemble unverified sector fragments. */
export type RosterSelectionReason =
  | "REFERENCE_NOT_COMPARABLE"
  | "ROLE_TIME_COVERAGE"
  | "ROLE_TIME_PRESENCE"
  | "REFERENCE_UNVERIFIED"
  | "PROPOSAL_INVALID"
  | "PROTECTED_ASSIGNMENT"
  | "SECTOR_COVERAGE"
  | "SECTOR_PEAK"
  | "CLOSING_COVERAGE"
  | "DAILY_PRESENCE"
  | "PRIORITY_LEADERSHIP"
  | "OPERATIONAL_IMPROVEMENT"
  | "REST_DISTRIBUTION"
  | "REST_WINDOW"
  | "SATURDAY_BALANCE"
  | "SUNDAY_BALANCE"
  | "ACCEPTED";
export function selectVerifiedRoster(
  rawReference: EscalaInput,
  rawProposal: EscalaInput,
  onDecision?: (reason: RosterSelectionReason, regression?: RosterCoverageRegression) => void,
  coverageReference = rawReference,
  mode?: RosterCoverageMode,
  presenceRepair = false,
  restProtection = protectedRestFrom(rawReference),
): { input: EscalaInput; retainedReference: boolean } {
  const decision = (retainedReference: boolean, reason: RosterSelectionReason, regression?: RosterCoverageRegression) => {
    onDecision?.(reason, regression);
    return { input: retainedReference ? rawReference : rawProposal, retainedReference };
  };
  const reference = operationalEscalaInput(rawReference),
    proposal = operationalEscalaInput(rawProposal);
  // First-time generation or an invalid old draft has no verified comparison incumbent.
  if (!isReusableRoster(reference, restProtection)) return decision(false, "REFERENCE_UNVERIFIED");
  if (!isReusableRoster(proposal, restProtection)) return decision(true, "PROPOSAL_INVALID");
  const assignments = new Map(rawProposal.assignments.map(record => [`${record.employeeId}\0${record.date}`, record]));
  const administrativeIds = new Set(rawReference.employees.filter(person => isAdministrativeEscalaSector(person.sector)).map(person => person.id));
  for (const old of rawReference.assignments) {
    const next = assignments.get(`${old.employeeId}\0${old.date}`);
    if (administrativeIds.has(old.employeeId) && (old.kind !== next?.kind || old.shiftId !== next.shiftId || old.locked !== next.locked))
      return decision(true, "PROTECTED_ASSIGNMENT");
    if (
      (old.locked || old.kind === "ABSENCE" || old.kind === "HOLIDAY") &&
      (old.kind !== next?.kind || (old.locked && (old.shiftId !== next.shiftId || !next.locked)))
    )
      return decision(true, "PROTECTED_ASSIGNMENT");
  }
  // A genuinely different current contract cannot restore the previous workload. Unknown historical clocks do not bypass current guards.
  if (!comparableRoster(reference, proposal, false)) return decision(false, "REFERENCE_NOT_COMPARABLE");
  const historicalComparison = compareRosterCoverage(reference, proposal, coverageReference, mode);
  // This fallback selects between current candidates only; it never makes the historical ruler comparable.
  const comparison = historicalComparison.comparable ? historicalComparison : compareRosterCoverage(reference, proposal);
  if (comparison.regressed) return decision(true, comparison.reason, comparison.regression);
  const afterLeaders = leaders(proposal);
  if ([...leaders(reference)].some(key => !afterLeaders.has(key))) return decision(true, "PRIORITY_LEADERSHIP");
  // Long regular-rest windows remain protected even during coverage recovery.
  const beforePeople = new Map(reference.employees.map(person => [person.id, regularRestQuality(reference, person, undefined, restProtection.lockedDays)]));
  if (
    proposal.employees.some(
      person =>
        regularRestQuality(proposal, person, undefined, restProtection.lockedDays).longWindows.length > (beforePeople.get(person.id)?.longWindows.length ?? 0),
    )
  )
    return decision(true, "REST_WINDOW");
  // Mandatory rules (including manual minima, rest, hours and Saturday v2)
  // were independently validated above. Preserve actual daily service and
  // declared peak leadership, but do not turn an estimated zero-gap date or
  // seed fairness into a hard ban on operational recovery in the same sector.
  if (comparison.improved) return decision(false, historicalComparison.comparable ? "OPERATIONAL_IMPROVEMENT" : "REFERENCE_NOT_COMPARABLE");
  // When operational coverage ties, retain the established quality policy.
  if (
    !(presenceRepair && mode === "DECEMBER_PRESENCE_PRIORITY" && isDecember2026Cutover(reference) && isDecember2026Cutover(proposal)) &&
    !preservesRestDistribution(reference, proposal, false, restProtection.lockedDays)
  )
    return decision(true, "REST_DISTRIBUTION");
  for (const weekday of [5, 6] as const) {
    if (
      !noIncrease(
        weekendBalance(reference, weekday, reference.assignments, restProtection),
        weekendBalance(reference, weekday, proposal.assignments, restProtection),
      )
    )
      return decision(true, weekday === 5 ? "SATURDAY_BALANCE" : "SUNDAY_BALANCE");
  }
  if (proposal.generationMode !== "HOURS_ONLY" && isDecember2026Cutover(proposal)) {
    const openDays = DECEMBER_ADVISORY_DATES.filter(
      date => !proposal.policy.closedDates.includes(date) && ((proposal.restRulesVersion ?? 0) < 2 || dayOfWeek(date) !== 5),
    );
    if (decemberOpeningRestExcess(proposal, openDays) > decemberOpeningRestExcess(reference, openDays)) return decision(true, "REST_DISTRIBUTION");
  }
  return decision(false, historicalComparison.comparable ? "ACCEPTED" : "REFERENCE_NOT_COMPARABLE");
}
