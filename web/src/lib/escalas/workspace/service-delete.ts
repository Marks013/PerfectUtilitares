import { db, type ModelFields } from "@/lib/db";
import { branchPermission, EscalaError, requireEscalaPermission, type EscalaActor } from "../access/access";
import { removeReplacedDraftApprovals } from "../revisions/remove-replaced-draft-approvals";
import { assertNoExternalPlanReferences, assertNoOperationalPlanData, assertPublishedPlanCanBeDeleted } from "./deletion-dependencies.server";
import { assertCanDeleteTrainingDraft } from "../training/training-draft-guard";
import { lockEscalaAccess, requireEscalaCapability } from "../access/access";
import { preserveLatestEscalaImportedTeamBeforeDelete } from "../imports/latest-imported-team";
import { actorProvenance } from "./service-shared";

/** Explicit deletion; FK Restrict requires removing the exact revisions in the same transaction. */
export async function deleteEscala(actor: EscalaActor, id: string, expectedRevision: number) {
  await requireEscalaCapability(actor, "workspace.delete");
  const row = await db.orm.public.EscalaWorkspace.first({ id, tenantId: actor.tenantId });
  if (!row) throw new EscalaError(404, "ESCALA_NOT_FOUND", "Planejamento não encontrado nesta empresa.");
  const permission = await branchPermission(actor, row.branchCode);
  requireEscalaPermission(permission, "edit");
  if (row.revision !== expectedRevision) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou. Recarregue antes de excluir.");
  await db.transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "workspace.delete", undefined, tx);
      const lockKey = `escalas-publication:${JSON.stringify([actor.tenantId, row.branchCode])}`;
      await tx.execute(tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.affectedCount().build());
      const current = await tx.orm.public.EscalaWorkspace.first({ id, tenantId: actor.tenantId });
      if (!current || current.revision !== expectedRevision)
        throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou durante a exclusão. Recarregue a lista.");
      await assertCanDeleteTrainingDraft(tx, actor.tenantId, id, expectedRevision);
      const published = await tx.orm.public.EscalaRevision.where({ tenantId: actor.tenantId, workspaceId: id, status: "PUBLISHED" })
        .orderBy(revision => revision.revision.desc())
        .select("revision")
        .first();
      if (published) requireEscalaPermission(permission, "publish");
      await assertNoExternalPlanReferences(tx, current);
      const { n: approvalOrigins } = await tx.orm.public.EscalaBranchPolicyVersion.where({ tenantId: actor.tenantId, originWorkspaceId: id }).aggregate(a => ({
        n: a.count(),
      }));
      if (approvalOrigins && (!actor.admin || published))
        throw new EscalaError(
          409,
          "ESCALA_DELETE_DEPENDENCY",
          published
            ? "Este planejamento publicado originou a configuração aprovada da filial; o histórico de aprovação é preservado."
            : "Este rascunho originou uma configuração aprovada da filial. Só um administrador pode excluí-lo.",
        );
      await assertNoOperationalPlanData(tx, current);
      if (approvalOrigins) await removeReplacedDraftApprovals(tx, actor.tenantId, current);
      if (published) await assertPublishedPlanCanBeDeleted(tx, current);
      await preserveLatestEscalaImportedTeamBeforeDelete(tx, actor.tenantId, row.branchCode, id);
      await tx.orm.public.EscalaRevision.where({ tenantId: actor.tenantId, workspaceId: id }).deleteAndCount();
      const deleted = await tx.orm.public.EscalaWorkspace.where({ tenantId: actor.tenantId, id, revision: expectedRevision }).deleteAndCount();
      if (deleted !== 1) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou durante a exclusão. Nenhum dado foi removido.");
      await tx.orm.public.AuditLog.create({
        userId: actor.userId,
        action: "DELETE",
        entity: "EscalaWorkspace",
        entityId: id,
        metadata: {
          ...actorProvenance(actor),
          tenantId: actor.tenantId,
          revision: expectedRevision,
          branchCode: current.branchCode,
          startDate: current.startDate,
          endDate: current.endDate,
          lastPublishedRevision: published?.revision ?? null,
        } as ModelFields["AuditLog"]["metadata"],
      });
    },
    { isolationLevel: "ReadCommitted", timeout: 15000 },
  );
  return { deletedId: id };
}
