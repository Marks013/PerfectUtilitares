import "dotenv/config";
import { db } from "../../src/lib/db";
import { escalaInputSchema } from "../../src/lib/escalas/schema";

/**
 * Somente leitura. Antes de implantar uma mudança de schema, confere se a revisão atual de cada planejamento
 * (e a última publicada) ainda passa no schema do código novo. Revisão que não passa deixa abrir, salvar,
 * gerar, importar e reabrir o planejamento com erro 400 ESCALA_INVALID_INPUT.
 * Uso: npm run escalas:check-revisions
 * Sai com código 1 se alguma revisão não passar. Imprime só caminhos de campo e códigos, nunca dados pessoais.
 */
try {
  const orm = db.orm.public;
  const workspaces = await orm.EscalaWorkspace.select("tenantId", "id", "branchCode", "startDate", "status", "revision")
    .orderBy([workspace => workspace.tenantId.asc(), workspace => workspace.branchCode.asc(), workspace => workspace.startDate.asc()])
    .all();
  const failures: { workspaceId: string; branch: string; month: string; revision: number; status: string; problems: string[] }[] = [];
  let checked = 0;
  for (const workspace of workspaces) {
    const latestPublished = await orm.EscalaRevision.where({ tenantId: workspace.tenantId, workspaceId: workspace.id, status: "PUBLISHED" })
      .select("revision")
      .orderBy(row => row.revision.desc())
      .first();
    const wanted = [...new Set([workspace.revision, ...(latestPublished ? [latestPublished.revision] : [])])];
    const rows = await orm.EscalaRevision.where({ tenantId: workspace.tenantId, workspaceId: workspace.id })
      .where(row => row.revision.in(wanted))
      .select("revision", "status", "input")
      .all();
    if (!rows.some(row => row.revision === workspace.revision)) {
      failures.push({
        workspaceId: workspace.id,
        branch: workspace.branchCode,
        month: workspace.startDate,
        revision: workspace.revision,
        status: workspace.status,
        problems: ["revisão atual não encontrada"],
      });
    }
    for (const row of rows) {
      checked++;
      const parsed = escalaInputSchema.safeParse(row.input);
      if (parsed.success) continue;
      const problems = [...new Set(parsed.error.issues.map(issue => `${issue.path.join(".") || "(raiz)"}: ${issue.code}`))].slice(0, 10);
      failures.push({
        workspaceId: workspace.id,
        branch: workspace.branchCode,
        month: workspace.startDate,
        revision: row.revision,
        status: row.status,
        problems,
      });
    }
  }
  console.log(JSON.stringify({ workspaces: workspaces.length, revisionsChecked: checked, failing: failures.length, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
} finally {
  await db.close();
}
