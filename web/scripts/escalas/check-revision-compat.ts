import "dotenv/config";
import { PrismaClient } from "../../src/generated/prisma/client";
import { createPrismaAdapter } from "../../src/lib/prisma-adapter";
import { escalaInputSchema } from "../../src/lib/escalas/schema";

/**
 * Somente leitura. Antes de implantar uma mudança de schema, confere se a revisão atual de cada planejamento
 * (e a última publicada) ainda passa no schema do código novo. Revisão que não passa deixa abrir, salvar,
 * gerar, importar e reabrir o planejamento com erro 400 ESCALA_INVALID_INPUT.
 * Uso: npm run escalas:check-revisions
 * Sai com código 1 se alguma revisão não passar. Imprime só caminhos de campo e códigos, nunca dados pessoais.
 */
const prisma = new PrismaClient({ adapter: createPrismaAdapter() });
try {
  const workspaces = await prisma.escalaWorkspace.findMany({
    select: { tenantId: true, id: true, branchCode: true, startDate: true, status: true, revision: true },
    orderBy: [{ tenantId: "asc" }, { branchCode: "asc" }, { startDate: "asc" }],
  });
  const failures: { workspaceId: string; branch: string; month: string; revision: number; status: string; problems: string[] }[] = [];
  let checked = 0;
  for (const workspace of workspaces) {
    const latestPublished = await prisma.escalaRevision.findFirst({
      where: { tenantId: workspace.tenantId, workspaceId: workspace.id, status: "PUBLISHED" },
      orderBy: { revision: "desc" }, select: { revision: true },
    });
    const wanted = [...new Set([workspace.revision, ...(latestPublished ? [latestPublished.revision] : [])])];
    const rows = await prisma.escalaRevision.findMany({
      where: { tenantId: workspace.tenantId, workspaceId: workspace.id, revision: { in: wanted } },
      select: { revision: true, status: true, input: true },
    });
    if (!rows.some(row => row.revision === workspace.revision)) {
      failures.push({ workspaceId: workspace.id, branch: workspace.branchCode, month: workspace.startDate, revision: workspace.revision,
        status: workspace.status, problems: ["revisão atual não encontrada"] });
    }
    for (const row of rows) {
      checked++;
      const parsed = escalaInputSchema.safeParse(row.input);
      if (parsed.success) continue;
      const problems = [...new Set(parsed.error.issues.map(issue => `${issue.path.join(".") || "(raiz)"}: ${issue.code}`))].slice(0, 10);
      failures.push({ workspaceId: workspace.id, branch: workspace.branchCode, month: workspace.startDate, revision: row.revision, status: row.status, problems });
    }
  }
  console.log(JSON.stringify({ workspaces: workspaces.length, revisionsChecked: checked, failing: failures.length, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
