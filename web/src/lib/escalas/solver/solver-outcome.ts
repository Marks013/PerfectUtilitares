import { EscalaSolverError } from "./solver-errors";
import { escalaInputSchema } from "../schema";
import type { EscalaInput, EscalaSolveResult } from "../types";
import { retainMonthlyCarry } from "../monthly/monthly-carry-guard";
import { restPairSummary } from "../rest/rest-quality";
import { isOperationallyReusable, preservesAdmittedDecemberCoverage } from "../generation/roster-quality";
import { decemberHolidayRestConflict } from "../holidays/holiday-rest";
import { matchesHoursOnlyAssignments } from "../hours/hours-reference";
import { matchesRestOnlyReferences } from "../generation/generation";
import { preservesWorkbookHistory } from "../generation/generation-references";
import { EscalaError } from "../errors";
import { stableEscalaJson } from "../policy/operational-input-policy";

import { manualAssignmentIssues } from "../shift-catalog/manual-override";
import { assignmentKey } from "./solver-assignments";
import type { SolverContext } from "./solver-context";
import type { ProcessorResult } from "./solver-result-schema";
import type { SolverTrace } from "./solver-response-checks";
import type { SolverSelection } from "./solver-selection";
import { verifiedCompleteRoster } from "./solver-context";

const retainedSpacingMessage =
  "A busca não encontrou uma melhoria segura na presença dos setores e cargos. Mantivemos a grade verificada, sem alterar a cobertura, os bloqueios ou os afastamentos.";
const repairedSpacingMessage =
  "Ajustamos folgas na mesma semana para recuperar a presença na equipe, sem deixar novos setores ou cargos inteiros de folga nem perder cobertura protegida.";

/** Última conferência da grade escolhida e a resposta entregue a quem pediu o cálculo. */
export function finishSolverProposal(
  context: SolverContext,
  selection: SolverSelection,
  {
    result,
    refined,
    trace,
    preparationSeconds,
    transportTimedOut,
    coverageReferenceAdvisory,
  }: {
    result: ProcessorResult;
    refined: EscalaInput;
    trace: SolverTrace;
    preparationSeconds: number;
    transportTimedOut: boolean;
    coverageReferenceAdvisory: true | undefined;
  },
): EscalaSolveResult {
  const {
    started,
    options,
    parsed,
    withAdministrativeDays,
    onRestSpacingProtected,
    officialFpre136EmployeeIds,
    implicit,
    boundaryChanges,
    restProtection,
    hoursProtection,
    validateProposal,
    monthlyClocks,
    holidayCompatible,
    qualityReference,
    policy,
    assess,
    describeSpacing,
    preserveExcluded,
  } = context;
  const { selected, concentrationImproved, repairedSpacing, concentrationRepaired, balanceUsedAdvisoryPresence, monthlyValidation } = selection;
  let { retentionReason } = selection;
  trace.stage = "assignment-schema";
  trace.reason = "SCHEMA_INVALID";
  const finalInput = escalaInputSchema.parse(retainMonthlyCarry(parsed, { ...parsed, assignments: selected.input.assignments }));
  if (!preservesWorkbookHistory(parsed, finalInput.assignments)) {
    trace.stage = "preservation";
    trace.reason = "LOCK_CHANGED";
    throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
  }
  if (!holidayCompatible(finalInput)) {
    trace.stage = "independent-validation";
    trace.reason = "RULES_INVALID";
    throw decemberHolidayRestConflict();
  }
  if (manualAssignmentIssues(finalInput, parsed.assignments).length) {
    trace.stage = "independent-validation";
    trace.reason = "RULES_INVALID";
    throw new EscalaSolverError("SOLVER_RULES_INVALID");
  }
  const finalDays = new Map(finalInput.assignments.map(day => [`${day.employeeId}\0${day.date}`, day]));
  trace.stage = "preservation";
  trace.reason = "PROTECTED_ASSIGNMENT_CHANGED";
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
  trace.stage = "independent-validation";
  trace.reason = "RULES_INVALID";
  trace.details = { issues: finalValidation.issues };
  if (!operationallyReusable || !hoursOnlyMatches || !fixedReferencesMatch) {
    if (!hoursOnlyMatches || !fixedReferencesMatch) {
      trace.reason = !hoursOnlyMatches ? "HOURS_ONLY_CHANGED" : "REST_ONLY_CHANGED";
      throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
    }
    throw new EscalaSolverError("SOLVER_RULES_INVALID");
  }
  if (options?.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
  trace.stage = "result-recheck";
  trace.reason = "RECHECK_FAILED";
  trace.details = undefined;
  const finalMerit = assess(finalInput);
  if (policy.protectCoverage && !preservesAdmittedDecemberCoverage(finalMerit)) {
    trace.reason = finalMerit.reason;
    throw new EscalaError(
      422,
      "ESCALA_FROZEN_COVERAGE_REGRESSION",
      "A proposta não preservou a cobertura da referência de dezembro. A grade salva foi mantida.",
    );
  }
  if (policy.restSpacing) onRestSpacingProtected?.();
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
        policy.restSpacing ||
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
        policy.restSpacing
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
