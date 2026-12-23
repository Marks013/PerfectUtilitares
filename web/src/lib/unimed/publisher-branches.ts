import { and, or, type Transaction } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { UnimedPublishError } from "@/lib/unimed/publisher-support";

type ImportedBranch = { code: string; cnpj: string };

function rejectSharedCnpj(branches: ImportedBranch[]) {
  const codeByCnpj = new Map<string, string>();
  for (const { cnpj, code } of branches) {
    const other = codeByCnpj.get(cnpj);
    if (other) {
      throw new UnimedPublishError(
        "DUPLICATE_BRANCH_CNPJ",
        `Os arquivos das lojas ${other} e ${code} têm o mesmo CNPJ. Confira se o mesmo arquivo foi enviado com dois nomes; a base anterior foi preservada.`,
      );
    }
    codeByCnpj.set(cnpj, code);
  }
}

/**
 * Saves the branches of a publication and returns their ids by code. The CNPJ
 * identifies the branch, so a renamed file renames the same branch; without a
 * known CNPJ the code decides, which covers a corrected CNPJ.
 */
export async function publishUnimedBranches(tx: Transaction, tenantId: string, branches: ImportedBranch[]) {
  rejectSharedCnpj(branches);
  const codes = branches.map(({ code }) => code);
  const cnpjs = branches.map(({ cnpj }) => cnpj);
  const orm = tx.orm.public;
  const saved = await orm.UnimedBranch.where(branch => and(branch.tenantId.eq(tenantId), or(branch.code.in(codes), branch.cnpj.in(cnpjs))))
    .select("cnpj", "code", "id")
    .all();
  const byCnpj = new Map(saved.map(row => [row.cnpj, row]));
  const claimedIds = new Set(branches.flatMap(({ cnpj }) => byCnpj.get(cnpj)?.id ?? []));
  const byCode = new Map(saved.filter(row => !claimedIds.has(row.id)).map(row => [row.code, row]));
  const targets = branches.map(branch => ({
    ...branch,
    id: (byCnpj.get(branch.cnpj) ?? byCode.get(branch.code))?.id ?? null,
  }));

  // Codes are unique: whoever holds a code that now belongs to another branch
  // releases it before the new owner is saved.
  const targetIdByCode = new Map(targets.map(({ code, id }) => [code, id]));
  for (const row of saved) {
    if (targetIdByCode.has(row.code) && targetIdByCode.get(row.code) !== row.id) {
      requireRecord(await orm.UnimedBranch.where({ id: row.id }).updateFirst({ code: `${row.code} (${row.cnpj})` }));
    }
  }

  const branchIds = new Map<string, string>();
  for (const { cnpj, code, id } of targets) {
    const branch = id
      ? requireRecord(await orm.UnimedBranch.where({ id }).select("id").updateFirst({ active: true, cnpj, code, name: code }))
      : await orm.UnimedBranch.select("id").create({ cnpj, code, name: code, tenantId });
    branchIds.set(code, branch.id);
  }
  await orm.UnimedBranch.where(branch => and(branch.active.eq(true), branch.code.notIn(codes), branch.tenantId.eq(tenantId))).updateAndCount({ active: false });
  return branchIds;
}
