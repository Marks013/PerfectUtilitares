import { EscalaSolverError } from "./solver-errors";
import type { SolverOptions } from "./solver-transport";
import { escalaInputSchema } from "../schema";
import { workbookHistoryDates, workbookOptionalHistoryDates } from "../dates";
import { isAdministrativeEscalaSector, operationalEscalaInput } from "../roster/eligibility";
import type { EscalaInput } from "../types";
import { inheritedOpenHolidayRestKeys, preservesInheritedOpenHolidayRests, usesSoftMonthlyCarry } from "../monthly/monthly-carry-guard";
import {
  alignPersistedCoverageTarget,
  compareRosterCoverage,
  completeRoster,
  frozenCoverageComparison,
  isReusableRoster,
  preservesAdmittedDecemberCoverage,
  sameCoverageScenario,
  selectVerifiedRoster,
} from "../generation/roster-quality";
import { protectedRestFrom, validateEscalaProposal } from "../validation/validation";
import type { RestProtection } from "../validation/rest-protection";
import { hasBlockingDecemberHolidayRest } from "../holidays/holiday-rest";
import { matchesRestOnlyReferences } from "../generation/generation";
import { preservesWorkbookHistory, savedReducedClocks } from "../generation/generation-references";
import { hasPreparedReducedClock } from "../hours/reduced-clock";
import { logSolverRejection } from "./solver-diagnostics";
import { EscalaError } from "../errors";
import { frozenCoverageService } from "../staffing/coverage-protection";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { isDecember2026Cutover } from "../calendar/planning-calendar";
import {
  competingRestConcentration,
  competingRestCoverageZeros,
  repairCompetingRestCoverage,
  repairConcentratedRestCoverage,
  withCompetingRestWarning,
} from "../rest/competing-rest-coverage";

import { manualAssignmentIssues } from "../shift-catalog/manual-override";
import { inheritedMonthlyClocks } from "../monthly/monthly-carry-clock";
import { requiredMonthlyBoundaryRests } from "../monthly/monthly-boundary-rest";
import type { MonthlySolverHints } from "../monthly/monthly-solver-hints";
import { assignmentKey, type Assignment } from "./solver-assignments";

export type SolveEscalaOptions = SolverOptions & {
  qualityReference?: EscalaInput;
  admittedDecemberOrigin?: EscalaInput;
  preserveImplicitLocks?: boolean;
  onRestSpacingProtected?: () => void;
  monthlyHints?: MonthlySolverHints;
  officialFpre136EmployeeIds?: readonly string[];
};

/** Pending days are permitted in drafts, never in an incumbent used to replace a calculated roster. */
export function verifiedCompleteRoster(input: EscalaInput, restProtection: RestProtection, officialFpre136EmployeeIds?: readonly string[]): boolean {
  return (
    input.assignments.length > 0 &&
    completeRoster(input, false) &&
    isReusableRoster(input, restProtection) &&
    matchesRestOnlyReferences(input, input.assignments, restProtection.lockedDays, officialFpre136EmployeeIds)
  );
}

/** The spacing pass is elective, and can only return to the authenticated current roster. */
function eligibleRestSpacingSeed(
  reference: EscalaInput,
  prepared: EscalaInput,
  restProtection: RestProtection,
  officialFpre136EmployeeIds?: readonly string[],
): boolean {
  if (
    !isDecember2026Cutover(reference) ||
    !isDecember2026Cutover(prepared) ||
    (reference.generationMode ?? "DAYS_AND_HOURS") !== "DAYS_AND_HOURS" ||
    (prepared.generationMode ?? "DAYS_AND_HOURS") !== "DAYS_AND_HOURS" ||
    reference.assignments.length !== prepared.assignments.length ||
    reference.coverageBasis !== prepared.coverageBasis ||
    stableEscalaJson(reference.demands) !== stableEscalaJson(prepared.demands) ||
    alignPersistedCoverageTarget(reference, prepared) === prepared
  )
    return false;
  const days = new Map(reference.assignments.map(day => [assignmentKey(day), day]));
  const originalClocks = new Map(reference.shifts.map(shift => [shift.id, stableEscalaJson(shift.segments)]));
  const clocks = new Map(prepared.shifts.map(shift => [shift.id, stableEscalaJson(shift.segments)]));
  return (
    prepared.assignments.every(
      day =>
        stableEscalaJson(day) === stableEscalaJson(days.get(assignmentKey(day))) &&
        (day.kind !== "WORK" || clocks.get(day.shiftId ?? "") === originalClocks.get(day.shiftId ?? "")),
    ) &&
    completeRoster(prepared) &&
    verifiedCompleteRoster(prepared, restProtection, officialFpre136EmployeeIds) &&
    verifiedCompleteRoster(reference, restProtection, officialFpre136EmployeeIds)
  );
}

