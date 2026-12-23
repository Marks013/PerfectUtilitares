import { db } from "@/lib/db";

const day = 86_400_000;
const batch = 100;

// Internal maintenance only. This is not the per-owner read/cancel path. Retain
// terminal operations for 24 h after expiry and expired session rows for 30 days.
// No schedules, revision history or audit entries are removed here.
export async function cleanupExpiredEscalaOperations({ dryRun = false } = {}) {
  const now = Date.now();
  const terminal = () =>
    db.orm.public.EscalaSolveOperation.where(row => row.state.in(["CANCELLED", "COMPLETED", "FAILED", "TIMED_OUT"])).where(row =>
      row.expiresAt.lt(new Date(now - day)),
    );
  const expired = () => db.orm.public.EscalaModuleSession.where(row => row.expiresAt.lt(new Date(now - 30 * day)));
  if (dryRun) {
    const [solves, sessions] = await Promise.all([terminal().aggregate(a => ({ n: a.count() })), expired().aggregate(a => ({ n: a.count() }))]);
    return { solves: solves.n, sessions: sessions.n };
  }

  const oldSolves = await terminal()
    .orderBy([row => row.expiresAt.asc(), row => row.id.asc()])
    .limit(batch)
    .select("id")
    .all();
  const solves = oldSolves.length
    ? await terminal()
        .where(row => row.id.in(oldSolves.map(old => old.id)))
        .deleteAndCount()
    : 0;
  const oldSessions = await expired()
    .orderBy([row => row.expiresAt.asc(), row => row.id.asc()])
    .limit(batch)
    .select("id")
    .all();
  const sessions = oldSessions.length
    ? await expired()
        .where(row => row.id.in(oldSessions.map(old => old.id)))
        .deleteAndCount()
    : 0;
  return { solves, sessions };
}
