import { and, db, or } from "@/lib/db";
import { isDecember2026Cutover } from "../calendar/planning-calendar";

const legacyDecember = { startDate: "2026-11-30", endDate: "2027-01-03" } as const;

type ListedDraft = { id: string; status: string; branchCode: string; startDate: string; endDate: string };

/** Hide replaced drafts only from the active list; keep all revisions and policy origins. */
export async function excludeSupersededDecemberDrafts<T extends ListedDraft>(tenantId: string, rows: T[]): Promise<T[]> {
  const replacedBranches = new Set(
    rows
      .filter(row =>
        isDecember2026Cutover({
          ...row,
          planningWeekStartsOn: "SUNDAY",
        }),
      )
      .map(row => row.branchCode),
  );
  const legacy = rows.filter(
    row =>
      row.status === "DRAFT" && row.startDate === legacyDecember.startDate && row.endDate === legacyDecember.endDate && replacedBranches.has(row.branchCode),
  );
  if (!legacy.length) return rows;

  const policies = await db.orm.public.EscalaBranchPolicyVersion.where(policy =>
    and(
      policy.tenantId.eq(tenantId),
      policy.startDate.eq(legacyDecember.startDate),
      policy.endDate.eq(legacyDecember.endDate),
      policy.branchCode.in([...new Set(legacy.map(row => row.branchCode))]),
    ),
  )
    .select("branchCode", "originWorkspaceId", "revokedAt")
    .all();
  const activeBranches = new Set(policies.filter(policy => policy.revokedAt === null).map(policy => policy.branchCode));
  const revokedOrigins = new Set(policies.filter(policy => policy.revokedAt !== null).map(policy => policy.originWorkspaceId));
  const candidates = legacy.filter(row => revokedOrigins.has(row.id) && !activeBranches.has(row.branchCode));
  if (!candidates.length) return rows;

  // A previously published or actively linked revision keeps the workspace visible.
  const hidden = await db.orm.public.EscalaWorkspace.where(plan =>
    and(
      plan.tenantId.eq(tenantId),
      plan.id.in(candidates.map(row => row.id)),
      plan.status.eq("DRAFT"),
      plan.revisions.some(version => version.policyOrigins.some(policy => policy.revokedAt.isNotNull())),
      plan.revisions.none(version =>
        or(
          version.status.eq("PUBLISHED"),
          version.policyOrigins.some(policy => policy.revokedAt.isNull()),
          version.approvedPolicyVersion.some(policy => policy.revokedAt.isNull()),
        ),
      ),
    ),
  )
    .select("id")
    .all();
  const hiddenIds = new Set(hidden.map(row => row.id));
  return rows.filter(row => !hiddenIds.has(row.id));
}
