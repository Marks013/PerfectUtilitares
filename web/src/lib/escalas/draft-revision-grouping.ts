import type { Prisma } from "@/generated/prisma/client";
import type { EscalaActor } from "./access";

/**
 * Consecutive ordinary autosaves by the same person on the same draft share one stored revision.
 * The workspace revision number still advances on every save, so the client's conflict check,
 * undo and draft recovery keep the numbering they expect; only the intermediate row is replaced.
 * Pending owner decision 6 proposes 2 to 5 minutes; 3 minutes sits in the middle of that range.
 */
export const AUTOSAVE_GROUP_WINDOW_MS = 3 * 60_000;

/** Only the plain SAVE command of a draft is an autosave. Generate, apply, import and publish stay milestones. */
export function isAutosaveCandidate({ publish, optionCount, status, approvalChanged }: {
  publish: boolean; optionCount: number; status: string; approvalChanged: boolean;
}): boolean {
  return !publish && optionCount === 0 && status === "DRAFT" && !approvalChanged;
}

/**
 * Removes the previous revision when it is an ordinary autosave from the same person and session,
 * recent, still a draft, and referenced by nothing (holiday hours, approval origin). Runs inside the
 * save transaction, before the new revision row is created. Returns whether a row was replaced.
 */
export async function replaceGroupedAutosave(tx: Prisma.TransactionClient, { actor, workspaceId, previousRevision, approvalId, now }: {
  actor: EscalaActor; workspaceId: string; previousRevision: number; approvalId: string | null; now: Date;
}): Promise<boolean> {
  if (!actor.userId) return false;
  const previous = await tx.escalaRevision.findUnique({
    where: { tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId, revision: previousRevision } },
    select: { id: true, autosave: true, status: true, createdById: true, moduleSessionId: true, approvedPolicyVersionId: true, createdAt: true,
      _count: { select: { holidayWorkHours: true, policyOrigins: true } } },
  });
  if (!previous?.autosave || previous.status !== "DRAFT" || previous.createdById !== actor.userId
    || (previous.moduleSessionId ?? null) !== (actor.moduleSessionId ?? null)
    || (previous.approvedPolicyVersionId ?? null) !== approvalId
    || now.getTime() - previous.createdAt.getTime() > AUTOSAVE_GROUP_WINDOW_MS || now < previous.createdAt
    || previous._count.holidayWorkHours || previous._count.policyOrigins) return false;
  const removed = await tx.escalaRevision.deleteMany({ where: { id: previous.id, tenantId: actor.tenantId, autosave: true, status: "DRAFT" } });
  return removed.count === 1;
}
