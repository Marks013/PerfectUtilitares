import { enforcePersistentRateLimit } from "@/lib/api/security";
import { EscalaError, requireEscalaCapability, type EscalaActor } from "../access/access";
import type { EscalaApprovedCreationMetadata, EscalaMonthlyInheritance } from "../access/access-contracts";
import { decideEscalaPermission } from "../access/permissions";
import { isOperationallyReusable } from "../generation/roster-quality";
import { getEscalaForRead, saveEscala } from "../workspace/service";
import { runGenerationOperation, solveOwner, startGenerationOperation } from "../solver/solve-operations";
import type { EscalaWorkspace } from "../types";
import { WEEKLY_CONTINUITY_CONFLICT, weeklyContinuityConflicts } from "../generation/weekly-continuity-feedback";

type MonthlyDraft = EscalaWorkspace & EscalaApprovedCreationMetadata & { openedExisting?: true };

/** The normal, revisioned generation and save flow, after the new draft commits. */
export async function completeMonthlyDraft(actor: EscalaActor, request: Request, saved: MonthlyDraft): Promise<MonthlyDraft> {
  const inheritance = saved.monthlyInheritance;
  if (!inheritance || saved.openedExisting || saved.status !== "DRAFT") return saved;
  const review = { ...saved, monthlyInheritance: { ...inheritance, status: "REVIEW" as const } };
  const stop = (reviewReason: NonNullable<EscalaMonthlyInheritance["reviewReason"]>, retryAfterSeconds?: number) => ({
    ...review,
    monthlyInheritance: { ...review.monthlyInheritance, reviewReason, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) },
  });
  if (inheritance.sourceStatus !== "PUBLISHED") return stop("UNPUBLISHED");
  if (!saved.canEdit) return stop("ACCESS");
  if (saved.input.generationMode === "HOURS_ONLY") return stop("HOURS_ONLY");
  if (request.signal.aborted) return stop("INTERRUPTED");

  try {
    const context = await requireEscalaCapability(actor, "schedule.generate", saved.input.branchCode);
    if (!decideEscalaPermission(context, "workspace.save").allowed || !decideEscalaPermission(context, "schedule.apply").allowed) return stop("ACCESS");
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-solver", limit: 6, windowMs: 120_000 });
    if (limited) {
      const seconds = Number(limited.headers.get("Retry-After"));
      return stop("RATE_LIMIT", Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined);
    }
    if (request.signal.aborted) return stop("INTERRUPTED");

    const owner = solveOwner(request, actor);
    const { operationId } = await startGenerationOperation(actor, owner, saved.id, saved.revision);
    const proposal = await runGenerationOperation(actor, owner, operationId, saved.id, saved.revision, request.signal);
    if (!request.signal.aborted && proposal.result.status === "INFEASIBLE") {
      const specific = proposal.result.conflicts?.filter(conflict => conflict.code === WEEKLY_CONTINUITY_CONFLICT);
      const conflicts = specific?.length ? specific : weeklyContinuityConflicts(saved.input, saved.validation?.issues ?? []);
      return {
        ...review,
        monthlyInheritance: { ...review.monthlyInheritance, reviewReason: "CONFLICT", ...(conflicts.length ? { continuityConflicts: conflicts } : {}) },
      };
    }
    if (request.signal.aborted) return stop("INTERRUPTED");
    if (
      (proposal.result.status !== "FEASIBLE" && proposal.result.status !== "OPTIMAL") ||
      !proposal.proposalProof ||
      !isOperationallyReusable(proposal.validation)
    )
      return stop("INCOMPLETE");

    const complete = await saveEscala(actor, saved.id, saved.revision, proposal.proposalInput, false, { proposalProof: proposal.proposalProof });
    return {
      ...complete,
      monthlyInheritance: isOperationallyReusable(complete.validation) ? { ...inheritance, status: "READY" } : stop("INCOMPLETE").monthlyInheritance,
    };
  } catch (error) {
    if (request.signal.aborted) return stop("INTERRUPTED");
    console.warn({ event: "escala_monthly_auto_completion_stopped", status: error instanceof EscalaError ? error.status : undefined });
    // The initial draft is already stored. Recheck access and return the current
    // revision, including if another session changed it during the calculation.
    const reason = error instanceof EscalaError && (error.status === 401 || error.status === 403) ? "ACCESS" : "TECHNICAL";
    return { ...(await getEscalaForRead(actor, saved.id)), monthlyInheritance: stop(reason).monthlyInheritance };
  }
}
