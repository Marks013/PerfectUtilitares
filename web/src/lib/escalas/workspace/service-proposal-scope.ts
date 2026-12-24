import { createHash } from "node:crypto";
import { db, type DatabaseExecutor } from "@/lib/db";
import { EscalaError, type EscalaActor } from "../access/access";
import { logSolverRejection } from "../solver/solver-diagnostics";
import { checkWorkforceReady } from "../workforce/global-workforce-binding";
import type { EscalaWorkspace } from "../types";
import { requireEscalaCapability } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { stableEscalaJson } from "../policy/operational-input-policy";
import type { EscalaProposalScope } from "../solver/proposal-proof";
import { assertRevision } from "./service-shared";
import { getEscala } from "./service-read";

export async function proposalScope(
  actor: EscalaActor,
  current: EscalaWorkspace & { approvedPolicyVersionId: string | null },
  executor: DatabaseExecutor = db,
): Promise<EscalaProposalScope> {
  if (!actor.moduleSessionId && !actor.accountSessionId)
    throw new EscalaError(401, "ESCALA_ACCESS_REQUIRED", "Entre novamente para obter uma proposta vinculada à sua sessão.");
  const context = await requireEscalaCapability(actor, "schedule.generate", current.input.branchCode, executor);
  const policy = await executor.orm.public.EscalaModuleAccessPolicy.select("version").first({ tenantId: actor.tenantId });
  if (current.approvedPolicyVersionId) await loadEscalaApproval(actor, current.approvedPolicyVersionId, executor, current.input);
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
