import { restoreCheckedSaturdayClocks, revertSaturdayClocks } from "../rest/saturday-clock";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { db } from "@/lib/db";
import { EscalaError, type EscalaActor } from "../access/access";
import { EscalaSolverError, solveEscala } from "./solver-client";
import { protectedRestFrom, validateEscala, validateEscalaProposal } from "../validation/validation";
import { logSolverRejection } from "./solver-diagnostics";
import { findFixedHolidayRestConflicts, findGenerationConflicts } from "../generation/generation-conflicts";
import { generationScenarioBasis, isHoursReferenceOnly, matchesHoursOnlyAssignments } from "../hours/hours-reference";
import { dateRange, workbookHistoryDates } from "../dates";
import { admitDecemberCandidate, calculateWithDecemberFallback, prepareDecemberCoverage, selectDecemberCandidate } from "../holidays/december-origin.server";
import { assertTrainingBoundary, planningContext } from "../workspace/planning-context.server";
import { checkWorkforceReady } from "../workforce/global-workforce-binding";
import { matchesRestOnlyReferences, prepareGeneration } from "../generation/generation";
import { admitCandidateReference, issueCandidateReceipt } from "./candidate-reference.server";
import { decemberEstimatedCoverageNotice, isOperationallyReusable } from "../generation/roster-quality";
import type { EscalaCandidateResponse } from "./candidate-reference";
import { dailyMinuteCeiling, isMixed42LongShift, SUPERMARKET_CCT, usesMixed42Week } from "../validation/labor-rules";
import type { EscalaInput, EscalaSolveResult } from "../types";
import { storeClosingLabel, workAfterStoreClosing } from "../hours/store-hours";
import { manualAssignmentIssues } from "../shift-catalog/manual-override";
import { requireEscalaCapability } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { assertEscalaProtectedAssignments } from "../policy/operational-input-policy";
import { signEscalaProposal } from "./proposal-proof";
import { preserveManualAbsences } from "../roster/manual-absence";
import { preserveLockedAssignments } from "../policy/draft-save-policy";
import { inheritedOpenHolidayRestKeys, prepareWithMonthlyCarry, preservesInheritedOpenHolidayRests, retainMonthlyCarry } from "../monthly/monthly-carry-guard";
import { decemberHolidayRestConflict, hasBlockingDecemberHolidayRest } from "../holidays/holiday-rest";
import { precedingSchedules } from "../monthly/monthly-creation.server";
import { canUseMonthlySolverHints, monthlySolverHints } from "../monthly/monthly-solver-hints";
import { inheritedMonthlyClocks } from "../monthly/monthly-carry-clock";
import { usesFixedWeekendProfile } from "../rest/rest-configuration";
import { assertGenerationRosterReady } from "../generation/generation-readiness";
import { fpre136ClockPolicy } from "../imports/fpre136-clock-policy";
import { prepareWithWorkforceClockRecovery } from "../workforce/workforce-clock-recovery.server";
import { requireCurrentMunicipalHolidays, withMunicipalHolidays } from "../holidays/municipal-holiday-projection.server";
import { weeklyContinuityConflicts } from "../generation/weekly-continuity-feedback";

type GenerationDependencies = {
  getEscala: typeof import("../workspace/service-read").getEscala;
  assertRevision: typeof import("../workspace/service-shared").assertRevision;
  parseEscalaInput: typeof import("../workspace/service-shared").parseEscalaInput;
  recheckEscalaGeneration: typeof import("../workspace/service-proposal-scope").recheckEscalaGeneration;
};

