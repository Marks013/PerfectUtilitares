import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import { and, db } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { chunk, toDbDecimal, toNullableDateOnly } from "@/lib/db-values";
import { canUseUnimed } from "@/lib/unimed/access";
import type { ParsedPayrollLoan, ParsedPayrollLoanSource } from "@/lib/unimed/importer";
import { createPayrollLoanMatcher } from "@/lib/unimed/payroll-loan-identity";
import { UnimedPublishError } from "@/lib/unimed/publisher";
import { findOrCreateCompetency } from "@/lib/unimed/publisher-support";
import { retryUnimedWriteConflicts } from "@/lib/unimed/transaction-retry";

export type PublishPayrollLoanInput = {
  tenantId: string;
  userId?: string;
  moduleSessionId?: string;
  year: number;
  month: number;
  loans: ParsedPayrollLoanSource;
};

export type PublishPayrollLoanResult = {
  idempotent: boolean;
  competencyId: string;
  batchId: string;
  summary: {
    payrollLoans: number;
    totalInstallmentAmount: number;
    matchedByCpf: number;
    matchedByRegistration: number;
    unmatched: number;
    warnings: number;
    sourceSheet: string;
  };
};

function dateOnly(value: string | null) {
  return toNullableDateOnly(value ? new Date(`${value}T00:00:00.000Z`) : null);
}

function optionalMoney(value: number | null) {
  return value === null ? null : toDbDecimal(value);
}

type PayrollLoanBeneficiary = {
  id: string;
  cpf: string | null;
  registration: string | null;
  fullName: string;
  companyCnpj: string | null;
};

export function matchPayrollLoanRows(loans: ParsedPayrollLoan[], beneficiaries: PayrollLoanBeneficiary[]) {
  const match = createPayrollLoanMatcher(beneficiaries);
  let matchedByCpf = 0;
  let matchedByRegistration = 0;
  const rows = loans.map(loan => {
    const linked = match(loan);
    if (linked.matchMethod === "CPF") matchedByCpf += 1;
    if (linked.matchMethod === "REGISTRATION") matchedByRegistration += 1;
    return { loan, ...linked };
  });
  return {
    rows,
    matchedByCpf,
    matchedByRegistration,
    unmatched: rows.length - matchedByCpf - matchedByRegistration,
  };
}

