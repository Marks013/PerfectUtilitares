import type { Prisma } from "@/generated/prisma/client";
import { createPayrollLoanMatcher, normalizedPayrollName } from "@/lib/unimed/payroll-loan-identity";
import { UnimedPublishError } from "@/lib/unimed/publisher-support";

export const CORE_IMPORT_SOURCES = ["BENEFICIARIES", "INVOICES", "ADDRESSES"] as const;

export type CoreImportSource = (typeof CORE_IMPORT_SOURCES)[number];

export async function detachPayrollLoans(tx: Prisma.TransactionClient, competencyId: string) {
  const loans = await tx.unimedPayrollLoan.findMany({
    where: { competencyId },
    select: {
      id: true,
      sourceCpfNormalized: true,
      sourceIdentityRecorded: true,
      registration: true,
      employeeName: true,
      companyCnpj: true,
      beneficiary: {
        select: { sourceKey: true, cpf: true, registration: true, fullName: true, companyCnpj: true },
      },
    },
  });
  if (loans.some(loan => loan.beneficiary)) {
    await tx.unimedPayrollLoan.updateMany({
      where: { competencyId, beneficiaryId: { not: null } },
      data: { beneficiaryId: null },
    });
  }
  return loans;
}

export async function relinkPayrollLoans(tx: Prisma.TransactionClient, competencyId: string, loans: Awaited<ReturnType<typeof detachPayrollLoans>>) {
  if (!loans.length) return;
  const beneficiaries = await tx.unimedBeneficiary.findMany({
    where: { competencyId, category: "HOLDER" },
    select: { id: true, sourceKey: true, cpf: true, registration: true, fullName: true, companyCnpj: true },
  });
  const bySourceKey = new Map(beneficiaries.map(row => [row.sourceKey, row]));
  const match = createPayrollLoanMatcher(beneficiaries);
  for (const loan of loans) {
    if (!loan.sourceIdentityRecorded) {
      // The former importer could store the same CPF whether supplied or inferred.
      // Keep an existing link only if republication preserves the original holder.
      const original = loan.beneficiary;
      if (!original) continue;
      const holder = bySourceKey.get(original.sourceKey);
      if (
        !holder ||
        holder.cpf !== original.cpf ||
        holder.registration !== original.registration ||
        holder.companyCnpj !== original.companyCnpj ||
        normalizedPayrollName(holder.fullName) !== normalizedPayrollName(original.fullName)
      ) {
        throw new UnimedPublishError(
          "IMPORT_REJECTED",
          "A nova base altera um titular de consignado sem origem de CPF registrada. Confira o consignado desta competência antes de republicar.",
        );
      }
      await tx.unimedPayrollLoan.update({
        where: { id: loan.id },
        data: { beneficiaryId: holder.id },
      });
      continue;
    }
    const linked = match({ ...loan, cpfNormalized: loan.sourceCpfNormalized });
    await tx.unimedPayrollLoan.update({
      where: { id: loan.id },
      data: {
        beneficiaryId: linked.beneficiary?.id ?? null,
        matchMethod: linked.matchMethod,
        cpfNormalized: linked.cpfNormalized,
      },
    });
  }
}

export async function pruneImportBatches(tx: Prisma.TransactionClient, competencyId: string) {
  const oldBatches = await tx.unimedImportBatch.findMany({
    where: {
      competencyId,
      sourceResults: {
        some: { source: { in: [...CORE_IMPORT_SOURCES] } },
      },
    },
    orderBy: { createdAt: "desc" },
    skip: 12,
    select: { id: true },
  });

  if (oldBatches.length > 0) {
    await tx.unimedImportBatch.deleteMany({
      where: {
        id: {
          in: oldBatches.map(({ id }) => id),
        },
      },
    });
  }
}
