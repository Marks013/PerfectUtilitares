import type { Prisma } from "@/generated/prisma/client";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { EscalaError, type EscalaActor } from "./access/access";
import { logSolverRejection } from "./solver/solver-diagnostics";
import { checkWorkforceReady } from "./workforce/global-workforce-binding";
import type { EscalaWorkspace } from "./types";
import { requireEscalaCapability } from "./access/access";
import { loadEscalaApproval } from "./approved-policy-service";
import { stableEscalaJson } from "./operational-input-policy";
import type { EscalaProposalScope } from "./solver/proposal-proof";
import { assertRevision } from "./service-shared";
import { getEscala } from "./service-read";

export async function proposalScope(
  actor: EscalaActor,
  current: EscalaWorkspace & { approvedPolicyVersionId: string | null },
  db: Prisma.TransactionClient = prisma,
): Promise<EscalaProposalScope> {
  if (!actor.moduleSessionId && !actor.accountSessionId)
    throw new EscalaError(401, "ESCALA_ACCESS_REQUIRED", "Entre novamente para obter uma proposta vinculada à sua sessão.");
  const context = await requireEscalaCapability(actor, "schedule.generate", current.input.branchCode, db);
  const policy = await db.escalaModuleAccessPolicy.findUnique({ where: { tenantId: actor.tenantId }, select: { version: true } });
  if (current.approvedPolicyVersionId) await loadEscalaApproval(actor, current.approvedPolicyVersionId, db, current.input);
  const principal = context.principal;
  return {
    tenantId: actor.tenantId,
    principal: `${principal?.kind}:${principal?.id}`,
    session: actor.moduleSessionId ?? actor.accountSessionId ?? "",
    workspaceId: current.id,
    revision: current.revision,
    approvalId: current.approvedPolicyVersionId,
    accessVersion: createHash("sha256")
      .update(stableEscalaJson({ context, policyVersion: policy?.version ?? 0, accountSecurityVersion: actor.accountSecurityVersion }))
      .digest("hex"),
  };
}

/** Reauthorize generation delivery independently of its status or proof. */
export async function recheckEscalaGeneration(actor: EscalaActor, id: string, expectedRevision: number): Promise<EscalaProposalScope> {
  const latest = await getEscala(actor, id);
  try {
    assertRevision(latest, expectedRevision);
    checkWorkforceReady(latest);
  } catch (error) {
    logSolverRejection("service-recheck", "RECHECK_FAILED");
    throw error;
  }
  return proposalScope(actor, latest);
}
