import { all, and, type DatabaseExecutor } from "@/lib/db";
import { jsonPathEquals } from "@/lib/db-sql";

/**
 * Retention of intermediate draft revisions. Only rows marked as autosave are candidates; a publication,
 * a generate/apply/import milestone, the current revision, the base of a milestone, and anything referenced
 * by holiday hours, an approval origin, an imported team or another planning's calendar origin always stay.
 * The default is a simulation: it lists what would be removed and deletes nothing.
 */
type RetentionCandidate = { id: string; tenantId: string; workspaceId: string; revision: number; createdAt: string };
export type RetentionResult = { simulated: boolean; candidates: RetentionCandidate[]; removed: number };

export async function draftRevisionRetention(
  executor: DatabaseExecutor,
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
  const orm = executor.orm.public;
  const teams = orm.EscalaImportedTeam.select("tenantId", "sourceWorkspaceId", "sourceRevision");
  const importedTeams = await (tenantId ? teams.where({ tenantId }) : teams).all();
  const protectedImports = new Set(importedTeams.map(team => JSON.stringify([team.tenantId, team.sourceWorkspaceId, team.sourceRevision])));
  const candidates: RetentionCandidate[] = [];
  let after: string | undefined;
  for (;;) {
    const workspaces = await orm.EscalaWorkspace.where(row => and(tenantId ? row.tenantId.eq(tenantId) : all(), after ? row.id.gt(after) : all()))
      .select("id", "tenantId", "revision")
      .orderBy(row => row.id.asc())
      .limit(50)
      .all();
    for (const workspace of workspaces) {
      const rows = await orm.EscalaRevision.where({ tenantId: workspace.tenantId, workspaceId: workspace.id })
        .select("id", "revision", "status", "autosave", "createdAt")
        .include("holidayWorkHours", related => related.count())
        .include("policyOrigins", related => related.count())
        .orderBy(row => row.revision.asc())
        .all();
      const byRevision = new Map(rows.map(row => [row.revision, row]));
      for (const row of rows) {
        const next = byRevision.get(row.revision + 1);
        if (
          !row.autosave ||
          row.status !== "DRAFT" ||
          row.revision === workspace.revision ||
          row.createdAt >= cutoff ||
          row.holidayWorkHours ||
          row.policyOrigins ||
          (next && !next.autosave) ||
          protectedImports.has(JSON.stringify([workspace.tenantId, workspace.id, row.revision]))
        )
          continue;
        const calendarOrigin = await orm.EscalaRevision.where(other => and(other.tenantId.eq(workspace.tenantId), other.workspaceId.neq(workspace.id)))
          .where((other, { fns }) =>
            and(
              jsonPathEquals(fns, other.input, ["planningCalendarSource", "workspaceId"], workspace.id),
              jsonPathEquals(fns, other.input, ["planningCalendarSource", "revision"], row.revision),
            ),
          )
          .select("id")
          .first();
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
    removed += await orm.EscalaRevision.where(row =>
      and(
        row.id.eq(candidate.id),
        row.tenantId.eq(candidate.tenantId),
        row.autosave.eq(true),
        row.status.eq("DRAFT"),
        row.holidayWorkHours.none(),
        row.policyOrigins.none(),
      ),
    ).deleteAndCount();
  }
  return { simulated: false, candidates, removed };
}
