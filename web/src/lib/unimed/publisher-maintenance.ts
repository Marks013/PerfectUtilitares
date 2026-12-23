import { and, type Transaction } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { createPayrollLoanMatcher, normalizedPayrollName } from "@/lib/unimed/payroll-loan-identity";
import { UnimedPublishError } from "@/lib/unimed/publisher-support";

export const CORE_IMPORT_SOURCES = ["BENEFICIARIES", "INVOICES", "ADDRESSES"] as const;

export type CoreImportSource = (typeof CORE_IMPORT_SOURCES)[number];

export async function detachPayrollLoans(tx: Transaction, competencyId: string) {
  const loans = await tx.orm.public.UnimedPayrollLoan.where({ competencyId })
    .select("id", "sourceCpfNormalized", "sourceIdentityRecorded", "registration", "employeeName", "companyCnpj")
    .include("beneficiary", beneficiary => beneficiary.select("sourceKey", "cpf", "registration", "fullName", "companyCnpj"))
    .all();
  if (loans.some(loan => loan.beneficiary)) {
    await tx.orm.public.UnimedPayrollLoan.where(loan => and(loan.competencyId.eq(competencyId), loan.beneficiaryId.isNotNull())).updateAndCount({
      beneficiaryId: null,
    });
  }
  return loans;
}

export async function relinkPayrollLoans(tx: Transaction, competencyId: string, loans: Awaited<ReturnType<typeof detachPayrollLoans>>) {
  if (!loans.length) return;
  const beneficiaries = await tx.orm.public.UnimedBeneficiary.where({ competencyId, category: "HOLDER" })
    .select("id", "sourceKey", "cpf", "registration", "fullName", "companyCnpj")
    .all();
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
      requireRecord(await tx.orm.public.UnimedPayrollLoan.where({ id: loan.id }).updateFirst({ beneficiaryId: holder.id }));
      continue;
    }
    const linked = match({ ...loan, cpfNormalized: loan.sourceCpfNormalized });
    requireRecord(
      await tx.orm.public.UnimedPayrollLoan.where({ id: loan.id }).updateFirst({
        beneficiaryId: linked.beneficiary?.id ?? null,
        matchMethod: linked.matchMethod,
        cpfNormalized: linked.cpfNormalized,
      }),
    );
  }
}

export async function pruneImportBatches(tx: Transaction, competencyId: string) {
  const oldBatches = await tx.orm.public.UnimedImportBatch.where(batch =>
    and(
      batch.competencyId.eq(competencyId),
      batch.sourceResults.some(result => result.source.in([...CORE_IMPORT_SOURCES])),
    ),
  )
    .select("id")
    .orderBy(batch => batch.createdAt.desc())
    .offset(12)
    .all();

  if (oldBatches.length > 0) {
    const oldIds = oldBatches.map(({ id }) => id);
    await tx.orm.public.UnimedImportBatch.where(batch => batch.id.in(oldIds)).deleteAndCount();
  }
}
