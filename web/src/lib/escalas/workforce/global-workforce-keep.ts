import { db, type ModelFields } from "@/lib/db";
import { EscalaError, lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { parseWorkforceDraftState, readWorkforceForDraft } from "./global-workforce-draft";
import { getEscalaForRead } from "../workspace/service";

const emptyState = (baseRevision: number) => ({ baseRevision, managedAbsenceKeys: [], managedEmploymentEnds: [] });

/**
 * Escape hatch when the Base Global cannot be projected onto a draft (409 conflict): keeps the draft exactly as saved,
 * marks the current base as seen and leaves every pending difference to be fixed by hand in the grid.
 */
export async function keepEscalaWorkforceDraft(actor: EscalaActor, id: string, expectedRevision: number) {
  const workspace = await getEscalaForRead(actor, id);
  if (workspace.revision !== expectedRevision || workspace.status !== "DRAFT") {
    throw new EscalaError(409, "ESCALA_STALE_REVISION", "O rascunho mudou. Reabra a revisão atual.");
  }
  const branch = workspace.input.branchCode;
  await db.transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "workspace.save", branch, tx);
      const where = { id, tenantId: actor.tenantId, branchCode: branch, revision: expectedRevision, status: "DRAFT" };
      const row = await tx.orm.public.EscalaWorkspace.select("workforceState").first(where);
      if (!row) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O rascunho mudou. Reabra a revisão atual.");
      const base = await readWorkforceForDraft(tx, actor.tenantId, branch);
      if (!base) throw new EscalaError(409, "ESCALA_WORKFORCE_SYNC_UNAVAILABLE", "A Base Global está indisponível para esta filial.");
      let state: ReturnType<typeof parseWorkforceDraftState> = null;
      try {
        state = parseWorkforceDraftState(row.workforceState);
      } catch {
        state = null;
      }
      const next = { ...(state ?? emptyState(base.revision)), baseRevision: base.revision };
      const updated = await tx.orm.public.EscalaWorkspace.where(where).updateAndCount({
        workforceState: next as ModelFields["EscalaWorkspace"]["workforceState"],
      });
      if (updated !== 1) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O rascunho mudou. Reabra a revisão atual.");
      await tx.orm.public.AuditLog.create({
        userId: actor.userId,
        entity: "EscalaWorkspace",
        entityId: id,
        action: "KEEP_WORKFORCE_DRAFT",
        metadata: { tenantId: actor.tenantId, revision: expectedRevision, workforceRevision: base.revision },
      });
    },
    { isolationLevel: "ReadCommitted", timeout: 15000 },
  );
  return getEscalaForRead(actor, id);
}