/** Proteções, referência e reparos de um único cálculo; nada aqui chama o processador. */
export function createSolverContext(input: EscalaInput, options: SolveEscalaOptions | undefined, started: number) {
  const saved = escalaInputSchema.parse(input);
  const parsed = operationalEscalaInput(saved);
  const administrativeIds = new Set(saved.employees.filter(person => isAdministrativeEscalaSector(person.sector)).map(person => person.id));
  const administrativeDays = saved.assignments.filter(day => administrativeIds.has(day.employeeId));
  const withAdministrativeDays = (days: EscalaInput["assignments"]) => (administrativeDays.length ? [...days, ...administrativeDays] : days);
  // The worker receives only protected coverage bounds, never the private source roster.
  const {
    qualityReference: rawQualityReference,
    admittedDecemberOrigin,
    preserveImplicitLocks,
    onRestSpacingProtected,
    monthlyHints,
    officialFpre136EmployeeIds,
    ...transportOptions
  } = options ?? {};
  const implicit = new Map<string, Assignment>();
  const workbookHistory = workbookHistoryDates(parsed);
  const optionalWorkbookHistory = workbookOptionalHistoryDates(parsed);
  const requiredWorkbookHistory = [...workbookHistory].filter(date => !optionalWorkbookHistory.has(date));
  const historicDays = new Map(parsed.assignments.filter(day => workbookHistory.has(day.date)).map(day => [assignmentKey(day), day]));
  for (const person of parsed.employees) {
    if (person.planningEnabled === false || hasPreparedReducedClock(person)) continue;
    if (
      requiredWorkbookHistory.some(
        date =>
          date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil) && !historicDays.has(assignmentKey({ employeeId: person.id, date })),
      )
    ) {
      throw new EscalaError(
        422,
        "ESCALA_WORKBOOK_HISTORY_REQUIRED",
        "Há dias fora do período da planilha sem registro na grade anterior. Confira o histórico antes de gerar uma proposta para este recorte.",
      );
    }
  }
  const pinMonthlyCarry = !usesSoftMonthlyCarry(parsed);
  const inheritedHolidayRests = inheritedOpenHolidayRestKeys(parsed);
  if (workbookHistory.size || preserveImplicitLocks || inheritedHolidayRests.size || (pinMonthlyCarry && parsed.assignments.some(day => day.monthlyCarry))) {
    const beforePreparation = rawQualityReference ? operationalEscalaInput(escalaInputSchema.parse(rawQualityReference)) : parsed;
    const preparedDays = new Map(parsed.assignments.map(day => [assignmentKey(day), day]));
    for (const day of beforePreparation.assignments) {
      const key = assignmentKey(day);
      const historicalPin = workbookHistory.has(day.date) && day.locked !== true;
      const carryPin = inheritedHolidayRests.has(key) || (pinMonthlyCarry && day.monthlyCarry);
      if ((!historicalPin && !carryPin && (!preserveImplicitLocks || day.locked !== undefined)) || day.kind === "ABSENCE" || day.kind === "HOLIDAY") continue;
      const prepared = preparedDays.get(key);
      if (prepared?.kind !== day.kind || prepared.shiftId !== day.shiftId || prepared.locked !== day.locked) {
        logSolverRejection("preservation", "LOCK_CHANGED");
        throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
      }
      implicit.set(key, prepared);
    }
  }
  const boundaryChanges = new Map<string, Assignment>();
  const newBoundaryDays: Assignment[] = [];
  const requiredRests = requiredMonthlyBoundaryRests(parsed);
  if (requiredRests.length) {
    const days = new Map(parsed.assignments.map(day => [assignmentKey(day), day]));
    for (const rest of requiredRests) {
      const key = assignmentKey(rest),
        savedRest = days.get(key);
      if (savedRest?.locked === true || implicit.has(key)) continue;
      const proposedRest = savedRest?.kind === "OFF" ? savedRest : rest;
      implicit.set(key, proposedRest);
      if (proposedRest !== savedRest) boundaryChanges.set(key, proposedRest);
      if (!savedRest) newBoundaryDays.push(proposedRest);
    }
  }
  const pin = (days: Assignment[]) => (implicit.size ? days.map(day => (implicit.has(assignmentKey(day)) ? { ...day, locked: true } : day)) : days);
  const restore = (day: Assignment): Assignment => {
    const original = implicit.get(assignmentKey(day));
    if (!original) return day;
    if (day.locked !== true || day.kind !== original.kind || day.shiftId !== original.shiftId) {
      throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
    }
    return original;
  };
  // Temporary pins constrain the search. Compare and validate the roster with its persisted lock flags.
  const searchDays = boundaryChanges.size ? parsed.assignments.map(day => boundaryChanges.get(assignmentKey(day)) ?? day) : parsed.assignments;
  const searchInput = implicit.size ? { ...parsed, assignments: pin([...searchDays, ...newBoundaryDays]) } : parsed;
  const restProtection = protectedRestFrom(searchInput);
  const hoursProtection = { officialFpre136EmployeeIds, protectedDays: restProtection.lockedDays };
  const reducedClocks = savedReducedClocks(searchInput);
  const preservesReducedClocks = (assignments: Assignment[]) =>
    !reducedClocks.size || matchesRestOnlyReferences(parsed, assignments, restProtection.lockedDays, officialFpre136EmployeeIds);
  const validateProposal = (proposal: EscalaInput) => validateEscalaProposal(proposal, restProtection);
  const monthlyClocks = inheritedMonthlyClocks(searchInput, rawQualityReference ?? parsed, monthlyHints?.clocks);
  const holidayCompatible = (roster: EscalaInput) => !hasBlockingDecemberHolidayRest(parsed, roster, preserveImplicitLocks);
  const canReuseRoster = (roster: EscalaInput) =>
    preservesWorkbookHistory(parsed, roster.assignments) &&
    preservesInheritedOpenHolidayRests(inheritedHolidayRests, roster.assignments) &&
    monthlyClocks.accepts(roster.assignments) &&
    preservesReducedClocks(roster.assignments) &&
    holidayCompatible(roster) &&
    verifiedCompleteRoster(roster, restProtection, officialFpre136EmployeeIds);
  const holidayRepairRequired = !holidayCompatible(parsed);
  const reduceConcentration = isDecember2026Cutover(parsed) && parsed.generationMode !== "HOURS_ONLY";
  const reference = admittedDecemberOrigin ?? rawQualityReference;
  const qualityReference = reference ? operationalEscalaInput(escalaInputSchema.parse(reference)) : parsed;
  if (
    admittedDecemberOrigin &&
    (!isDecember2026Cutover(parsed) ||
      !isDecember2026Cutover(qualityReference) ||
      !sameCoverageScenario(qualityReference, parsed) ||
      !completeRoster(qualityReference) ||
      parsed.coverageBasis !== qualityReference.coverageBasis ||
      stableEscalaJson(parsed.demands) !== stableEscalaJson(qualityReference.demands))
  ) {
    throw new EscalaError(
      409,
      "ESCALA_CALENDAR_REFERENCE_MISMATCH",
      "A referência de cobertura da origem diverge da proposta de dezembro. Recarregue o planejamento.",
    );
  }
  const seedEligible =
    !admittedDecemberOrigin && rawQualityReference && eligibleRestSpacingSeed(qualityReference, parsed, restProtection, officialFpre136EmployeeIds);
  const seedZeros = seedEligible ? competingRestCoverageZeros(parsed) : undefined;
  const spacingEligible = Boolean(seedZeros?.size);
  const frozenMode = admittedDecemberOrigin ? "DECEMBER_DEMAND" : spacingEligible ? "DECEMBER_PRESENCE_PRIORITY" : undefined;
  const coverageComparison = frozenMode ? frozenCoverageComparison(qualityReference, frozenMode) : undefined;
  const coverageServiceProtection = coverageComparison ? frozenCoverageService(qualityReference, coverageComparison.advisoryEstimateDates) : undefined;
  if (admittedDecemberOrigin && (coverageComparison === null || coverageServiceProtection === null)) {
    throw new EscalaError(
      422,
      "ESCALA_COVERAGE_PROTECTION_LIMIT",
      "Há faixas protegidas demais para comparar com segurança. A grade salva foi mantida. Divida a revisão de cobertura por setor ou período.",
    );
  }
  const restSpacing = Boolean(spacingEligible && coverageComparison && coverageServiceProtection?.days.length && coverageServiceProtection.bands.length);
  const protectCoverage = Boolean(admittedDecemberOrigin) || restSpacing;
  const coverageMode: typeof frozenMode = protectCoverage ? frozenMode : undefined;
  // O processador pode retirar a proteção durante a conferência; as comparações leem o valor vigente.
  const policy = { restSpacing, protectCoverage, coverageMode };
  const assess = (roster: EscalaInput) => compareRosterCoverage(qualityReference, roster, qualityReference, policy.coverageMode);
  const describeSpacing = (message: string, roster: EscalaInput) => {
    const withZeros = policy.restSpacing ? withCompetingRestWarning(message, competingRestCoverageZeros(roster)) : message;
    if (!reduceConcentration) return withZeros;
    const cases = [...competingRestConcentration(roster).values()].filter(cell => cell.role === null).length;
    return cases
      ? `${withZeros} Em ${cases} combinação(ões) de setor e dia aberto, pelo menos 75% da equipe elegível ainda está de folga. Confira a cobertura antes de aplicar.`
      : withZeros;
  };
  const repairSpacing = (base: EscalaInput) =>
    policy.restSpacing
      ? repairCompetingRestCoverage(base, {
          signal: options?.signal,
          pinned: day => Boolean(day.locked || implicit.has(assignmentKey(day))),
          accepts: (incumbent, proposal) =>
            monthlyClocks.accepts(proposal.assignments) &&
            preservesReducedClocks(proposal.assignments) &&
            !manualAssignmentIssues(proposal, parsed.assignments).length &&
            !selectVerifiedRoster(incumbent, proposal, undefined, qualityReference, policy.coverageMode, true, restProtection).retainedReference &&
            preservesAdmittedDecemberCoverage(assess(proposal)),
        })
      : base;
  const balanceSevereRest = (base: EscalaInput) => {
    if (!reduceConcentration || !canReuseRoster(base)) return base;
    const opts = {
      signal: options?.signal,
      pinned: (day: Assignment) => Boolean(day.locked || implicit.has(assignmentKey(day))),
      accepts: (_incumbent: EscalaInput, proposal: EscalaInput) =>
        canReuseRoster(proposal) &&
        !manualAssignmentIssues(proposal, parsed.assignments).length &&
        (!admittedDecemberOrigin || preservesAdmittedDecemberCoverage(assess(proposal))),
    };
    // A saved staffing estimate may rank proposals, but cannot prevent a verified local repair.
    const withPresence = repairCompetingRestCoverage(base, opts);
    return repairConcentratedRestCoverage(withPresence, opts);
  };
  const retained = new Set(parsed.employees.filter(person => person.planningEnabled === false).map(person => person.id));
  const preserveExcluded = (day: Assignment) =>
    retained.has(day.employeeId) && (parsed.generationMode === "HOURS_ONLY" || day.kind === "HOLIDAY" || implicit.has(assignmentKey(day)));
  return {
    started,
    options,
    saved,
    parsed,
    administrativeIds,
    administrativeDays,
    withAdministrativeDays,
    admittedDecemberOrigin,
    preserveImplicitLocks,
    onRestSpacingProtected,
    monthlyHints,
    officialFpre136EmployeeIds,
    transportOptions,
    implicit,
    workbookHistory,
    optionalWorkbookHistory,
    inheritedHolidayRests,
    boundaryChanges,
    newBoundaryDays,
    pin,
    restore,
    searchInput,
    restProtection,
    hoursProtection,
    reducedClocks,
    preservesReducedClocks,
    validateProposal,
    monthlyClocks,
    holidayCompatible,
    canReuseRoster,
    holidayRepairRequired,
    reduceConcentration,
    qualityReference,
    seedZeros,
    frozenMode,
    coverageComparison,
    coverageServiceProtection,
    policy,
    assess,
    describeSpacing,
    repairSpacing,
    balanceSevereRest,
    retained,
    preserveExcluded,
  };
}

export type SolverContext = ReturnType<typeof createSolverContext>;
