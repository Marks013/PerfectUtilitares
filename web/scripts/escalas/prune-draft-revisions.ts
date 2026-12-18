import "dotenv/config";
import { PrismaClient } from "../../src/generated/prisma/client";
import { createPrismaAdapter } from "../../src/lib/prisma-adapter";
import { draftRevisionRetention } from "../../src/lib/escalas/draft-revision-retention";

/**
 * Usage: npm run escalas:prune-revisions -- --days=<N> [--execute]
 * Without --execute it only simulates and prints the revisions that would be removed.
 * The retention period is an owner decision; there is no default.
 */
const args = new Map(process.argv.slice(2).map(arg => { const [key, value = "true"] = arg.replace(/^--/, "").split("="); return [key, value]; }));
const days = Number(args.get("days"));
const execute = args.get("execute") === "true";
if (!Number.isInteger(days) || days < 1) {
  console.error("Informe --days=<N> com o prazo de retenção aprovado. Sem --execute, nada é apagado.");
  process.exit(2);
}

const prisma = new PrismaClient({ adapter: createPrismaAdapter() });
try {
  const result = await prisma.$transaction(tx => draftRevisionRetention(tx, { olderThanDays: days, execute }),
    { isolationLevel: "Serializable", maxWait: 10_000, timeout: 600_000 });
  const perWorkspace = new Map<string, number>();
  for (const candidate of result.candidates) perWorkspace.set(candidate.workspaceId, (perWorkspace.get(candidate.workspaceId) ?? 0) + 1);
  console.log(JSON.stringify({ simulated: result.simulated, candidates: result.candidates.length, removed: result.removed,
    workspaces: Object.fromEntries(perWorkspace) }, null, 2));
} finally {
  await prisma.$disconnect();
}
