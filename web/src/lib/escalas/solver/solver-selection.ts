import { EscalaSolverError } from "./solver-errors";
import type { EscalaInput } from "../types";
import { compareRosterCoverage, isOperationallyReusable, preservesAdmittedDecemberCoverage, selectVerifiedRoster } from "../generation/roster-quality";
import type { validateEscalaProposal } from "../validation/validation";
import { decemberHolidayRestConflict } from "../holidays/holiday-rest";
import { matchesHoursOnlyAssignments } from "../hours/hours-reference";
import { matchesRestOnlyReferences } from "../generation/generation";
import {
  compareCompetingRestConcentration,
  compareCompetingRestPresence,
  competingRestConcentration,
  competingRestCoverageZeros,
  preservesCompetingRestCoverage,
} from "../rest/competing-rest-coverage";

import { manualAssignmentIssues } from "../shift-catalog/manual-override";
import { refineInheritedMonthlyRest } from "../monthly/monthly-rest-refinement";
import { assignmentKey } from "./solver-assignments";
import type { SolverContext } from "./solver-context";
import type { ProcessorResult } from "./solver-result-schema";
import type { SolverTrace } from "./solver-response-checks";

export function selectSolverRoster(
  context: SolverContext,
  {
    result,
    refined,
    trace,
    coverageReferenceAdvisory,
    fallbackRepair,
    locallyRepaired,
  }: {
    result: ProcessorResult;
    refined: EscalaInput;
    trace: SolverTrace;
    coverageReferenceAdvisory: true | undefined;
    fallbackRepair: EscalaInput;
    locallyRepaired: boolean;
  },
) {
  const {
    options,
    parsed,
    admittedDecemberOrigin,
    monthlyHints,
    officialFpre136EmployeeIds,
    implicit,
    restProtection,
    hoursProtection,
    validateProposal,
    monthlyClocks,
    holidayCompatible,
    canReuseRoster,
    holidayRepairRequired,
    reduceConcentration,
    qualityReference,
    seedZeros,
    policy,
    assess,
    repairSpacing,
    balanceSevereRest,
    preserveExcluded,
  } = context;
  trace.stage = "selection-recheck";
  trace.reason = "RECHECK_FAILED";
  trace.details = undefined;
  const candidate = { ...parsed, assignments: result.assignments };
  let retentionReason = "REFERENCE_UNVERIFIED";
  const concentrationImproved =
    !locallyRepaired &&
    reduceConcentration &&
    compareCompetingRestConcentration(competingRestConcentration(refined), competingRestConcentration(candidate)) > 0 &&
    preservesCompetingRestCoverage(competingRestCoverageZeros(refined), competingRestCoverageZeros(candidate)) &&
    canReuseRoster(candidate) &&
    (!policy.protectCoverage || preservesAdmittedDecemberCoverage(assess(candidate)));
  let selected = locallyRepaired
    ? { input: fallbackRepair, retainedReference: false }
    : !concentrationImproved &&
        !coverageReferenceAdvisory &&
        canReuseRoster(refined) &&
        (!admittedDecemberOrigin || preservesAdmittedDecemberCoverage(assess(refined)))
      ? holidayCompatible(candidate)
        ? selectVerifiedRoster(
            refined,
            candidate,
            reason => {
              retentionReason = reason;
            },
            qualityReference,
            policy.coverageMode,
            policy.restSpacing,
            restProtection,
          )
        : { input: refined, retainedReference: true }
      : { input: candidate, retainedReference: false };
  if (!locallyRepaired && policy.restSpacing && seedZeros && !selected.retainedReference) {
    const newZeros = competingRestCoverageZeros(candidate);
    const preservesPresence = preservesAdmittedDecemberCoverage(assess(candidate)) && preservesCompetingRestCoverage(seedZeros, newZeros);
    if (holidayRepairRequired && !preservesPresence) throw decemberHolidayRestConflict();
    if (!preservesPresence || (!holidayRepairRequired && !concentrationImproved && compareCompetingRestPresence(seedZeros, newZeros) <= 0)) {
      retentionReason = "REST_SPACING_NO_GAIN";
      if (!monthlyClocks.accepts(parsed.assignments)) {
        trace.stage = "preservation";
        trace.reason = "PROTECTED_ASSIGNMENT_CHANGED";
        throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
      }
      selected = { input: parsed, retainedReference: true };
    }
  }
  const merit = policy.protectCoverage || coverageReferenceAdvisory || concentrationImproved ? undefined : assess(selected.input);
  if (merit?.comparable && merit.regressed) {
    // Reuse the old assignments only if their effective clocks and every protected record are still usable here.
    const oldShifts = new Map(qualityReference.shifts.map(shift => [shift.id, shift.segments]));
    const currentShifts = new Map(parsed.shifts.map(shift => [shift.id, shift.segments]));
    const oldDays = new Map(qualityReference.assignments.map(day => [`${day.employeeId}\0${day.date}`, day]));
    const sameClocks = qualityReference.assignments
      .filter(day => day.kind === "WORK")
      .every(day => JSON.stringify(oldShifts.get(day.shiftId ?? "")) === JSON.stringify(currentShifts.get(day.shiftId ?? "")));
    const protectedDays = parsed.assignments.filter(
      day => day.locked || implicit.has(assignmentKey(day)) || day.kind === "ABSENCE" || day.kind === "HOLIDAY" || preserveExcluded(day),
    );
    const preservesDays = protectedDays.every(day => {
      const old = oldDays.get(`${day.employeeId}\0${day.date}`);
      return (
        old?.kind === day.kind &&
        old.shiftId === day.shiftId &&
        old.locked === day.locked &&
        old.absenceSource === day.absenceSource &&
        old.absenceReason === day.absenceReason
      );
    });
    const reusable = { ...parsed, assignments: qualityReference.assignments };
    if (
      sameClocks &&
      preservesDays &&
      canReuseRoster(reusable) &&
      !manualAssignmentIssues(reusable, parsed.assignments).length &&
      matchesHoursOnlyAssignments(parsed, reusable, hoursProtection) &&
      matchesRestOnlyReferences(parsed, reusable.assignments, restProtection.lockedDays, officialFpre136EmployeeIds)
    ) {
      selected = selectVerifiedRoster(
        reusable,
        selected.input,
        reason => {
          retentionReason = reason;
        },
        qualityReference,
        undefined,
        false,
        restProtection,
      );
    }
  }
  const repaired = locallyRepaired ? fallbackRepair : repairSpacing(selected.input);
  const repairedSpacing = locallyRepaired || (repaired !== selected.input && holidayCompatible(repaired));
  if (repairedSpacing) {
    selected = { input: repaired, retainedReference: false };
    retentionReason = "ACCEPTED";
  }
  const balanced = balanceSevereRest(selected.input);
  const concentrationRepaired = balanced !== selected.input;
  let balanceUsedAdvisoryPresence = false;
  if (concentrationRepaired) {
    if (policy.restSpacing && !admittedDecemberOrigin && !preservesAdmittedDecemberCoverage(assess(balanced))) {
      policy.restSpacing = false;
      policy.protectCoverage = false;
      policy.coverageMode = undefined;
      balanceUsedAdvisoryPresence = true;
    }
    selected = { input: balanced, retainedReference: false };
    retentionReason = "REST_CONCENTRATION_IMPROVED";
  }
  // A historical preference must not perturb the coverage search. Try a bounded, coverage-neutral
  // exchange only after selecting the provisional roster; an inadmissible exchange is discarded.
  const restPreferences = monthlyHints?.restDays;
  let monthlyValidation: ReturnType<typeof validateEscalaProposal> | undefined;
  if (restPreferences?.size && !policy.protectCoverage && !selected.retainedReference && !options?.signal?.aborted) {
    const before = selected.input;
    const trial = refineInheritedMonthlyRest(before, restPreferences, day => implicit.has(assignmentKey(day)) || preserveExcluded(day), restProtection);
    if (
      trial !== before &&
      holidayCompatible(trial) &&
      monthlyClocks.accepts(trial.assignments) &&
      matchesRestOnlyReferences(parsed, trial.assignments, restProtection.lockedDays, officialFpre136EmployeeIds) &&
      !manualAssignmentIssues(trial, parsed.assignments).length &&
      preservesCompetingRestCoverage(competingRestCoverageZeros(before), competingRestCoverageZeros(trial)) &&
      preservesAdmittedDecemberCoverage(compareRosterCoverage(before, trial, before))
    ) {
      const validation = validateProposal(trial);
      if (isOperationallyReusable(validation)) {
        selected = { input: trial, retainedReference: false };
        monthlyValidation = validation;
        retentionReason = "MONTHLY_REST_PREFERENCE";
      }
    }
  }
  // A selector without a valid incumbent can return the proposal unchanged. It is never proof of feasibility.
  return { selected, retentionReason, concentrationImproved, repairedSpacing, concentrationRepaired, balanceUsedAdvisoryPresence, monthlyValidation };
}

export type SolverSelection = ReturnType<typeof selectSolverRoster>;
