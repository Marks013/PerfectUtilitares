import { z } from "zod";
import { EscalaSolverError } from "./solver-errors";
import { requestSolver, type SolverOptions } from "./solver-transport";
export { EscalaSolverError } from "./solver-errors";
import { escalaInputSchema } from "../schema";
import { dateRange, workbookHistoryDates, workbookOptionalHistoryDates } from "../dates";
import { isAdministrativeEscalaSector, operationalEscalaInput } from "../eligibility";
import type { EscalaInput, EscalaSolveResult } from "../types";
import { refineRoster } from "../generation/roster-refinement";
import { inheritedOpenHolidayRestKeys, preservesInheritedOpenHolidayRests, retainMonthlyCarry, usesSoftMonthlyCarry } from "../monthly/monthly-carry-guard";
import { restPairSummary } from "../rest/rest-quality";
import {
  alignPersistedCoverageTarget,
  compareRosterCoverage,
  completeRoster,
  frozenCoverageComparison,
  isOperationallyReusable,
  isReusableRoster,
  preservesAdmittedDecemberCoverage,
  sameCoverageScenario,
  selectVerifiedRoster,
} from "../generation/roster-quality";
import { protectedRestFrom, type RestProtection, validateEscalaProposal } from "../validation/validation";
import { decemberHolidayRestConflict, decemberHolidayRestConflictMessage, hasBlockingDecemberHolidayRest } from "../holidays/holiday-rest";
import { matchesHoursOnlyAssignments } from "../hours-reference";
import { matchesRestOnlyReferences } from "../generation/generation";
import { preservesWorkbookHistory, savedReducedClocks } from "../generation/generation-references";
import { hasPreparedReducedClock } from "../reduced-clock";
import { logSolverRejection } from "./solver-diagnostics";
import { EscalaError } from "../errors";
import { frozenCoverageService } from "../staffing/coverage-protection";
import { stableEscalaJson } from "../operational-input-policy";
import { isDecember2026Cutover } from "../planning-calendar";
import {
  compareCompetingRestConcentration,
  compareCompetingRestPresence,
  competingRestConcentration,
  competingRestCoverageZeros,
  preservesCompetingRestCoverage,
  repairCompetingRestCoverage,
  repairConcentratedRestCoverage,
  withCompetingRestWarning,
} from "../rest/competing-rest-coverage";

import { manualAssignmentIssues } from "../shift-catalog/manual-override";
import { inheritedMonthlyClocks } from "../monthly/monthly-carry-clock";
import { requiredMonthlyBoundaryRests } from "../monthly/monthly-boundary-rest";
import { refineInheritedMonthlyRest } from "../monthly/monthly-rest-refinement";
import type { MonthlySolverHints } from "../monthly/monthly-solver-hints";
import { operationalClosedHolidayDates } from "../calendar";
type Assignment = EscalaInput["assignments"][number];
const assignmentKey = (day: Pick<Assignment, "employeeId" | "date">) => `${day.employeeId}\0${day.date}`;

function workerAssignments(days: Assignment[], approvals?: ReadonlySet<string>): Assignment[] {
  return days.map(
    ({
      absenceSource: _absenceSource,
      absenceReason: _absenceReason,
      monthlyCarry: _monthlyCarry,
      carriedHolidayRest: _holidayRest,
      holidayRestApproved,
      ...day
    }) => (holidayRestApproved && day.kind === "HOLIDAY" && approvals?.has(day.date) ? { ...day, holidayRestApproved } : day),
  );
}

const objectiveName = z.enum([
  "COVERAGE",
  "MOVEMENT_COVERAGE",
  "SUNDAY_COVERAGE",
  "SUNDAY_PEAK",
  "CLOSING_COVERAGE",
  "REST_DISTRIBUTION",
  "WEEKEND_BALANCE",
  "SUNDAY_BALANCE",
  "LEADERSHIP",
  "REST_SPACING",
  "UNTIMED_ROTATION",
  "SATURDAY_BALANCE",
  "REST_ROTATION",
  "PEOPLE_CHANGED",
  "STABILITY",
  "PREFERENCES",
  "TIE_BREAK",
  "SECONDARY_POLISH",
]);

