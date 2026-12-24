import { z } from "zod";
import { EscalaSolverError } from "./solver-errors";
import type { EscalaInput, EscalaSolveResult } from "../types";
import { decemberHolidayRestConflictMessage } from "../holidays/holiday-rest";
import { logSolverRejection } from "./solver-diagnostics";
import { EscalaError } from "../errors";
import type { SolverContext } from "./solver-context";
import { normalizeSkippedObjectives, resultSchema } from "./solver-result-schema";
import { restoreProcessorAssignments, verifyProcessorResult, type SolverTrace } from "./solver-response-checks";
import { selectSolverRoster } from "./solver-selection";
import { finishSolverProposal } from "./solver-outcome";

const unfinishedSpacingMessage = "A busca de presença não foi concluída. A grade salva foi mantida; o resultado não demonstra inviabilidade.";

/** Nenhuma resposta do processador é aceita sem conferência independente. */
export function processSolverResponse(
  context: SolverContext,
  {
    payload,
    refined,
    preparationSeconds,
    transportTimedOut,
  }: { payload: unknown; refined: EscalaInput; preparationSeconds: number; transportTimedOut: boolean },
): EscalaSolveResult {
  const { started, options, parsed, admittedDecemberOrigin, onRestSpacingProtected, holidayCompatible, holidayRepairRequired, policy, repairSpacing } = context;
  const trace: SolverTrace = { stage: "result-schema", reason: "SCHEMA_INVALID", details: undefined };
  try {
    const { rejectionStage, coverageReferenceAdvisory, ...result } = resultSchema.parse(payload);
    if (coverageReferenceAdvisory) {
      if (!policy.restSpacing || admittedDecemberOrigin) throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
      policy.restSpacing = false;
      policy.protectCoverage = false;
      policy.coverageMode = undefined;
    }
    if (result.optimization) result.optimization = normalizeSkippedObjectives(result.optimization);
    restoreProcessorAssignments(context, result, trace);
    verifyProcessorResult(context, result, trace);
    if (options?.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
    const fallbackRepair = policy.restSpacing && (result.status === "INFEASIBLE" || result.status === "UNKNOWN") ? repairSpacing(parsed) : parsed;
    if (options?.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
    const locallyRepaired = fallbackRepair !== parsed && holidayCompatible(fallbackRepair);
    if (result.status === "FEASIBLE" || result.status === "OPTIMAL" || locallyRepaired) {
      const selection = selectSolverRoster(context, { result, refined, trace, coverageReferenceAdvisory, fallbackRepair, locallyRepaired });
      return finishSolverProposal(context, selection, { result, refined, trace, preparationSeconds, transportTimedOut, coverageReferenceAdvisory });
    }
    if (policy.restSpacing) onRestSpacingProtected?.();
    if (result.status === "UNKNOWN")
      return {
        ...result,
        outcome: { kind: "SEARCH_UNFINISHED", reason: transportTimedOut ? "TIMED_OUT" : "SOLVER_UNKNOWN" },
        message: holidayRepairRequired
          ? decemberHolidayRestConflictMessage
          : policy.restSpacing && !transportTimedOut
            ? unfinishedSpacingMessage
            : result.message,
        wallTimeSeconds: transportTimedOut ? (performance.now() - started) / 1000 : result.wallTimeSeconds,
      };
    if (result.status === "INFEASIBLE")
      return {
        ...result,
        outcome: { kind: "PROVEN_INFEASIBLE", scope: policy.protectCoverage ? "PROTECTED_MODEL" : "SCENARIO" },
        ...(holidayRepairRequired
          ? { message: decemberHolidayRestConflictMessage }
          : policy.restSpacing
            ? { message: "O cálculo comprovou que não há solução no modelo com a cobertura protegida. A grade salva foi mantida." }
            : {}),
        ...(rejectionStage !== undefined ? { rejectionEvidence: rejectionStage === "SEARCH" ? "MODEL_PROOF" : "PRECHECK" } : {}),
      };
    return result;
  } catch (error) {
    if (!(error instanceof EscalaSolverError) || error.code !== "SOLVER_CANCELLED") {
      logSolverRejection(trace.stage, trace.reason, { ...trace.details, issues: error instanceof z.ZodError ? error.issues : trace.details?.issues });
    }
    if (
      error instanceof EscalaSolverError ||
      (error instanceof EscalaError && (error.code === "ESCALA_FROZEN_COVERAGE_REGRESSION" || error.code === "ESCALA_DECEMBER_HOLIDAY_REST_CONFLICT"))
    )
      throw error;
    if (trace.stage === "preservation") throw new EscalaSolverError("SOLVER_PROTECTED_RECORD_CHANGED");
    if (trace.reason === "MISSING_ACTIVE_DATE") throw new EscalaSolverError("SOLVER_RESPONSE_INCOMPLETE");
    throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
  }
}
