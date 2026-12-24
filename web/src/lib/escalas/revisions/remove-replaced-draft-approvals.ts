import { and, or, type Transaction } from "@/lib/db";
import { jsonPathEquals } from "@/lib/db-sql";
import { EscalaError } from "../errors";

type DraftOrigin = { id: string; status: string; branchCode: string; startDate: string; endDate: string };
function retainedHistory() {
  return new EscalaError(
    409,
    "ESCALA_DELETE_DEPENDENCY",
    "A aprovação está ativa ou o histórico ainda é necessário para outro planejamento. Nenhum dado foi removido.",
  );
}

/** Run only inside the locked administrator deletion transaction. */
export async function removeReplacedDraftApprovals(tx: Transaction, tenantId: string, draft: DraftOrigin) {
  if (draft.status !== "DRAFT" || draft.startDate !== "2026-11-30" || draft.endDate !== "2027-01-03") throw retainedHistory();
  const scope = { tenantId, branchCode: draft.branchCode };
  const orm = tx.orm.public;
  const replacement = await orm.EscalaWorkspace.select("id").first({ ...scope, startDate: "2026-12-01", endDate: "2026-12-31" });
  if (!replacement) throw retainedHistory();

  const origins = { tenantId, originWorkspaceId: draft.id };
  const policies = await orm.EscalaBranchPolicyVersion.where(origins).select("id", "revokedAt", "branchCode", "startDate", "endDate").all();
  if (
    !policies.length ||
    policies.some(p => !p.revokedAt || p.branchCode !== draft.branchCode || p.startDate !== draft.startDate || p.endDate !== draft.endDate)
  )
    throw retainedHistory();
  const approvalIds = policies.map(p => p.id);
  const activePolicy = await orm.EscalaBranchPolicyVersion.select("id").first({
    ...scope,
    startDate: draft.startDate,
    endDate: draft.endDate,
    revokedAt: null,
  });
  // Same rule as assertNoOperationalPlanData: a cancel-requested calculation is never applied.
  const activeCalc = await orm.EscalaSolveOperation.where(operation =>
    and(operation.tenantId.eq(tenantId), operation.workspaceId.eq(draft.id), operation.state.in(["CREATED", "RUNNING"]), operation.expiresAt.gt(new Date())),
  )
    .select("id")
    .first();
  const reference = await orm.EscalaRevision.where((version, { fns }) =>
    and(
      version.tenantId.eq(tenantId),
      version.workspaceId.neq(draft.id),
      or(version.approvedPolicyVersionId.in(approvalIds), jsonPathEquals(fns, version.input, ["planningCalendarSource", "workspaceId"], draft.id)),
    ),
  )
    .select("id")
    .first();
  const team = await orm.EscalaImportedTeam.select("sourceWorkspaceId").first(scope);
  if (activePolicy || activeCalc || reference || team?.sourceWorkspaceId === draft.id) throw retainedHistory();

  // Break only the internal FK cycle. The caller removes these same revisions
  // in this transaction; no surviving revision loses its approval.
  await orm.EscalaRevision.where(version =>
    and(version.tenantId.eq(tenantId), version.workspaceId.eq(draft.id), version.status.eq("DRAFT"), version.approvedPolicyVersionId.in(approvalIds)),
  ).updateAndCount({ approvedPolicyVersionId: null });
  const removed = await orm.EscalaBranchPolicyVersion.where(policy =>
    and(policy.tenantId.eq(tenantId), policy.originWorkspaceId.eq(draft.id), policy.id.in(approvalIds), policy.revokedAt.isNotNull()),
  ).deleteAndCount();
  if (removed !== policies.length) throw retainedHistory();
}
