import type { Prisma } from "@/generated/prisma/client";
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
export async function publishUnimedBranches(
  tx: Prisma.TransactionClient,
  tenantId: string,
  branches: ImportedBranch[],
) {
  rejectSharedCnpj(branches);
  const codes = branches.map(({ code }) => code);
  const saved = await tx.unimedBranch.findMany({
    where: {
      tenantId,
      OR: [
        { code: { in: codes } },
        { cnpj: { in: branches.map(({ cnpj }) => cnpj) } },
      ],
    },
    select: { cnpj: true, code: true, id: true },
  });
  const byCnpj = new Map(saved.map((row) => [row.cnpj, row]));
  const claimedIds = new Set(
    branches.flatMap(({ cnpj }) => byCnpj.get(cnpj)?.id ?? []),
  );
  const byCode = new Map(
    saved.filter((row) => !claimedIds.has(row.id)).map((row) => [row.code, row]),
  );
  const targets = branches.map((branch) => ({
    ...branch,
    id: (byCnpj.get(branch.cnpj) ?? byCode.get(branch.code))?.id ?? null,
  }));

  // Codes are unique: whoever holds a code that now belongs to another branch
  // releases it before the new owner is saved.
  const targetIdByCode = new Map(targets.map(({ code, id }) => [code, id]));
  for (const row of saved) {
    if (targetIdByCode.has(row.code) && targetIdByCode.get(row.code) !== row.id) {
      await tx.unimedBranch.update({
        where: { id: row.id },
        data: { code: `${row.code} (${row.cnpj})` },
      });
    }
  }

  const branchIds = new Map<string, string>();
  for (const { cnpj, code, id } of targets) {
    const branch = id
      ? await tx.unimedBranch.update({
          where: { id },
          data: { active: true, cnpj, code, name: code },
          select: { id: true },
        })
      : await tx.unimedBranch.create({
          data: { cnpj, code, name: code, tenantId },
          select: { id: true },
        });
    branchIds.set(code, branch.id);
  }
  await tx.unimedBranch.updateMany({
    where: { active: true, code: { notIn: codes }, tenantId },
    data: { active: false },
  });
  return branchIds;
}
