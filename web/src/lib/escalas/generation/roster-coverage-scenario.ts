import { dateRange, operationalDates, workbookHistoryDates, workbookOptionalHistoryDates } from "../dates";
import { hasPreparedReducedClock } from "../hours/reduced-clock";
import { preparedShiftSignature } from "./preparation";
import { operationalEscalaInput } from "../roster/eligibility";
import { storeClosingMinutes } from "../hours/store-hours";
import type { EscalaInput } from "../types";
import {
  allowsSingleRestDecemberTransition,
  effectiveSundayLimit,
  effectiveWeeklyMinutes,
  effectiveWorkDayLimit,
  TRANSITION_42_DATE,
} from "../validation/labor-rules";
import { planningWeekStartsOn } from "../calendar/planning-calendar";

/** Compare the same cohort and workload; different contracts are not a quality gain. */
export function sameCoverageScenario(reference: EscalaInput, proposal: EscalaInput): boolean {
  const dates = dateRange(reference.startDate, reference.endDate);
  const cohort = (input: EscalaInput) =>
    input.employees
      .filter(person => person.planningEnabled !== false)
      .map(person =>
        JSON.stringify([
          person.id,
          person.sector,
          person.role,
          person.scheduleMode ?? "TIMED",
          person.activeFrom,
          person.activeUntil,
          person.weeklyHours,
          person.weeklyHoursMode,
          person.simulationDailyMinutes,
          dates.map(date => effectiveWeeklyMinutes(person, date, input)),
        ]),
      )
      .sort();
  return (
    reference.branchCode === proposal.branchCode &&
    reference.timeZone === proposal.timeZone &&
    planningWeekStartsOn(reference) === planningWeekStartsOn(proposal) &&
    reference.scheduleWorkbookLegacyPrefixOmitted === proposal.scheduleWorkbookLegacyPrefixOmitted &&
    reference.startDate === proposal.startDate &&
    reference.endDate === proposal.endDate &&
    reference.defaultWeeklyHours === proposal.defaultWeeklyHours &&
    storeClosingMinutes(reference) === storeClosingMinutes(proposal) &&
    JSON.stringify(operationalDates(reference)) === JSON.stringify(operationalDates(proposal)) &&
    JSON.stringify([...reference.policy.closedDates].sort()) === JSON.stringify([...proposal.policy.closedDates].sort()) &&
    JSON.stringify(cohort(reference)) === JSON.stringify(cohort(proposal))
  );
}

export function completeRoster(input: EscalaInput, requireKnownClocks = true): boolean {
  const assigned = new Set(input.assignments.map(day => `${day.employeeId}\0${day.date}`));
  if (requireKnownClocks && input.employees.some(person => person.planningEnabled !== false && person.scheduleMode === "MISSING")) return false;
  const knownShifts = new Set(input.shifts.map(shift => shift.id));
  if (requireKnownClocks && input.assignments.some(day => day.kind === "WORK" && !knownShifts.has(day.shiftId ?? ""))) return false;
  const optionalHistory = workbookOptionalHistoryDates(input);
  const workbookHistory = workbookHistoryDates(input);
  const dates = dateRange(input.startDate, input.endDate).filter(date => !optionalHistory.has(date));
  return input.employees
    .filter(person => person.planningEnabled !== false)
    .every(person =>
      dates.every(
        date =>
          date < person.activeFrom ||
          Boolean(person.activeUntil && date > person.activeUntil) ||
          assigned.has(`${person.id}\0${date}`) ||
          (hasPreparedReducedClock(person) && (input.generationMode === "HOURS_ONLY" || workbookHistory.has(date))),
      ),
    );
}

export function comparableRoster(reference: EscalaInput, proposal: EscalaInput, requireKnownClocks = true): boolean {
  return sameCoverageScenario(reference, proposal) && completeRoster(reference, requireKnownClocks) && completeRoster(proposal, requireKnownClocks);
}