const resultSchema = z
  .strictObject({
    status: z.enum(["OPTIMAL", "FEASIBLE", "INFEASIBLE", "UNKNOWN", "MODEL_INVALID"]),
    rejectionStage: z.enum(["INPUT_CHECK", "COVERAGE_CHECK", "SEARCH"]).optional(),
    coverageReferenceAdvisory: z.literal(true).optional(),
    message: z.string().max(1000),
    wallTimeSeconds: z.number().min(0).max(60),
    solverDiagnostics: z
      .array(
        z.strictObject({
          family: z.enum(["AVAILABILITY", "BLOCKS", "DAYS_WORKED", "WEEKLY_MINUTES", "COVERAGE", "REST"]),
          message: z.string().min(1).max(500),
          dates: z
            .array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
            .max(42)
            .optional(),
        }),
      )
      .max(12)
      .optional(),
    optimization: z
      .strictObject({
        budgetSeconds: z.number().min(0).max(60),
        constructionSeconds: z.number().min(0).max(60).optional(),
        feasibilitySeconds: z.number().min(0).max(60).optional(),
        refinementSeconds: z.number().min(0).max(60).optional(),
        stopReason: z.string().max(100).optional(),
        leadership: z
          .strictObject({
            criticalSectorDays: z.number().int().min(0).max(10500),
            criticalSectorDaysWithoutLeader: z.number().int().min(0).max(10500),
            prioritizedSectorDays: z.number().int().min(0).max(10500),
            prioritizedSectorDaysWithoutLeader: z.number().int().min(0).max(10500),
            timedCoverageIncluded: z.literal(false),
          })
          .optional(),
        unattemptedObjectives: z.array(objectiveName).max(16).optional(),
        phases: z
          .array(
            z
              .strictObject({
                objective: objectiveName,
                status: z.enum(["OPTIMAL", "FEASIBLE", "INFEASIBLE", "UNKNOWN", "MODEL_INVALID"]),
                wallTimeSeconds: z.number().min(0).max(60),
                budgetSeconds: z.number().min(0).max(60),
                preparationSeconds: z.number().min(0).max(60).optional(),
                decisionHintStatus: z.enum(["NO_TIME", "DEADLINE", "INCOMPLETE", "EMPTY", "INVALID", "COMPLETE_DECISIONS", "FAILED"]).optional(),
                searchSkippedReason: z.enum(["DEADLINE", "INSUFFICIENT_ALLOCATION", "PREPARATION_EXHAUSTED"]).optional(),
                incumbentValue: z.number().int(),
                bestBound: z.number().optional(),
                searchScope: z.enum(["GLOBAL", "SELECTED_PEOPLE", "ROLLING_WEEKS", "ROLLING_WEEK"]).optional(),
                initialValue: z.number().int().optional(),
                workers: z.union([z.literal(1), z.literal(2)]).optional(),
                linearizationLevel: z.number().int().min(0).max(2).optional(),
                symmetryLevel: z.number().int().min(0).max(2).optional(),
                movableWeeks: z.number().int().min(1).max(6).optional(),
                movablePeople: z.number().int().min(1).max(250).optional(),
                members: z
                  .array(
                    z
                      .strictObject({
                        objective: objectiveName.exclude(["SECONDARY_POLISH"]),
                        initialValue: z.number().int(),
                        incumbentValue: z.number().int(),
                      })
                      .refine(member => member.incumbentValue <= member.initialValue, "O polimento não pode piorar um objetivo protegido"),
                  )
                  .min(1)
                  .max(10)
                  .optional(),
              })
              .superRefine((phase, context) => {
                if (phase.searchSkippedReason !== undefined) {
                  if (phase.objective !== "COVERAGE")
                    context.addIssue({ code: "custom", path: ["objective"], message: "A busca pulada deve pertencer à cobertura global" });
                  if (phase.status !== "UNKNOWN")
                    context.addIssue({ code: "custom", path: ["status"], message: "Uma busca pulada não possui resultado do processador" });
                  if (phase.searchScope !== "GLOBAL")
                    context.addIssue({ code: "custom", path: ["searchScope"], message: "A busca pulada deve ter escopo global" });
                  if (phase.budgetSeconds !== 0)
                    context.addIssue({ code: "custom", path: ["budgetSeconds"], message: "Uma busca pulada não possui orçamento de busca" });
                  if (phase.wallTimeSeconds !== 0)
                    context.addIssue({ code: "custom", path: ["wallTimeSeconds"], message: "Uma busca pulada não possui tempo de busca" });
                }
                if ((phase.objective === "SECONDARY_POLISH") !== Boolean(phase.members)) {
                  context.addIssue({ code: "custom", path: ["members"], message: "Informe os objetivos somente para a fase conjunta" });
                }
                if (phase.members && new Set(phase.members.map(member => member.objective)).size !== phase.members.length) {
                  context.addIssue({ code: "custom", path: ["members"], message: "Objetivos conjuntos duplicados" });
                }
                // Operational rest objectives and at most four bounded sector repairs.
              }),
          )
          .max(20),
      })
      .optional(),
    assignments: z
      .array(
        z.strictObject({
          employeeId: z.string().max(100),
          date: z.string().max(10),
          kind: z.enum(["WORK", "DUTY", "OFF", "ABSENCE", "HOLIDAY"]),
          shiftId: z.string().max(100).optional(),
          locked: z.boolean().optional(),
        }),
      )
      .max(10500),
  })
  .superRefine((result, context) => {
    if (result.rejectionStage !== undefined && result.status !== "INFEASIBLE") {
      context.addIssue({ code: "custom", path: ["rejectionStage"], message: "Etapa de rejeição exige resultado inviável" });
    }
  });