function requireSolverSetup(input: EscalaInput) {
  const included = input.employees.filter(
    person => isEscalaPlanningParticipant(person) && person.activeFrom <= input.endDate && (!person.activeUntil || person.activeUntil >= input.startDate),
  );
  const timed = included.filter(person => person.scheduleMode !== "UNTIMED" && person.scheduleMode !== "MISSING");
  const history = workbookHistoryDates(input);
  const dates = dateRange(input.startDate, input.endDate).filter(date => !history.has(date));
  const activeOn = (person: (typeof timed)[number], date: string) => person.activeFrom <= date && (!person.activeUntil || person.activeUntil >= date);
  if (!included.length || timed.some(person => !person.shiftIds.length && dates.some(date => activeOn(person, date) && !person.manualShiftByDate?.[date]))) {
    throw new EscalaError(
      422,
      "ESCALA_SETUP_REQUIRED",
      "Inclua pelo menos um colaborador e defina horários para quem tem jornada controlada. Pessoas sem horário fixo participam do rodízio de folgas sem turno fictício.",
    );
  }
  if (input.policy.normativeProfile === SUPERMARKET_CCT && input.policy.holidayRestAllowed)
    throw new EscalaError(422, "ESCALA_CCT_HOLIDAY_REST", "A CCT de supermercados veda compensar o DSR em feriado. Corrija a configuração antes de gerar.");
  const minutes = new Map(
    input.shifts.map(shift => [shift.id, shift.segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0)]),
  );
  const longMixed = new Set(input.shifts.filter(isMixed42LongShift).map(shift => shift.id));
  if (
    dates.some(date => {
      const ceiling = Math.min(input.policy.dailyLimitMinutes, dailyMinuteCeiling(date));
      return timed.some(person => {
        if (!activeOn(person, date)) return false;
        const manual = person.manualShiftByDate?.[date];
        const clocks = manual ? [manual] : person.shiftIds;
        return clocks.every(shiftId => !(longMixed.has(shiftId) && usesMixed42Week(input, person, date)) && (minutes.get(shiftId) ?? Infinity) > ceiling);
      });
    })
  ) {
    throw new EscalaError(
      422,
      "ESCALA_DAILY_LIMIT",
      "Os horários excedem o limite diário na vigência selecionada. Reaplique a configuração em lote da equipe para propor horários compatíveis; um acordo não amplia o teto deste regime.",
    );
  }
  // Administrative compensation evidence is classified by referenceNotices; operational ceilings above remain mandatory.
}