export async function publishPayrollLoanImport(input: PublishPayrollLoanInput): Promise<PublishPayrollLoanResult> {
  if (input.loans.rejectedCount > 0) {
    throw new UnimedPublishError("IMPORT_REJECTED", "O consignado contém linhas rejeitadas e não pode ser publicado.");
  }
  const idempotencyKey = createHash("sha256")
    .update(input.tenantId)
    .update("\0")
    .update(String(input.year))
    .update("\0")
    .update(String(input.month))
    .update("\0PAYROLL_LOANS\0")
    .update(input.loans.checksum)
    .digest("hex");

  const runPublication = () =>
    db.transaction(
      async tx => {
        const orm = tx.orm.public;
        await tx.query(
          tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`unimed:${input.tenantId}`}, 0))::text AS "lock"`
            .returnsRow({ lock: "pg/text@1" })
            .build(),
        );
        const actor = input.userId
          ? await orm.User.where({ id: input.userId, tenantId: input.tenantId, status: "ACTIVE" })
              .select("id", "name", "role")
              .include("unimedAccess", access => access.select("tenantId", "level", "active"))
              .first()
          : null;
        const sessionId = input.moduleSessionId;
        const moduleSession = sessionId
          ? await orm.UnimedModuleSession.where(session =>
              and(
                session.id.eq(sessionId),
                session.tenantId.eq(input.tenantId),
                session.revokedAt.isNull(),
                session.expiresAt.gt(new Date()),
                session.level.in(["MANAGER", "ADMIN"]),
              ),
            )
              .select("id", "level", "operatorName")
              .first()
          : null;
        const validUserActor =
          actor &&
          canUseUnimed(
            {
              role: actor.role,
              accessLevel: actor.unimedAccess?.active && actor.unimedAccess.tenantId === input.tenantId ? actor.unimedAccess.level : null,
            },
            "PUBLISH",
          );
        if (!validUserActor && !moduleSession) {
          throw new UnimedPublishError("INVALID_ACTOR", "O usuário não pode publicar consignados desta empresa.");
        }

        const existingBatch = await orm.UnimedImportBatch.select("id", "competencyId", "status", "validationSummary").first({
          tenantId: input.tenantId,
          idempotencyKey,
        });
        if (existingBatch?.status === "PUBLISHED") {
          return {
            idempotent: true,
            competencyId: existingBatch.competencyId,
            batchId: existingBatch.id,
            summary: existingBatch.validationSummary as unknown as PublishPayrollLoanResult["summary"],
          };
        }
        if (existingBatch) {
          throw new UnimedPublishError("IMPORT_IN_PROGRESS", "Este consignado já está em processamento.");
        }

        const competency = await findOrCreateCompetency(tx, input.tenantId, input.year, input.month);
        const beneficiaries = await orm.UnimedBeneficiary.where({ tenantId: input.tenantId, competencyId: competency.id, category: "HOLDER" })
          .select("id", "cpf", "registration", "fullName", "companyCnpj")
          .all();
        const matched = matchPayrollLoanRows(input.loans.rows, beneficiaries);
        const total = input.loans.rows.reduce((sum, loan) => sum.plus(loan.installmentAmount), new Decimal(0));
        const summary: PublishPayrollLoanResult["summary"] = {
          payrollLoans: input.loans.rows.length,
          totalInstallmentAmount: total.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber(),
          matchedByCpf: matched.matchedByCpf,
          matchedByRegistration: matched.matchedByRegistration,
          unmatched: matched.unmatched,
          warnings: matched.unmatched + input.loans.diagnostics.filter(diagnostic => diagnostic.severity === "WARNING").length,
          sourceSheet: input.loans.sourceSheet,
        };
        const batch = await orm.UnimedImportBatch.select("id").create({
          tenantId: input.tenantId,
          competencyId: competency.id,
          requestedById: actor?.id ?? null,
          idempotencyKey,
          status: "VALIDATING",
          sourceCount: 1,
          rowCount: input.loans.rows.length,
          rejectedCount: 0,
          warningCount: summary.warnings,
          validationSummary: summary,
        });

        await orm.UnimedPayrollLoan.where({ tenantId: input.tenantId, competencyId: competency.id }).deleteAndCount();
        const loanRows = matched.rows.map(({ loan, beneficiary, matchMethod, cpfNormalized }) => ({
          tenantId: input.tenantId,
          competencyId: competency.id,
          importBatchId: batch.id,
          beneficiaryId: beneficiary?.id ?? null,
          sourceKey: loan.sourceKey,
          sourceRow: loan.sourceRow,
          competence: loan.competence,
          cpfNormalized,
          sourceCpfNormalized: loan.cpfNormalized,
          sourceIdentityRecorded: true,
          registration: loan.registration,
          employeeName: loan.employeeName,
          contractNumber: loan.contractNumber,
          installmentAmount: toDbDecimal(loan.installmentAmount),
          startCompetence: loan.startCompetence,
          endCompetence: loan.endCompetence,
          bankCode: loan.bankCode,
          bankName: loan.bankName,
          totalInstallments: loan.totalInstallments,
          loanAmount: optionalMoney(loan.loanAmount),
          releasedAmount: optionalMoney(loan.releasedAmount),
          contractStartDate: dateOnly(loan.contractStartDate),
          contractEndDate: dateOnly(loan.contractEndDate),
          companyCnpj: loan.companyCnpj,
          matchMethod,
        }));
        for (const rows of chunk(loanRows)) await orm.UnimedPayrollLoan.createAndCount(rows);
        await orm.UnimedImportSourceResult.create({
          batchId: batch.id,
          source: "PAYROLL_LOANS",
          fileCount: 1,
          rowCount: input.loans.rows.length,
          rejectedCount: 0,
          warningCount: summary.warnings,
          checksum: input.loans.checksum,
          summary: {
            ...summary,
            skipped: input.loans.skippedCount,
          },
        });
        requireRecord(
          await orm.UnimedImportBatch.where({ id: batch.id }).updateFirst({
            status: "PUBLISHED",
            publishedById: actor?.id ?? null,
            publishedAt: new Date(),
            finishedAt: new Date(),
            validationSummary: summary,
          }),
        );
        await orm.UnimedImportBatch.where(row =>
          and(
            row.competencyId.eq(competency.id),
            row.id.neq(batch.id),
            row.sourceResults.some(result => result.source.eq("PAYROLL_LOANS")),
          ),
        ).deleteAndCount();
        await orm.AuditLog.create({
          userId: actor?.id ?? null,
          action: "PUBLISH",
          entity: "UnimedPayrollLoan",
          entityId: competency.id,
          metadata: {
            year: input.year,
            month: input.month,
            accessChannel: moduleSession ? "UNIMED_MODULE_PASSWORD" : "USER",
            accessLevel: moduleSession?.level ?? null,
            moduleSessionId: moduleSession?.id ?? null,
            operatorName: moduleSession?.operatorName ?? actor?.name ?? null,
            ...summary,
          },
        });
        return {
          idempotent: false,
          competencyId: competency.id,
          batchId: batch.id,
          summary,
        };
      },
      { isolationLevel: "Serializable", timeout: 60_000 },
    );

  return retryUnimedWriteConflicts(runPublication);
}
