import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

const day = 86_400_000;
const batch = { take: 100, select: { id: true }, orderBy: [{ expiresAt: "asc" as const }, { id: "asc" as const }] };

// Internal maintenance only. This is not the per-owner read/cancel path. Retain
// terminal operations for 24 h after expiry and expired session rows for 30 days.
// No schedules, revision history or audit entries are removed here.
export async function cleanupExpiredEscalaOperations({ dryRun = false } = {}) {
  const now = Date.now();
  const terminal: Prisma.EscalaSolveOperationWhereInput = {
    state: { in: ["CANCELLED", "COMPLETED", "FAILED", "TIMED_OUT"] },
    expiresAt: { lt: new Date(now - day) },
  };
  const expired = { expiresAt: { lt: new Date(now - 30 * day) } };
  const operations = prisma.escalaSolveOperation;
  const sessions = prisma.escalaModuleSession;
  if (dryRun) {
    const [solveCount, sessionCount] = await Promise.all([operations.count({ where: terminal }), sessions.count({ where: expired })]);
    return { solves: solveCount, sessions: sessionCount };
  }

  const oldSolves = await operations.findMany({ ...batch, where: terminal });
  const solves = oldSolves.length
    ? (
        await operations.deleteMany({
          where: { ...terminal, id: { in: oldSolves.map(row => row.id) } },
        })
      ).count
    : 0;
  const oldSessions = await sessions.findMany({ ...batch, where: expired });
  const sessionCount = oldSessions.length
    ? (
        await sessions.deleteMany({
          where: { ...expired, id: { in: oldSessions.map(row => row.id) } },
        })
      ).count
    : 0;
  return { solves, sessions: sessionCount };
}