export async function generateEscalaWith(
  deps: GenerationDependencies,
  actor: EscalaActor,
  id: string,
  expectedRevision: number,
  options?: import("./solver-transport").SolverOptions & { comparisonReference?: unknown },
) {
  const { getEscala, assertRevision, parseEscalaInput, recheckEscalaGeneration } = deps;
  const { comparisonReference, ...solverOptions } = options ?? {};
  const saved = await getEscala(actor, id);
  assertRevision(saved, expectedRevision);
  // Calculation and its guards see one clock per person; the Saturday clock returns on the finished proposal.
  const current = { ...saved, input: revertSaturdayClocks(saved.input) };
  await requireEscalaCapability(actor, "schedule.generate", current.input.branchCode);
  if (current.status === "PUBLISHED") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra a publicação como rascunho antes de gerar uma proposta.");
  checkWorkforceReady(current);
  if (current.approvedPolicyVersionId) {
    await loadEscalaApproval(actor, current.approvedPolicyVersionId, db, current.input);
  }
  const officialFpre136EmployeeIds = current.workforce?.officialFpre136EmployeeIds;
  assertGenerationRosterReady(current.input, officialFpre136EmployeeIds);
  const protectionMode = actor.admin ? "NONE" : "OPERATOR";
  const hoursProtection = { officialFpre136EmployeeIds, protectedDays: protectedRestFrom(current.input, protectionMode).lockedDays };
  const calendarInput = await withMunicipalHolidays(actor.tenantId, current.input);
  const preserveDraftAssignments = (proposal: EscalaInput) => {
    preserveLockedAssignments(current.input, proposal);
    preserveManualAbsences(current.input, proposal);
    if (!actor.admin) assertEscalaProtectedAssignments(current.input, proposal, true, false, undefined, calendarInput);
  };
  const qualityReference = structuredClone(calendarInput);
  const scope = {
    tenantId: actor.tenantId,
    owner: JSON.stringify([actor.userId, actor.moduleSessionId, actor.accountSessionId]),
    workspaceId: id,
    revision: expectedRevision,
  };
  const prepared = await prepareWithWorkforceClockRecovery(db, scope, calendarInput, officialFpre136EmployeeIds, currentInput =>
    prepareWithMonthlyCarry(currentInput, input => prepareGeneration(input, { officialFpre136EmployeeIds, preserveImplicitLocks: !actor.admin })),
  );
  if (isHoursReferenceOnly(prepared.input)) {
    const proposalInput = parseEscalaInput({ ...prepared.input, needsRegeneration: false, generationBasis: generationScenarioBasis(prepared.input) });
    try {
      preserveDraftAssignments(proposalInput);
    } catch (error) {
      logSolverRejection("service-preservation", "LOCK_CHANGED");
      throw error;
    }
    if (!matchesHoursOnlyAssignments(current.input, proposalInput, hoursProtection)) {
      logSolverRejection("service-preservation", "HOURS_ONLY_CHANGED");
      throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
    }
    const validation = validateEscalaProposal(proposalInput);
    if (!validation.valid) {
      logSolverRejection("service-validation", "RULES_INVALID", { issues: validation.issues });
      throw new EscalaError(
        422,
        "ESCALA_HOURS_REFERENCE_INVALID",
        "Alguns horários não atendem às regras do cenário. Confira entrada, intervalo, saída e fechamento; nenhum dia de trabalho ou folga foi criado.",
      );
    }
    const finalScope = await recheckEscalaGeneration(actor, id, expectedRevision);
    await requireCurrentMunicipalHolidays(actor.tenantId, proposalInput);
    const admission = admitCandidateReference(
      comparisonReference,
      scope,
      qualityReference,
      prepared.input,
      undefined,
      protectedRestFrom(prepared.input, protectionMode),
      officialFpre136EmployeeIds,
    );
    const output = restoreCheckedSaturdayClocks(saved.input, proposalInput, validateEscalaProposal);
    return {
      result: {
        status: "FEASIBLE" as const,
        outcome: { kind: "NEW_PROPOSAL" as const },
        assignments: output.input.assignments,
        wallTimeSeconds: 0,
        message: "Referências de horários preparadas. Nenhuma presença diária, folga ou cobertura foi gerada.",
      },
      proposalInput: output.input,
      validation: output.validation,
      preparation: prepared.preparation,
      comparison: admission.comparison,
      candidateReceipt: undefined,
      proposalProof: signEscalaProposal(finalScope, output.input),
    };
  }
  requireSolverSetup(prepared.input);
  const [context, prior] = await Promise.all([
    planningContext(actor, id, parseEscalaInput(prepared.input)),
    canUseMonthlySolverHints(current.input) ? precedingSchedules(db, actor, current.input) : undefined,
  ]);
  const { contextual, origin } =
    usesFixedWeekendProfile(context) === usesFixedWeekendProfile(qualityReference)
      ? await prepareDecemberCoverage(actor, id, qualityReference, context, true)
      : { contextual: context, origin: undefined };
  const closingConflict = workAfterStoreClosing(contextual).find(day => day.locked);
  if (closingConflict)
    throw new EscalaError(
      409,
      "ESCALA_CLOSING_PUBLISHED_CONFLICT",
      `Um dia já publicado em ${closingConflict.date} termina após o fechamento atual (${storeClosingLabel(contextual)}). Corrija o horário na escala publicada de origem ou ajuste o fechamento deste planejamento antes de gerar. O dia publicado foi preservado.`,
    );
  const priorPattern = prior?.patternSource?.input;
  const monthlyHints =
    priorPattern && usesFixedWeekendProfile(priorPattern) === usesFixedWeekendProfile(context) ? monthlySolverHints(current.input, priorPattern) : undefined;
  const inheritedHolidayRests = inheritedOpenHolidayRestKeys(contextual);
  const restProtection = protectedRestFrom(contextual, protectionMode);
  const offeredReference = admitCandidateReference(
    comparisonReference,
    scope,
    qualityReference,
    contextual,
    undefined,
    restProtection,
    officialFpre136EmployeeIds,
  );
  const admitted: ReturnType<typeof admitCandidateReference> =
    offeredReference.input &&
    (hasBlockingDecemberHolidayRest(contextual, offeredReference.input, !actor.admin) ||
      !preservesInheritedOpenHolidayRests(inheritedHolidayRests, offeredReference.input.assignments))
      ? { comparison: { admission: "INCOMPATIBLE" as const, selection: "NOT_USED" as const, reason: "REFERENCE_NOT_REUSABLE" } }
      : admitDecemberCandidate(offeredReference, origin);
  const admission: typeof admitted =
    admitted.input &&
    monthlyHints?.clocks.size &&
    !inheritedMonthlyClocks(contextual, qualityReference, monthlyHints.clocks).accepts(admitted.input.assignments)
      ? { comparison: { admission: "INCOMPATIBLE", selection: "NOT_USED", reason: "INHERITED_MONTHLY_CLOCK_CHANGED" } }
      : admitted;
  let protectedRestSpacing = false;
  const fixedHolidayRestConflicts = findFixedHolidayRestConflicts(contextual);
  const { calculation, retainedReference }: { calculation: EscalaSolveResult; retainedReference: boolean } = fixedHolidayRestConflicts.length
    ? {
        calculation: {
          status: "INFEASIBLE",
          outcome: { kind: "PROVEN_INFEASIBLE", scope: "SCENARIO" },
          assignments: [],
          wallTimeSeconds: 0,
          message: "Há folga fixa em feriado aberto no qual a política veda folga. Confira os conflitos indicados; as regras foram preservadas.",
        },
        retainedReference: false,
      }
    : await calculateWithDecemberFallback(
        solveEscala(contextual, {
          ...solverOptions,
          qualityReference,
          admittedDecemberOrigin: origin,
          preserveImplicitLocks: !actor.admin,
          monthlyHints,
          officialFpre136EmployeeIds,
          onRestSpacingProtected: () => {
            protectedRestSpacing = true;
          },
        }),
        origin && admission.input,
      );
  let result = calculation;
  let proposalInput = contextual;
  if (result.status === "FEASIBLE" || result.status === "OPTIMAL") {
    try {
      proposalInput = parseEscalaInput({
        ...contextual,
        needsRegeneration: false,
        generationBasis: generationScenarioBasis(contextual),
        assignments: result.assignments,
      });
    } catch {
      // Context was parsed before invoking the worker. Only its returned assignments are new here.
      logSolverRejection("service-schema", "SCHEMA_INVALID");
      throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
    }
  }
  try {
    preserveDraftAssignments(proposalInput);
  } catch (error) {
    logSolverRejection("service-preservation", "LOCK_CHANGED");
    throw error;
  }
  if (!matchesHoursOnlyAssignments(current.input, proposalInput, hoursProtection)) {
    logSolverRejection("service-preservation", "HOURS_ONLY_CHANGED");
    throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
  }
  let validation =
    result.status === "FEASIBLE" || result.status === "OPTIMAL"
      ? validateEscalaProposal(proposalInput, restProtection)
      : validateEscala(proposalInput, { restProtection });
  if (result.status === "INFEASIBLE") {
    const local = fixedHolidayRestConflicts.length ? fixedHolidayRestConflicts : findGenerationConflicts(contextual);
    result = {
      ...result,
      conflicts: [
        ...weeklyContinuityConflicts(contextual, validation.issues),
        ...local,
        ...(calculation.solverDiagnostics ?? []).map(diagnostic => ({
          code: `SOLVER_${diagnostic.family}`,
          message: diagnostic.message,
          target: diagnostic.family === "COVERAGE" ? ("coverage" as const) : ("team" as const),
        })),
      ],
      message:
        contextual.generationMode === "REST_ONLY"
          ? `${calculation.message} Neste modo, os horários de entrada e saída são mantidos.${
              fpre136ClockPolicy(contextual, officialFpre136EmployeeIds).preserveAll
                ? ""
                : ' Se puder flexibilizá-los, selecione "Folgas e horários" e gere novamente.'
            }`
          : calculation.message,
    };
  }
  if (result.status === "FEASIBLE" || result.status === "OPTIMAL") {
    const incomplete = validation.issues.some(issue => issue.code === "DAY_PENDING");
    const referencesChanged = !matchesRestOnlyReferences(contextual, result.assignments, restProtection.lockedDays, officialFpre136EmployeeIds);
    if (referencesChanged || incomplete || !validation.valid) {
      logSolverRejection("service-validation", referencesChanged ? "REST_ONLY_CHANGED" : incomplete ? "MISSING_ACTIVE_DATE" : "RULES_INVALID", {
        issues: validation.issues,
      });
      throw new EscalaSolverError(referencesChanged ? "SOLVER_PROTECTED_RECORD_CHANGED" : incomplete ? "SOLVER_RESPONSE_INCOMPLETE" : "SOLVER_RULES_INVALID");
    }
  }
  let comparison = admission.comparison;
  if (result.status === "FEASIBLE" || result.status === "OPTIMAL") {
    const selected = selectDecemberCandidate(admission, proposalInput, qualityReference, origin, retainedReference, protectedRestSpacing);
    comparison = selected.comparison;
    if (comparison.selection === "REFERENCE_RETAINED") {
      proposalInput = parseEscalaInput(retainMonthlyCarry(contextual, selected.input));
      // Admission authenticates comparison; it does not replace operational protection.
      preserveDraftAssignments(proposalInput);
      validation = validateEscalaProposal(proposalInput, restProtection);
      if (
        !isOperationallyReusable(validation) ||
        !matchesHoursOnlyAssignments(current.input, proposalInput, hoursProtection) ||
        !matchesRestOnlyReferences(contextual, proposalInput.assignments, restProtection.lockedDays, officialFpre136EmployeeIds) ||
        manualAssignmentIssues(proposalInput, contextual.assignments).length
      )
        throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
      result = {
        status: "FEASIBLE",
        outcome: { kind: "REFERENCE_RETAINED" },
        assignments: proposalInput.assignments,
        wallTimeSeconds: result.wallTimeSeconds,
        message:
          "A nova alternativa perderia uma condição protegida. A proposta anterior verificada foi mantida integralmente. Confira a qualidade operacional antes de aplicar.",
      };
    }
  }
  if ((result.status === "FEASIBLE" || result.status === "OPTIMAL") && hasBlockingDecemberHolidayRest(contextual, proposalInput, !actor.admin))
    throw decemberHolidayRestConflict();
  if ((result.status === "FEASIBLE" || result.status === "OPTIMAL") && !preservesInheritedOpenHolidayRests(inheritedHolidayRests, proposalInput.assignments))
    throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
  // Recheck after selection, even for a terminal result with no proposal proof.
  const finalScope = await recheckEscalaGeneration(actor, id, expectedRevision);
  await requireCurrentMunicipalHolidays(actor.tenantId, proposalInput);
  const feasible = result.status === "FEASIBLE" || result.status === "OPTIMAL";
  const output = feasible
    ? restoreCheckedSaturdayClocks(saved.input, proposalInput, input => validateEscalaProposal(input, restProtection))
    : { input: proposalInput, validation };
  if (feasible) {
    await assertTrainingBoundary(db, actor.tenantId, id, output.input);
    result = { ...result, assignments: output.input.assignments };
  }
  const extra: EscalaCandidateResponse = { comparison };
  if ((result.status === "FEASIBLE" || result.status === "OPTIMAL") && isOperationallyReusable(validation)) {
    extra.candidateReceipt = issueCandidateReceipt(scope, qualityReference, contextual, output.input);
    const estimateNotice = protectedRestSpacing ? decemberEstimatedCoverageNotice(qualityReference, proposalInput) : undefined;
    if (estimateNotice) result = { ...result, message: `${result.message} ${estimateNotice}` };
  }
  return {
    result,
    proposalInput: output.input,
    validation: output.validation,
    preparation: prepared.preparation,
    ...extra,
    ...(result.status === "FEASIBLE" || result.status === "OPTIMAL" ? { proposalProof: signEscalaProposal(finalScope, output.input) } : {}),
  };
}
