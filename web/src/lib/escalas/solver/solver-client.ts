import { EscalaSolverError } from "./solver-errors";
import { dateRange } from "../dates";
import type { EscalaInput, EscalaSolveResult } from "../types";
import { refineRoster } from "../generation/roster-refinement";
import { preservesAdmittedDecemberCoverage, selectVerifiedRoster } from "../generation/roster-quality";
import { logSolverRejection } from "./solver-diagnostics";
export { EscalaSolverError } from "./solver-errors";
import { assignmentKey } from "./solver-assignments";
import { createSolverContext, type SolveEscalaOptions } from "./solver-context";
import { requestSolverProposal } from "./solver-request";
import { processSolverResponse } from "./solver-response";

export async function solveEscala(input: EscalaInput, options?: SolveEscalaOptions): Promise<EscalaSolveResult> {
  const started = performance.now();
  const context = createSolverContext(input, options, started);
  const {
    parsed,
    admittedDecemberOrigin,
    implicit,
    restore,
    searchInput,
    restProtection,
    preservesReducedClocks,
    validateProposal,
    monthlyClocks,
    holidayCompatible,
    canReuseRoster,
    holidayRepairRequired,
    qualityReference,
    policy,
    assess,
  } = context;
  // Cheap verified day exchanges seed the bounded optimizer without changing its staffing target.
  if (options?.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
  let refined: EscalaInput;
  try {
    // Clock-only generation must compare against the original days, even if moving rest days could improve their spacing.
    const searched = policy.restSpacing || parsed.generationMode === "HOURS_ONLY" ? searchInput : refineRoster(searchInput);
    const local = searched === searchInput ? parsed : implicit.size ? { ...searched, assignments: searched.assignments.map(restore) } : searched;
    const proposal = monthlyClocks.accepts(local.assignments) && preservesReducedClocks(local.assignments) ? local : parsed;
    refined =
      policy.restSpacing || parsed.generationMode === "HOURS_ONLY" || !holidayCompatible(proposal)
        ? parsed
        : canReuseRoster(parsed)
          ? selectVerifiedRoster(parsed, proposal, undefined, qualityReference, policy.coverageMode, false, restProtection).input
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
  const { payload, transportTimedOut } = await requestSolverProposal(context, refined);
  return processSolverResponse(context, { payload, refined, preparationSeconds, transportTimedOut });
}
