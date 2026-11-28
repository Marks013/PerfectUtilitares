import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ParsedPayrollLoan } from "@/lib/unimed/importer";
import {
  matchPayrollLoanRows,
  publishPayrollLoanImport,
} from "@/lib/unimed/payroll-loan-publisher";

const { transaction } = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: transaction } }));

function loan(overrides: Partial<ParsedPayrollLoan> = {}): ParsedPayrollLoan {
  return {
    sourceKey: "loan-1",
    sourceRow: 2,
    competence: "2026-08",
    cpfNormalized: "52998224725",
    registration: "4689",
    employeeName: "JOAO",
    contractNumber: "CTR-1",
    installmentAmount: 100,
    startCompetence: "2026-08",
    endCompetence: "2027-07",
    bankCode: "341",
    bankName: "BANCO",
    totalInstallments: 12,
    loanAmount: 1200,
    releasedAmount: 1100,
    contractStartDate: "2026-08-01",
    contractEndDate: "2027-07-01",
    companyCnpj: "76361807000111",
    ...overrides,
  };
}

describe("payroll loan matching", () => {
  const beneficiaries = [
    { id: "holder-1", cpf: "52998224725", registration: "4689" },
  ];

  it("uses CPF as the authoritative identifier", () => {
    const result = matchPayrollLoanRows(
      [loan({ cpfNormalized: "11144477735", registration: "4689" })],
      beneficiaries,
    );
    expect(result.unmatched).toBe(1);
    expect(result.rows[0].beneficiary).toBeUndefined();
  });

  it("uses a unique registration only when CPF is absent", () => {
    const result = matchPayrollLoanRows(
      [loan({ cpfNormalized: null, registration: "4689" })],
      beneficiaries,
    );
    expect(result.matchedByRegistration).toBe(1);
    expect(result.rows[0]).toMatchObject({
      beneficiary: { id: "holder-1" },
      matchMethod: "REGISTRATION",
      cpfNormalized: "52998224725",
    });
  });

  it("does not link an ambiguous CPF", () => {
    const result = matchPayrollLoanRows(
      [loan()],
      [
        ...beneficiaries,
        { id: "holder-2", cpf: "52998224725", registration: "9999" },
      ],
    );
    expect(result.unmatched).toBe(1);
    expect(result.rows[0].beneficiary).toBeUndefined();
  });
});

describe("payroll loan replacement", () => {
  const input = {
    tenantId: "tenant-1",
    moduleSessionId: "session-1",
    year: 2026,
    month: 8,
    loans: {
      checksum: "digest",
      diagnostics: [],
      fileCount: 1,
      rejectedCount: 0,
      rows: [loan()],
      skippedCount: 0,
      sourceSheet: "Planilha1",
    },
  };

  beforeEach(() => {
    transaction.mockReset();
  });

  it("refuses a direct call with no usable rows before touching the existing base", async () => {
    await expect(publishPayrollLoanImport({
      ...input,
      loans: { ...input.loans, rows: [], skippedCount: 2 },
    })).rejects.toMatchObject({ code: "IMPORT_REJECTED" });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("still replaces and publishes scoped installments when the source has rows", async () => {
    const tx = {
      $queryRaw: vi.fn(),
      unimedModuleSession: { findFirst: vi.fn().mockResolvedValue({ id: "session-1", level: "MANAGER" }) },
      unimedImportBatch: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "batch-1" }),
        update: vi.fn(),
        deleteMany: vi.fn(),
      },
      unimedCompetency: { upsert: vi.fn().mockResolvedValue({ id: "competency-1" }) },
      unimedBeneficiary: { findMany: vi.fn().mockResolvedValue([]) },
      unimedPayrollLoan: { deleteMany: vi.fn(), createMany: vi.fn() },
      unimedImportSourceResult: { create: vi.fn() },
      auditLog: { create: vi.fn() },
    };
    transaction.mockImplementation(async (callback) => callback(tx));

    await expect(publishPayrollLoanImport(input)).resolves.toMatchObject({
      idempotent: false,
      batchId: "batch-1",
      summary: { payrollLoans: 1, totalInstallmentAmount: 100 },
    });
    expect(tx.unimedPayrollLoan.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { tenantId: "tenant-1", competencyId: "competency-1" },
    });
    expect(tx.unimedPayrollLoan.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [expect.objectContaining({
        tenantId: "tenant-1",
        competencyId: "competency-1",
        importBatchId: "batch-1",
        sourceKey: "loan-1",
      })],
    });
    expect(tx.unimedImportBatch.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "batch-1" },
      data: expect.objectContaining({ status: "PUBLISHED" }),
    });
  });
});
