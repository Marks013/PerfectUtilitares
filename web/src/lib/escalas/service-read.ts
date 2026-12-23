import { prisma } from "@/lib/prisma";
import { branchPermission, EscalaError, type EscalaActor } from "./access/access";
import { workforceDraftInfo } from "./workforce/global-workforce-binding";
import type { EscalaWorkspace } from "./types";
import { loadEscalaApproval, hasCarriedApproval } from "./approved-policy-service";
import type { EscalaWorkspaceAccessMetadata } from "./access/access-contracts";
import { savedWorkspaceView } from "./saved-workspace-view";
import { parseEscalaInput } from "./service-shared";

// Branch authorization permits work on the current revision; unpublished historical drafts retain their approval rules.
export function getEscalaForRead(actor: EscalaActor, id: string) {
  return loadEscala(actor, id, undefined, "CONSULTATION");
}
export function getEscala(actor: EscalaActor, id: string, revision?: number) {
  return loadEscala(actor, id, revision, "STRICT");
}
export function getEscalaForOperationalReport(actor: EscalaActor, id: string, revision: number) {
  return loadEscala(actor, id, revision, "REPORT");
}

async function loadEscala(
  actor: EscalaActor,
  id: string,
  revision: number | undefined,
  purpose: "STRICT" | "CONSULTATION" | "REPORT",
): Promise<EscalaWorkspace & EscalaWorkspaceAccessMetadata> {
  const row = await prisma.escalaWorkspace.findFirst({ where: { id, tenantId: actor.tenantId } });
  if (!row) throw new EscalaError(404, "ESCALA_NOT_FOUND", "Escala não encontrada.");
  const permission = await branchPermission(actor, row.branchCode);
  const version = await prisma.escalaRevision.findUnique({
    where: {
      tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId: row.id, revision: revision ?? row.revision },
    },
  });
  if (purpose === "REPORT" && (!version || (version.status !== "PUBLISHED" && version.revision !== row.revision))) {
    throw new EscalaError(409, "ESCALA_INVALID_OPERATIONAL_SELECTION", "A revisão selecionada mudou.");
  }
  if (!version) throw new EscalaError(404, "ESCALA_REVISION_NOT_FOUND", "Versão da escala não encontrada.");
  if (!actor.admin && version.status !== "PUBLISHED" && !version.approvedPolicyVersionId && version.revision !== row.revision) {
    throw new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "O planejamento precisa de aprovação administrativa antes do acesso operacional.");
  }
  const input = parseEscalaInput(version.input);
  const linkedApproval =
    !actor.admin && version.status === "DRAFT" && version.approvedPolicyVersionId
      ? await prisma.escalaBranchPolicyVersion.findFirst({
          where: { tenantId: actor.tenantId, id: version.approvedPolicyVersionId },
          select: { revokedAt: true, snapshot: true },
        })
      : null;
  let unavailable = Boolean(linkedApproval?.revokedAt);
  if (version.approvedPolicyVersionId && linkedApproval && !unavailable && hasCarriedApproval(linkedApproval.snapshot)) {
    try {
      await loadEscalaApproval(actor, version.approvedPolicyVersionId, prisma, input);
    } catch (error) {
      if (!(error instanceof EscalaError) || (error.status !== 403 && error.status !== 409)) throw error;
      unavailable = true;
    }
  }
  if (unavailable && purpose !== "CONSULTATION")
    throw new EscalaError(409, "ESCALA_CONFIG_REVOKED", "A configuração não está mais vigente. Consulte o administrador.");
  const effectivePermission =
    unavailable || (version.status === "PUBLISHED" && version.revision !== row.revision) ? { canEdit: false, canPublish: false } : permission;
  let workforce: EscalaWorkspace["workforce"];
  if (version.status === "DRAFT" && version.revision === row.revision) {
    workforce = await workforceDraftInfo(prisma, actor.tenantId, input, row.workforceState);
  } else if (version.status === "PUBLISHED" && Array.isArray(version.restHiddenEmployeeIds)) {
    const ids = new Set(input.employees.map(person => person.id));
    const hidden = version.restHiddenEmployeeIds.filter((id): id is string => typeof id === "string" && ids.has(id));
    if (hidden.length) workforce = { needsSync: false, openEndedAbsenceEmployeeIds: hidden };
  }
  return {
    ...savedWorkspaceView({ ...row, revision: version.revision, status: version.status, updatedAt: version.createdAt }, input, effectivePermission),
    approvedPolicyVersionId: version.approvedPolicyVersionId,
    ...(unavailable ? { approvedPolicyRevoked: true as const } : {}),
    ...(workforce ? { workforce } : {}),
  };
}
