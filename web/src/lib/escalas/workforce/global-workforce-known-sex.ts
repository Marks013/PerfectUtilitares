import type { Prisma } from "@/generated/prisma/client";
import { canonicalBranchCode } from "../branch-code";

/**
 * FPRE136 does not carry sex. Before asking for it person by person, reuse what the saved plannings already hold
 * for the same branch and registration. Only sex is borrowed: a draft's active-from date may be a planning
 * default, not the real admission, so admission is never inferred here.
 */
export async function readKnownEmployeeSex(tx: Prisma.TransactionClient, tenantId: string): Promise<Map<string, "M" | "F">> {
  const workspaces = await tx.escalaWorkspace.findMany({ where: { tenantId }, select: { id: true, revision: true }, take: 1_000 });
  const known = new Map<string, "M" | "F">();
  if (!workspaces.length) return known;
  const revisions = await tx.escalaRevision.findMany({
    where: { tenantId, OR: workspaces.map(({ id, revision }) => ({ workspaceId: id, revision })) },
    select: { input: true },
  });
  for (const { input } of revisions) {
    const { branchCode, employees } = (input ?? {}) as { branchCode?: unknown; employees?: unknown };
    if (typeof branchCode !== "string" || !Array.isArray(employees)) continue;
    const branch = canonicalBranchCode(branchCode);
    for (const person of employees as { registration?: unknown; sex?: unknown }[]) {
      if (typeof person?.registration === "string" && (person.sex === "M" || person.sex === "F"))
        known.set(knownSexKey(branch, person.registration), person.sex);
    }
  }
  return known;
}

export const knownSexKey = (branchCode: string, registration: string) => JSON.stringify([branchCode, registration]);
