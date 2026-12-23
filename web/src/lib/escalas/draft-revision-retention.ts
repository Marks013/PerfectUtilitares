import type { Prisma } from "@/generated/prisma/client";

/**
 * Retention of intermediate draft revisions. Only rows marked as autosave are candidates; a publication,
 * a generate/apply/import milestone, the current revision, the base of a milestone, and anything referenced
 * by holiday hours, an approval origin, an imported team or another planning's calendar origin always stay.
 * The default is a simulation: it lists what would be removed and deletes nothing.
 */
type RetentionCandidate = { id: string; tenantId: string; workspaceId: string; revision: number; createdAt: string };
export type RetentionResult = { simulated: boolean; candidates: RetentionCandidate[]; removed: number };

type Db = Pick<Prisma.TransactionClient, "escalaWorkspace" | "escalaRevision" | "escalaImportedTeam">;

export async function draftRevisionRetention(
  db: Db,
  {
    olderThanDays,
    now = new Date(),
    execute = false,
    tenantId,
  }: {
    olderThanDays: number;
    now?: Date;
    execute?: boolean;
    tenantId?: string;
  },
): Promise<RetentionResult> {
  if (!Number.isInteger(olderThanDays) || olderThanDays < 1) throw new Error("Informe o prazo de retenção em dias inteiros (1 ou mais).");
  const cutoff = new Date(now.getTime() - olderThanDays * 86_400_000);
  const importedTeams = await db.escalaImportedTeam.findMany({
    where: tenantId ? { tenantId } : {},
    select: { tenantId: true, sourceWorkspaceId: true, sourceRevision: true },
  });
  const protectedImports = new Set(importedTeams.map(team => JSON.stringify([team.tenantId, team.sourceWorkspaceId, team.sourceRevision])));
  const candidates: RetentionCandidate[] = [];
  let after: string | undefined;
  for (;;) {
    const workspaces = await db.escalaWorkspace.findMany({
      where: { ...(tenantId ? { tenantId } : {}), ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" },
      take: 50,
      select: { id: true, tenantId: true, revision: true },
    });
    for (const workspace of workspaces) {
      const rows = await db.escalaRevision.findMany({
        where: { tenantId: workspace.tenantId, workspaceId: workspace.id },
        orderBy: { revision: "asc" },
        select: {
          id: true,
          revision: true,
          status: true,
          autosave: true,
          createdAt: true,
          _count: { select: { holidayWorkHours: true, policyOrigins: true } },
        },
      });
      const byRevision = new Map(rows.map(row => [row.revision, row]));
      for (const row of rows) {
        const next = byRevision.get(row.revision + 1);
        if (
          !row.autosave ||
          row.status !== "DRAFT" ||
          row.revision === workspace.revision ||
          row.createdAt >= cutoff ||
          row._count.holidayWorkHours ||
          row._count.policyOrigins ||
          (next && !next.autosave) ||
          protectedImports.has(JSON.stringify([workspace.tenantId, workspace.id, row.revision]))
        )
          continue;
        const calendarOrigin = await db.escalaRevision.findFirst({
          where: {
            tenantId: workspace.tenantId,
            workspaceId: { not: workspace.id },
            AND: [
              { input: { path: ["planningCalendarSource", "workspaceId"], equals: workspace.id } },
              { input: { path: ["planningCalendarSource", "revision"], equals: row.revision } },
            ],
          },
          select: { id: true },
        });
        if (calendarOrigin) continue;
        candidates.push({
          id: row.id,
          tenantId: workspace.tenantId,
          workspaceId: workspace.id,
          revision: row.revision,
          createdAt: row.createdAt.toISOString(),
        });
      }
    }
    if (workspaces.length < 50) break;
    after = workspaces.at(-1)?.id;
  }
  if (!execute) return { simulated: true, candidates, removed: 0 };
  let removed = 0;
  for (const candidate of candidates) {
    // Re-check the guard columns at deletion time; anything that changed since the listing stays.
    const result = await db.escalaRevision.deleteMany({
      where: { id: candidate.id, tenantId: candidate.tenantId, autosave: true, status: "DRAFT", holidayWorkHours: { none: {} }, policyOrigins: { none: {} } },
    });
    removed += result.count;
  }
  return { simulated: false, candidates, removed };
}
