import { prisma } from "@/lib/prisma";
import { branchPermission, EscalaError, requireEscalaPermission, type EscalaActor } from "./access/access";
import { removeReplacedDraftApprovals } from "./remove-replaced-draft-approvals";
import { assertNoExternalPlanReferences, assertNoOperationalPlanData, assertPublishedPlanCanBeDeleted } from "./deletion-dependencies.server";
import { assertCanDeleteTrainingDraft } from "./training/training-draft-guard";
import { lockEscalaAccess, requireEscalaCapability } from "./access/access";
import { preserveLatestEscalaImportedTeamBeforeDelete } from "./imports/latest-imported-team";
import { actorProvenance } from "./service-shared";

/** Explicit deletion; FK Restrict requires removing the exact revisions in the same transaction. */
export async function deleteEscala(actor: EscalaActor, id: string, expectedRevision: number) {
  await requireEscalaCapability(actor, "workspace.delete");
  const row = await prisma.escalaWorkspace.findFirst({ where: { id, tenantId: actor.tenantId } });
  if (!row) throw new EscalaError(404, "ESCALA_NOT_FOUND", "Planejamento não encontrado nesta empresa.");
  const permission = await branchPermission(actor, row.branchCode);
  requireEscalaPermission(permission, "edit");
  if (row.revision !== expectedRevision) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou. Recarregue antes de excluir.");
  await prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "workspace.delete", undefined, tx);
      const lockKey = `escalas-publication:${JSON.stringify([actor.tenantId, row.branchCode])}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      const current = await tx.escalaWorkspace.findFirst({ where: { id, tenantId: actor.tenantId } });
      if (!current || current.revision !== expectedRevision)
        throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou durante a exclusão. Recarregue a lista.");
      await assertCanDeleteTrainingDraft(tx, actor.tenantId, id, expectedRevision);
      const published = await tx.escalaRevision.findFirst({
        where: { tenantId: actor.tenantId, workspaceId: id, status: "PUBLISHED" },
        orderBy: { revision: "desc" },
        select: { revision: true },
      });
      if (published) requireEscalaPermission(permission, "publish");
      await assertNoExternalPlanReferences(tx, current);
      const approvalOrigins = await tx.escalaBranchPolicyVersion.count({ where: { tenantId: actor.tenantId, originWorkspaceId: id } });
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
      await tx.escalaRevision.deleteMany({ where: { tenantId: actor.tenantId, workspaceId: id } });
      const deleted = await tx.escalaWorkspace.deleteMany({ where: { tenantId: actor.tenantId, id, revision: expectedRevision } });
      if (deleted.count !== 1) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou durante a exclusão. Nenhum dado foi removido.");
      await tx.auditLog.create({
        data: {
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
          },
        },
      });
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
  return { deletedId: id };
}