function normalizeSkippedObjectives(optimization: NonNullable<EscalaSolveResult["optimization"]>) {
  const skipped = optimization.phases.filter(phase => phase.searchSkippedReason).map(phase => phase.objective);
  if (!skipped.length) return optimization;
  const attempted = new Set(
    optimization.phases
      .filter(phase => !phase.searchSkippedReason)
      .flatMap(phase => [phase.objective, ...(phase.members?.map(member => member.objective) ?? [])]),
  );
  const objectives = new Set([...(optimization.unattemptedObjectives ?? []), ...skipped]);
  return { ...optimization, unattemptedObjectives: [...objectives].filter(name => !attempted.has(name)) };
}

/** Pending days are permitted in drafts, never in an incumbent used to replace a calculated roster. */
function verifiedCompleteRoster(input: EscalaInput, restProtection: RestProtection, officialFpre136EmployeeIds?: readonly string[]): boolean {
  return (
    input.assignments.length > 0 &&
    completeRoster(input, false) &&
    isReusableRoster(input, restProtection) &&
    matchesRestOnlyReferences(input, input.assignments, restProtection.lockedDays, officialFpre136EmployeeIds)
  );
}

const retainedSpacingMessage =
  "A busca não encontrou uma melhoria segura na presença dos setores e cargos. Mantivemos a grade verificada, sem alterar a cobertura, os bloqueios ou os afastamentos.";
const unfinishedSpacingMessage = "A busca de presença não foi concluída. A grade salva foi mantida; o resultado não demonstra inviabilidade.";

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

