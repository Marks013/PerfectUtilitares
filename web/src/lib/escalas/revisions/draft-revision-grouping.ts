import { and, type Transaction } from "@/lib/db";
import { jsonPathEquals } from "@/lib/db-sql";
import type { EscalaActor } from "../access/access";

/**
 * Consecutive ordinary autosaves by the same person on the same draft share one stored revision.
 * The workspace revision number still advances on every save, so the client's conflict check,
 * undo and draft recovery keep the numbering they expect; only the intermediate row is replaced.
 * Pending owner decision 6 proposes 2 to 5 minutes; 3 minutes sits in the middle of that range.
 */
export const AUTOSAVE_GROUP_WINDOW_MS = 3 * 60_000;

/** Only the plain SAVE command of a draft is an autosave. Generate, apply, import and publish stay milestones. */
export function isAutosaveCandidate({
  publish,
  optionCount,
  status,
  approvalChanged,
}: {
  publish: boolean;
  optionCount: number;
  status: string;
  approvalChanged: boolean;
}): boolean {
  return !publish && optionCount === 0 && status === "DRAFT" && !approvalChanged;
}

/**
 * Removes the previous revision when it is an ordinary autosave from the same person and session,
 * recent, still a draft, and referenced by nothing (holiday hours, approval origin). Runs inside the
 * save transaction, before the new revision row is created. Returns whether a row was replaced.
 */
export async function replaceGroupedAutosave(
  tx: Transaction,
  {
    actor,
    workspaceId,
    previousRevision,
    approvalId,
    now,
  }: {
    actor: EscalaActor;
    workspaceId: string;
    previousRevision: number;
    approvalId: string | null;
    now: Date;
  },
): Promise<boolean> {
  if (!actor.userId) return false;
  const orm = tx.orm.public;
  const previous = await orm.EscalaRevision.select("id", "autosave", "status", "createdById", "moduleSessionId", "approvedPolicyVersionId", "createdAt")
    .include("holidayWorkHours", rows => rows.count())
    .include("policyOrigins", rows => rows.count())
    .first({ tenantId: actor.tenantId, workspaceId, revision: previousRevision });
  if (
    !previous?.autosave ||
    previous.status !== "DRAFT" ||
    previous.createdById !== actor.userId ||
    (previous.moduleSessionId ?? null) !== (actor.moduleSessionId ?? null) ||
    (previous.approvedPolicyVersionId ?? null) !== approvalId ||
    now.getTime() - previous.createdAt.getTime() > AUTOSAVE_GROUP_WINDOW_MS ||
    now < previous.createdAt ||
    previous.holidayWorkHours ||
    previous.policyOrigins
  )
    return false;
  // Same protections as the retention job: another planning may pin this exact revision as its calendar origin,
  // and an imported team may point at it. Replacing it would leave those references dangling.
  const calendarOrigin = await orm.EscalaRevision.where(row => and(row.tenantId.eq(actor.tenantId), row.workspaceId.neq(workspaceId)))
    .where((row, { fns }) =>
      and(
        jsonPathEquals(fns, row.input, ["planningCalendarSource", "workspaceId"], workspaceId),
        jsonPathEquals(fns, row.input, ["planningCalendarSource", "revision"], previousRevision),
      ),
    )
    .select("id")
    .first();
  if (calendarOrigin) return false;
  const importedTeam = await orm.EscalaImportedTeam.select("sourceRevision").first({
    tenantId: actor.tenantId,
    sourceWorkspaceId: workspaceId,
    sourceRevision: previousRevision,
  });
  if (importedTeam) return false;
  const removed = await orm.EscalaRevision.where({ id: previous.id, tenantId: actor.tenantId, autosave: true, status: "DRAFT" }).deleteAndCount();
  return removed === 1;
}
