import { enforcePersistentRateLimit } from "@/lib/api/security";
import { EscalaError, requireEscalaCapability, type EscalaActor } from "./access";
import type { EscalaApprovedCreationMetadata } from "./access-contracts";
import { decideEscalaPermission } from "./permissions";
import { isOperationallyReusable } from "./roster-quality";
import { getEscalaForRead, saveEscala } from "./service";
import { runGenerationOperation, solveOwner, startGenerationOperation } from "./solve-operations";
import type { EscalaWorkspace } from "./types";
import { WEEKLY_CONTINUITY_CONFLICT, weeklyContinuityConflicts } from "./weekly-continuity-feedback";

type MonthlyDraft = EscalaWorkspace & EscalaApprovedCreationMetadata & { openedExisting?: true };

/** The normal, revisioned generation and save flow, after the new draft commits. */
export async function completeMonthlyDraft(actor: EscalaActor, request: Request, saved: MonthlyDraft): Promise<MonthlyDraft> {
  const inheritance = saved.monthlyInheritance;
  if (!inheritance || saved.openedExisting || saved.status !== "DRAFT") return saved;
  const review = { ...saved, monthlyInheritance: { ...inheritance, status: "REVIEW" as const } };
  if (inheritance.sourceStatus !== "PUBLISHED" || !saved.canEdit || saved.input.generationMode === "HOURS_ONLY" || request.signal.aborted) return review;

  try {
    const context = await requireEscalaCapability(actor, "schedule.generate", saved.input.branchCode);
    if (!decideEscalaPermission(context, "workspace.save").allowed || !decideEscalaPermission(context, "schedule.apply").allowed)
      return review;
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-solver", limit: 6, windowMs: 120_000 });
    if (limited || request.signal.aborted) return review;

    const owner = solveOwner(request, actor);
    const { operationId } = await startGenerationOperation(actor, owner, saved.id, saved.revision);
    const proposal = await runGenerationOperation(actor, owner, operationId, saved.id, saved.revision, request.signal);
    if (!request.signal.aborted && proposal.result.status === "INFEASIBLE") {
      const specific = proposal.result.conflicts?.filter(conflict => conflict.code === WEEKLY_CONTINUITY_CONFLICT);
      const conflicts = specific?.length ? specific : weeklyContinuityConflicts(saved.input, saved.validation?.issues ?? []);
      if (conflicts.length) return { ...review, monthlyInheritance: { ...review.monthlyInheritance, continuityConflicts: conflicts } };
    }
    if (request.signal.aborted || (proposal.result.status !== "FEASIBLE" && proposal.result.status !== "OPTIMAL")
      || !proposal.proposalProof || !isOperationallyReusable(proposal.validation)) return review;

    const complete = await saveEscala(actor, saved.id, saved.revision, proposal.proposalInput, false, { proposalProof: proposal.proposalProof });
    return { ...complete, monthlyInheritance: { ...inheritance, status: isOperationallyReusable(complete.validation) ? "READY" : "REVIEW" } };
  } catch (error) {
    if (request.signal.aborted) return review;
    console.warn({ event: "escala_monthly_auto_completion_stopped", status: error instanceof EscalaError ? error.status : undefined });
    // The initial draft is already stored. Recheck access and return the current
    // revision, including if another session changed it during the calculation.
    return { ...await getEscalaForRead(actor, saved.id), monthlyInheritance: review.monthlyInheritance };
  }
}