export async function solveEscala(
  input: EscalaInput,
  options?: SolverOptions & {
    qualityReference?: EscalaInput;
    admittedDecemberOrigin?: EscalaInput;
    preserveImplicitLocks?: boolean;
    onRestSpacingProtected?: () => void;
    monthlyHints?: MonthlySolverHints;
    officialFpre136EmployeeIds?: readonly string[];
  },
): Promise<EscalaSolveResult> {
  const started = performance.now();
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
  let restSpacing = Boolean(spacingEligible && coverageComparison && coverageServiceProtection?.days.length && coverageServiceProtection.bands.length);
  let protectCoverage = Boolean(admittedDecemberOrigin) || restSpacing;
  let coverageMode: typeof frozenMode = protectCoverage ? frozenMode : undefined;
  const assess = (roster: EscalaInput) => compareRosterCoverage(qualityReference, roster, qualityReference, coverageMode);
  const describeSpacing = (message: string, roster: EscalaInput) => {
    const withZeros = restSpacing ? withCompetingRestWarning(message, competingRestCoverageZeros(roster)) : message;
    if (!reduceConcentration) return withZeros;
    const cases = [...competingRestConcentration(roster).values()].filter(cell => cell.role === null).length;
    return cases
      ? `${withZeros} Em ${cases} combinação(ões) de setor e dia aberto, pelo menos 75% da equipe elegível ainda está de folga. Confira a cobertura antes de aplicar.`
      : withZeros;
  };
  const repairSpacing = (base: EscalaInput) =>
    restSpacing
      ? repairCompetingRestCoverage(base, {
          signal: options?.signal,
          pinned: day => Boolean(day.locked || implicit.has(assignmentKey(day))),
          accepts: (incumbent, proposal) =>
            monthlyClocks.accepts(proposal.assignments) &&
            preservesReducedClocks(proposal.assignments) &&
            !manualAssignmentIssues(proposal, parsed.assignments).length &&
            !selectVerifiedRoster(incumbent, proposal, undefined, qualityReference, coverageMode, true, restProtection).retainedReference &&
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
  const repairedSpacingMessage =
    "Ajustamos folgas na mesma semana para recuperar a presença na equipe, sem deixar novos setores ou cargos inteiros de folga nem perder cobertura protegida.";
  // Cheap verified day exchanges seed the bounded optimizer without changing its staffing target.
  if (options?.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
  let refined: EscalaInput;
  try {
    // Clock-only generation must compare against the original days, even if moving rest days could improve their spacing.
    const searched = restSpacing || parsed.generationMode === "HOURS_ONLY" ? searchInput : refineRoster(searchInput);
    const local = searched === searchInput ? parsed : implicit.size ? { ...searched, assignments: searched.assignments.map(restore) } : searched;
    const proposal = monthlyClocks.accepts(local.assignments) && preservesReducedClocks(local.assignments) ? local : parsed;
    refined =
      restSpacing || parsed.generationMode === "HOURS_ONLY" || !holidayCompatible(proposal)
        ? parsed
        : canReuseRoster(parsed)
          ? selectVerifiedRoster(parsed, proposal, undefined, qualityReference, coverageMode, false, restProtection).input
          : proposal;
    if (admittedDecemberOrigin && refined !== parsed && !preservesAdmittedDecemberCoverage(assess(refined))) refined = parsed;
  } catch {
    logSolverRejection("refinement", "REFINEMENT_FAILED");
    throw new EscalaSolverError("SOLVER_REFINEMENT_FAILED");
  }
  // Never discard an established roster merely because a new rest criterion needs local repair.
  // If a saved Saturday is part of the conflict, let the solver move the other days around that pin.
  const initialValidation = validateProposal(parsed);
  const restConflicts = initialValidation.issues.filter(issue => issue.code === "CONSECUTIVE_REST_LIMIT");
  const involvesProtectedSaturday = restConflicts.some(
    ({ employeeId, date, periodEnd }) =>
      employeeId && date && dateRange(date, periodEnd ?? date).some(day => restProtection.saturdayRests.has(assignmentKey({ employeeId, date: day }))),
  );
  if (
    !holidayRepairRequired &&
    restConflicts.length &&
    !involvesProtectedSaturday &&
    !initialValidation.issues.some(issue => issue.severity === "ERROR" && issue.code !== "CONSECUTIVE_REST_LIMIT") &&
    !validateProposal(refined).valid
  ) {
    if (options?.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
    return {
      status: "UNKNOWN",
      assignments: [],
      outcome: { kind: "SEARCH_UNFINISHED", reason: "LOCAL_REPAIR_EXHAUSTED" },
      message: "O ajuste local não encontrou uma redistribuição segura das folgas. A busca global não foi executada e a grade salva foi mantida.",
      wallTimeSeconds: (performance.now() - started) / 1000,
    };
  }
  const preparationSeconds = (performance.now() - started) / 1000;
  let transportTimedOut = false;
  const closedHolidays = operationalClosedHolidayDates(searchInput);
  const publishedDates = (entries: Assignment[]) =>
    new Set(entries.filter(day => day.date < searchInput.startDate || day.date > searchInput.endDate).map(day => day.date));
  const payload = await requestSolver(
    {
      ...searchInput,
      assignments: workerAssignments(searchInput.assignments, closedHolidays),
      employees: searchInput.employees.map(person => ({
        ...monthlyClocks.forWorker(person),
        history: workerAssignments(person.history),
        ...(reducedClocks.has(person.id) || person.manualShiftByDate
          ? {
              manualShiftByDate: {
                ...reducedClocks.get(person.id),
                ...Object.fromEntries(Object.entries(person.manualShiftByDate ?? {}).filter(([date]) => !workbookHistory.has(date))),
              },
            }
          : {}),
        ...(person.planningHistory ? { planningHistory: workerAssignments(person.planningHistory, publishedDates(person.planningHistory)) } : {}),
        ...(person.planningFuture ? { planningFuture: workerAssignments(person.planningFuture, publishedDates(person.planningFuture)) } : {}),
      })),
    },
    {
      ...transportOptions,
      ...(protectCoverage && coverageComparison ? { coverageComparison } : {}),
      ...(protectCoverage && coverageServiceProtection && (coverageServiceProtection.days.length || coverageServiceProtection.bands.length)
        ? { coverageServiceProtection }
        : {}),
      ...(restSpacing ? { repairDecemberPresence: true } : {}),
      initialAssignments: refined === parsed || !canReuseRoster(refined) ? undefined : workerAssignments(pin(refined.assignments)),
    },
  ).catch(error => {
    if ((!restSpacing && !holidayRepairRequired) || !(error instanceof EscalaSolverError) || error.code !== "SOLVER_TIMED_OUT") throw error;
    transportTimedOut = true;
    return {
      status: "UNKNOWN",
      assignments: [],
      message: "O cálculo de presença atingiu o prazo disponível. A grade salva foi mantida; o resultado não demonstra inviabilidade.",
      wallTimeSeconds: 0,
    };
  });
  let stage = "result-schema",
    reason = "SCHEMA_INVALID";
  let details: Parameters<typeof logSolverRejection>[2];
  const retained = new Set(parsed.employees.filter(person => person.planningEnabled === false).map(person => person.id));
  const preserveExcluded = (day: Assignment) =>
    retained.has(day.employeeId) && (parsed.generationMode === "HOURS_ONLY" || day.kind === "HOLIDAY" || implicit.has(assignmentKey(day)));
  try {
    const { rejectionStage, coverageReferenceAdvisory, ...result } = resultSchema.parse(payload);
    if (coverageReferenceAdvisory) {
      if (!restSpacing || admittedDecemberOrigin) throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
      restSpacing = false;
      protectCoverage = false;
      coverageMode = undefined;
    }
    if (result.optimization) result.optimization = normalizeSkippedObjectives(result.optimization);
    if (result.status === "FEASIBLE" || result.status === "OPTIMAL") {
      const previous = new Map(parsed.assignments.map(day => [`${day.employeeId}\0${day.date}`, day]));
      const excluded = new Set(parsed.employees.filter(person => person.planningEnabled === false).map(person => person.id));
      result.assignments = result.assignments.map(workerDay => {
        if (implicit.has(assignmentKey(workerDay))) {
          stage = "preservation";
          reason = "LOCK_CHANGED";
          return restore(workerDay);
        }
        const day = workerDay;
        const old = previous.get(`${day.employeeId}\0${day.date}`);
        if (day.locked === true && !old?.locked) {
          stage = "preservation";
          reason = "LOCK_CHANGED";
          throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
        }
        if (excluded.has(day.employeeId) || ["ABSENCE", "HOLIDAY"].includes(day.kind) || old?.locked) {
          const same =
            old?.kind === day.kind && old.shiftId === day.shiftId && (day.locked === old.locked || (day.locked === undefined && old.locked === false));
          return same ? (old as NonNullable<typeof old>) : day;
        }
        if (old && old.locked === undefined) {
          if (old.kind === day.kind && old.shiftId === day.shiftId) return old;
          const { locked: _locked, ...unmarked } = day;
          return unmarked;
        }
        return day.locked === undefined ? { ...day, locked: false } : day;
      });
    }
    if (["OPTIMAL", "FEASIBLE"].includes(result.status)) {
      // Revalidate references and dates, independently of the processor's contract.
      stage = "assignment-schema";
      escalaInputSchema.parse({ ...parsed, assignments: result.assignments });
      if (!preservesWorkbookHistory(parsed, result.assignments)) {
        stage = "preservation";
        reason = "LOCK_CHANGED";
        throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
      }
      if (!monthlyClocks.accepts(result.assignments)) {
        stage = "preservation";
        reason = "LOCK_CHANGED";
        throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
      }
      if (!preservesReducedClocks(result.assignments)) {
        stage = "preservation";
        reason = "REST_ONLY_CHANGED";
        throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
      }
      if (manualAssignmentIssues({ ...parsed, assignments: result.assignments }, parsed.assignments).length) {
        stage = "independent-validation";
        reason = "RULES_INVALID";
        throw new EscalaSolverError("SOLVER_RULES_INVALID");
      }
      const assignments = new Map(result.assignments.map(item => [`${item.employeeId}\0${item.date}`, item]));
      stage = "preservation";
      details = undefined;
      for (const previous of parsed.assignments) {
        const proposed = assignments.get(`${previous.employeeId}\0${previous.date}`);
        reason = "ABSENCE_CHANGED";
        if (previous.kind === "ABSENCE" && (proposed?.kind !== "ABSENCE" || proposed.locked !== previous.locked)) throw new Error("Changed absence");
        if (previous.kind === "HOLIDAY" && (proposed?.kind !== "HOLIDAY" || proposed.locked !== previous.locked)) throw new Error("Changed closed holiday");
        reason = "PROTECTED_ASSIGNMENT_CHANGED";
        if (preserveExcluded(previous) && (proposed?.kind !== previous.kind || proposed.shiftId !== previous.shiftId || proposed.locked !== previous.locked))
          throw new Error("Changed excluded record");
        reason = "LOCK_CHANGED";
        const key = assignmentKey(previous);
        if ((previous.locked || implicit.has(key)) && stableEscalaJson(boundaryChanges.get(key) ?? previous) !== stableEscalaJson(proposed)) {
          throw new Error("Changed locked day");
        }
      }
      let expected = parsed.assignments.filter(
        item => retained.has(item.employeeId) && (preserveExcluded(item) || item.locked || item.kind === "ABSENCE"),
      ).length;
      const savedDays = new Set(parsed.assignments.map(assignmentKey));
      for (const person of parsed.employees) {
        stage = "completeness";
        reason = "MISSING_ACTIVE_DATE";
        details = { actual: result.assignments.length };
        if (person.planningEnabled === false) continue;
        for (const day of dateRange(parsed.startDate, parsed.endDate)) {
          if (day < person.activeFrom || (person.activeUntil && day > person.activeUntil)) continue;
          const optional =
            optionalWorkbookHistory.has(day) || (hasPreparedReducedClock(person) && (workbookHistory.has(day) || parsed.generationMode === "HOURS_ONLY"));
          if (optional && !savedDays.has(assignmentKey({ employeeId: person.id, date: day }))) continue;
          expected++;
          if (!assignments.has(`${person.id}\0${day}`)) throw new Error("Incomplete processor result");
        }
      }
      reason = "ASSIGNMENT_COUNT";
      details = { expected, actual: result.assignments.length };
      if (expected !== result.assignments.length) throw new Error("Unexpected processor assignments");
    } else if (result.assignments.length) {
      stage = "completeness";
      reason = "UNEXPECTED_ASSIGNMENTS";
      details = { actual: result.assignments.length, expected: 0 };
      throw new Error("Unexpected assignments on unsuccessful solve");
    }
    if (options?.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
    const fallbackRepair = restSpacing && (result.status === "INFEASIBLE" || result.status === "UNKNOWN") ? repairSpacing(parsed) : parsed;
    if (options?.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
    const locallyRepaired = fallbackRepair !== parsed && holidayCompatible(fallbackRepair);
    if (result.status === "FEASIBLE" || result.status === "OPTIMAL" || locallyRepaired) {
      stage = "selection-recheck";
      reason = "RECHECK_FAILED";
      details = undefined;
      const candidate = { ...parsed, assignments: result.assignments };
      let retentionReason = "REFERENCE_UNVERIFIED";
      const concentrationImproved =
        !locallyRepaired &&
        reduceConcentration &&
        compareCompetingRestConcentration(competingRestConcentration(refined), competingRestConcentration(candidate)) > 0 &&
        preservesCompetingRestCoverage(competingRestCoverageZeros(refined), competingRestCoverageZeros(candidate)) &&
        canReuseRoster(candidate) &&
        (!protectCoverage || preservesAdmittedDecemberCoverage(assess(candidate)));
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
                coverageMode,
                restSpacing,
                restProtection,
              )
            : { input: refined, retainedReference: true }
          : { input: candidate, retainedReference: false };
      if (!locallyRepaired && restSpacing && seedZeros && !selected.retainedReference) {
        const newZeros = competingRestCoverageZeros(candidate);
        const preservesPresence = preservesAdmittedDecemberCoverage(assess(candidate)) && preservesCompetingRestCoverage(seedZeros, newZeros);
        if (holidayRepairRequired && !preservesPresence) throw decemberHolidayRestConflict();
        if (!preservesPresence || (!holidayRepairRequired && !concentrationImproved && compareCompetingRestPresence(seedZeros, newZeros) <= 0)) {
          retentionReason = "REST_SPACING_NO_GAIN";
          if (!monthlyClocks.accepts(parsed.assignments)) {
            stage = "preservation";
            reason = "PROTECTED_ASSIGNMENT_CHANGED";
            throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
          }
          selected = { input: parsed, retainedReference: true };
        }
      }
      const merit = protectCoverage || coverageReferenceAdvisory || concentrationImproved ? undefined : assess(selected.input);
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
        if (restSpacing && !admittedDecemberOrigin && !preservesAdmittedDecemberCoverage(assess(balanced))) {
          restSpacing = false;
          protectCoverage = false;
          coverageMode = undefined;
          balanceUsedAdvisoryPresence = true;
        }
        selected = { input: balanced, retainedReference: false };
        retentionReason = "REST_CONCENTRATION_IMPROVED";
      }
      // A historical preference must not perturb the coverage search. Try a bounded, coverage-neutral
      // exchange only after selecting the provisional roster; an inadmissible exchange is discarded.
      const restPreferences = monthlyHints?.restDays;
      let monthlyValidation: ReturnType<typeof validateEscalaProposal> | undefined;
      if (restPreferences?.size && !protectCoverage && !selected.retainedReference && !options?.signal?.aborted) {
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
      stage = "assignment-schema";
      reason = "SCHEMA_INVALID";
      const finalInput = escalaInputSchema.parse(retainMonthlyCarry(parsed, { ...parsed, assignments: selected.input.assignments }));
      if (!preservesWorkbookHistory(parsed, finalInput.assignments)) {
        stage = "preservation";
        reason = "LOCK_CHANGED";
        throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
      }
      if (!holidayCompatible(finalInput)) {
        stage = "independent-validation";
        reason = "RULES_INVALID";
        throw decemberHolidayRestConflict();
      }
      if (manualAssignmentIssues(finalInput, parsed.assignments).length) {
        stage = "independent-validation";
        reason = "RULES_INVALID";
        throw new EscalaSolverError("SOLVER_RULES_INVALID");
      }
      const finalDays = new Map(finalInput.assignments.map(day => [`${day.employeeId}\0${day.date}`, day]));
      stage = "preservation";
      reason = "PROTECTED_ASSIGNMENT_CHANGED";
      if (
        [...boundaryChanges].some(([key, day]) => stableEscalaJson(day) !== stableEscalaJson(finalDays.get(key))) ||
        !monthlyClocks.accepts(finalInput.assignments) ||
        parsed.assignments.some(day => {
          const next = finalDays.get(`${day.employeeId}\0${day.date}`);
          return (
            (day.kind === "ABSENCE" && (next?.kind !== "ABSENCE" || next.absenceSource !== day.absenceSource || next.absenceReason !== day.absenceReason)) ||
            (day.kind === "HOLIDAY" && next?.kind !== "HOLIDAY") ||
            (preserveExcluded(day) && (next?.kind !== day.kind || next.shiftId !== day.shiftId || next.locked !== day.locked)) ||
            ((day.locked || (implicit.has(assignmentKey(day)) && !boundaryChanges.has(assignmentKey(day)))) && stableEscalaJson(day) !== stableEscalaJson(next))
          );
        })
      )
        throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
      const finalValidation = monthlyValidation ?? validateProposal(finalInput);
      const operationallyReusable = isOperationallyReusable(finalValidation);
      const hoursOnlyMatches = matchesHoursOnlyAssignments(parsed, finalInput, hoursProtection);
      const fixedReferencesMatch = matchesRestOnlyReferences(parsed, finalInput.assignments, restProtection.lockedDays, officialFpre136EmployeeIds);
      stage = "independent-validation";
      reason = "RULES_INVALID";
      details = { issues: finalValidation.issues };
      if (!operationallyReusable || !hoursOnlyMatches || !fixedReferencesMatch) {
        if (!hoursOnlyMatches || !fixedReferencesMatch) {
          reason = !hoursOnlyMatches ? "HOURS_ONLY_CHANGED" : "REST_ONLY_CHANGED";
          throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
        }
        throw new EscalaSolverError("SOLVER_RULES_INVALID");
      }
      if (options?.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
      stage = "result-recheck";
      reason = "RECHECK_FAILED";
      details = undefined;
      const finalMerit = assess(finalInput);
      if (protectCoverage && !preservesAdmittedDecemberCoverage(finalMerit)) {
        reason = finalMerit.reason;
        throw new EscalaError(
          422,
          "ESCALA_FROZEN_COVERAGE_REGRESSION",
          "A proposta não preservou a cobertura da referência de dezembro. A grade salva foi mantida.",
        );
      }
      if (restSpacing) onRestSpacingProtected?.();
      const originalReferenceReusable = verifiedCompleteRoster(qualityReference, restProtection, officialFpre136EmployeeIds);
      const comparisonNotice = !finalMerit.comparable
        ? "A proposta é válida, mas a referência anterior não é comparável por período, equipe ou jornada. Não foi afirmada melhoria operacional global."
        : finalMerit.regressed
          ? "A candidata válida foi preservada, mas há perda operacional na referência original congelada. A validade da grade não comprova melhoria global; confira o tradeoff antes de aplicar."
          : undefined;
      if (comparisonNotice)
        retentionReason = finalMerit.comparable
          ? `${originalReferenceReusable ? "COMPARISON_TRADEOFF" : "REPAIR_TRADEOFF"}:${finalMerit.reason}`
          : "REFERENCE_NOT_COMPARABLE";
      if (!comparisonNotice && finalMerit.comparable && !originalReferenceReusable) retentionReason = `REPAIR_COMPARABLE:${finalMerit.reason}`;
      const restQuality = {
        before: restPairSummary(finalMerit.comparable ? qualityReference : parsed),
        after: restPairSummary(selected.input),
        search: {
          attempted:
            !!monthlyValidation ||
            restSpacing ||
            concentrationRepaired ||
            concentrationImproved ||
            refined.assignments !== parsed.assignments ||
            (result.optimization?.phases.some(phase => phase.objective === "REST_SPACING") ?? false),
          retainedReference: selected.retainedReference,
          retentionReason,
        },
        preparationSeconds: Math.round(preparationSeconds * 1000) / 1000,
        requestSeconds: Math.round(performance.now() - started) / 1000,
      };
      // Diagnostics describe the returned processor candidate, never a different retained incumbent.
      const assignmentsWithAdministrativeDays = withAdministrativeDays(finalInput.assignments);
      const wallTimeSeconds = transportTimedOut ? (performance.now() - started) / 1000 : result.wallTimeSeconds;
      const advisoryNotice =
        coverageReferenceAdvisory || balanceUsedAdvisoryPresence
          ? "A presença da grade salva foi usada como referência de conferência, não como mínimo obrigatório. Bloqueios, afastamentos e mínimos cadastrados continuam valendo."
          : undefined;
      if (concentrationRepaired)
        return {
          status: "FEASIBLE",
          outcome: { kind: "NEW_PROPOSAL" },
          assignments: assignmentsWithAdministrativeDays,
          wallTimeSeconds,
          restQuality,
          message: describeSpacing(
            [
              "Redistribuímos folgas para reduzir a concentração sem criar setores ou cargos vazios e sem alterar as regras obrigatórias.",
              advisoryNotice,
              comparisonNotice,
            ]
              .filter(Boolean)
              .join(" "),
            finalInput,
          ),
        };
      if (repairedSpacing)
        return {
          status: "FEASIBLE",
          outcome: { kind: "NEW_PROPOSAL" },
          assignments: assignmentsWithAdministrativeDays,
          wallTimeSeconds,
          restQuality,
          message: describeSpacing(repairedSpacingMessage, finalInput),
        };
      if (monthlyValidation)
        return {
          status: "FEASIBLE",
          outcome: { kind: "NEW_PROPOSAL" },
          assignments: assignmentsWithAdministrativeDays,
          wallTimeSeconds,
          restQuality,
          message: `Ajustamos a proposta para respeitar folgas recorrentes do mês anterior, sem perder cobertura.${comparisonNotice ? ` ${comparisonNotice}` : ""}`,
        };
      if (selected.retainedReference)
        return {
          status: "FEASIBLE",
          outcome: { kind: selected.input === refined && refined !== parsed ? "NEW_PROPOSAL" : "REFERENCE_RETAINED" },
          assignments: assignmentsWithAdministrativeDays,
          wallTimeSeconds,
          restQuality,
          message: describeSpacing(
            restSpacing
              ? retainedSpacingMessage
              : `A alternativa calculada piorou uma condição protegida. Mantivemos a melhor grade verificada, sem alterar a cobertura, os bloqueios ou os afastamentos.${comparisonNotice ? ` ${comparisonNotice}` : ""}`,
            finalInput,
          ),
        };
      const proposal = { ...result, outcome: { kind: "NEW_PROPOSAL" as const }, assignments: assignmentsWithAdministrativeDays, restQuality };
      if (comparisonNotice || advisoryNotice)
        return {
          ...proposal,
          status: finalMerit.comparable && finalMerit.regressed ? "FEASIBLE" : result.status,
          message: describeSpacing([result.message, advisoryNotice, comparisonNotice].filter(Boolean).join(" "), finalInput),
        };
      return { ...proposal, message: describeSpacing(result.message, finalInput) };
    }
    if (restSpacing) onRestSpacingProtected?.();
    if (result.status === "UNKNOWN")
      return {
        ...result,
        outcome: { kind: "SEARCH_UNFINISHED", reason: transportTimedOut ? "TIMED_OUT" : "SOLVER_UNKNOWN" },
        message: holidayRepairRequired ? decemberHolidayRestConflictMessage : restSpacing && !transportTimedOut ? unfinishedSpacingMessage : result.message,
        wallTimeSeconds: transportTimedOut ? (performance.now() - started) / 1000 : result.wallTimeSeconds,
      };
    if (result.status === "INFEASIBLE")
      return {
        ...result,
        outcome: { kind: "PROVEN_INFEASIBLE", scope: protectCoverage ? "PROTECTED_MODEL" : "SCENARIO" },
        ...(holidayRepairRequired
          ? { message: decemberHolidayRestConflictMessage }
          : restSpacing
            ? { message: "O cálculo comprovou que não há solução no modelo com a cobertura protegida. A grade salva foi mantida." }
            : {}),
        ...(rejectionStage !== undefined ? { rejectionEvidence: rejectionStage === "SEARCH" ? "MODEL_PROOF" : "PRECHECK" } : {}),
      };
    return result;
  } catch (error) {
    if (!(error instanceof EscalaSolverError) || error.code !== "SOLVER_CANCELLED") {
      logSolverRejection(stage, reason, { ...details, issues: error instanceof z.ZodError ? error.issues : details?.issues });
    }
    if (
      error instanceof EscalaSolverError ||
      (error instanceof EscalaError && (error.code === "ESCALA_FROZEN_COVERAGE_REGRESSION" || error.code === "ESCALA_DECEMBER_HOLIDAY_REST_CONFLICT"))
    )
      throw error;
    if (stage === "preservation") throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
    if (reason === "MISSING_ACTIVE_DATE") throw new EscalaSolverError("SOLVER_RESPONSE_INCOMPLETE");
    throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
  }
}
