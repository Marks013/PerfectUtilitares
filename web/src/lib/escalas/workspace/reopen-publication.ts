import { db, type ModelFields } from "@/lib/db";
import { EscalaError, lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { workforceDraftInfo } from "../workforce/global-workforce-binding";
import { getEscala } from "./service";
import { validateEscala } from "../validation/validation";

const stale = () => new EscalaError(409, "ESCALA_STALE_REVISION", "A versão da proposta mudou. Recarregue a escala antes de reabrir.");

export async function reopenEscalaPublication(actor: EscalaActor, id: string, expectedRevision: number) {
  const current = await getEscala(actor, id);
  const branchCode = current.input.branchCode;
  await requireEscalaCapability(actor, "workspace.reopen", branchCode);
  if (current.revision !== expectedRevision) throw stale();
  if (current.status !== "PUBLISHED") throw new EscalaError(409, "ESCALA_NOT_PUBLISHED", "Somente a publicação atual pode ser reaberta.");

  const revision = expectedRevision + 1,
    updatedAt = new Date();
  const validation = validateEscala(current.input);
  const provenance = actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
  const workforce = await db.transaction(async tx => {
    await lockEscalaAccess(tx, actor.tenantId);
    await requireEscalaCapability(actor, "workspace.reopen", branchCode, tx);
    const source = await tx.orm.public.EscalaRevision.select("status", "input", "approvedPolicyVersionId").first({
      tenantId: actor.tenantId,
      workspaceId: id,
      revision: expectedRevision,
    });
    if (source?.status !== "PUBLISHED") throw stale();
    if (!actor.admin) {
      if (!source.approvedPolicyVersionId)
        throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "O planejamento precisa de aprovação administrativa antes do acesso operacional.");
      await loadEscalaApproval(actor, source.approvedPolicyVersionId, tx, current.input);
    }
    const updated = await tx.orm.public.EscalaWorkspace.where({
      id,
      tenantId: actor.tenantId,
      branchCode,
      revision: expectedRevision,
      status: "PUBLISHED",
    }).updateAndCount({ revision, status: "DRAFT", updatedAt });
    if (updated !== 1) throw stale();
    await tx.orm.public.EscalaRevision.create({
      tenantId: actor.tenantId,
      workspaceId: id,
      revision,
      status: "DRAFT",
      input: source.input,
      createdById: actor.userId,
      approvedPolicyVersionId: source.approvedPolicyVersionId,
      ...provenance,
    });
    await tx.orm.public.AuditLog.create({
      userId: actor.userId,
      action: "REOPEN_PUBLICATION",
      entity: "EscalaWorkspace",
      entityId: id,
      metadata: {
        ...provenance,
        tenantId: actor.tenantId,
        revision,
        previousRevision: expectedRevision,
        approvedPolicyVersionId: source.approvedPolicyVersionId,
      } as ModelFields["AuditLog"]["metadata"],
    });
    const saved = await tx.orm.public.EscalaWorkspace.select("workforceState").first({ tenantId: actor.tenantId, id, revision });
    return workforceDraftInfo(tx, actor.tenantId, current.input, saved?.workforceState);
  });

  const { workforce: _publishedWorkforce, ...metadata } = current;
  return { ...metadata, revision, status: "DRAFT" as const, validation, updatedAt: updatedAt.toISOString(), ...(workforce ? { workforce } : {}) };
}