/** Frozen optimization is allowed only for the exact persisted scenario, not a client comparison proposal. */
export function alignPersistedCoverageTarget(persisted: EscalaInput, prepared: EscalaInput): EscalaInput {
  const before = operationalEscalaInput(persisted),
    after = operationalEscalaInput(prepared);
  if (
    persisted.needsRegeneration ||
    prepared.needsRegeneration ||
    !before.demands.some(demand => demand.estimated) ||
    !before.assignments.length ||
    !sameCoverageScenario(before, after) ||
    !completeRoster(before)
  )
    return prepared;
  if (prepared.scheduleWorkbookDates) {
    const dates = new Set(prepared.scheduleWorkbookDates);
    if (before.demands.some(demand => demand.estimated === true && !dates.has(demand.date))) return prepared;
  }
  const sorted = (values: unknown[]) => values.map(value => JSON.stringify(value)).sort();
  const required = (input: EscalaInput) =>
    sorted(
      input.demands
        .filter(demand => !demand.estimated)
        .map(demand => [demand.id, demand.date, demand.sector, demand.role ?? null, demand.start, demand.end, demand.minimum]),
    );
  const scenario = (input: EscalaInput) => {
    const policy = input.policy,
      shifts = new Map(input.shifts.map(shift => [shift.id, preparedShiftSignature(shift)]));
    const clock = (day: EscalaInput["assignments"][number]) => [day.date, day.kind, day.locked ?? false, shifts.get(day.shiftId ?? "") ?? null];
    const people = input.employees
      .filter(person => person.planningEnabled !== false)
      .map(person => [
        person.id,
        person.offMode,
        [...person.fixedOffDays].sort(),
        person.offPattern,
        person.maxConsecutiveSundays,
        person.sundayRestRule ?? null,
        effectiveSundayLimit(person, input.startDate),
        effectiveSundayLimit(person, input.endDate),
        [...person.preferredOffDays].sort(),
        person.historyKnown,
        person.sourceSchedule?.weekday ?? null,
        person.sourceSchedule?.saturday ?? null,
        sorted((person.manualShiftOverrides ?? []).map(choice => [choice.effectiveFrom, choice.effectiveUntil, choice.markings])),
        sorted(person.history.map(clock)),
        sorted((person.planningHistory ?? []).map(clock)),
        sorted((person.planningFuture ?? []).map(clock)),
      ]);
    return [
      input.generationMode ?? "DAYS_AND_HOURS",
      Boolean(input.simulation),
      [...(input.mixed42Sectors ?? [])].sort(),
      sorted((input.movementPriorities ?? []).map(priority => [priority.startDate, priority.endDate, priority.sector ?? null, priority.level])),
      policy.normativeProfile ?? "CUSTOM",
      policy.weeklyLimit,
      policy.dailyLimitMinutes,
      policy.minInterShiftMinutes,
      policy.minWeeklyRestMinutes,
      policy.minMealMinutes,
      Boolean(policy.allowShortMealSimulation),
      Boolean(policy.limitContinuousWorkBlocks),
      allowsSingleRestDecemberTransition(input, TRANSITION_42_DATE),
      policy.mealIntervalAgreement?.maximumMinutes ?? null,
      effectiveWorkDayLimit(policy),
      policy.holidayRestAllowed,
      [...policy.holidayDates].sort(),
      [...policy.authorizedHolidayDates].sort(),
      [...(policy.paidHolidayDates ?? [])].sort(),
      sorted(people),
      sorted(input.assignments.filter(day => day.locked || day.kind === "ABSENCE" || day.kind === "HOLIDAY").map(day => [day.employeeId, ...clock(day)])),
    ];
  };
  if (JSON.stringify(required(before)) !== JSON.stringify(required(after)) || JSON.stringify(scenario(before)) !== JSON.stringify(scenario(after)))
    return prepared;
  // A historical estimate is not a fresh estimate: keep its original fingerprint, including STALE/MISSING status.
  return { ...prepared, demands: before.demands, coverageBasis: persisted.coverageBasis };
}
