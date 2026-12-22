import { beforeEach, describe, expect, it, vi } from "vitest";
import { oversizedMultipartRequest } from "@/test/oversized-multipart";
import "@/test/unimed-route-rate-limit.mock";

const mocks = vi.hoisted(() => ({
  parsePayrollLoanRows: vi.fn(),
  publishPayrollLoanImport: vi.fn(),
  readPayrollLoanWorkbook: vi.fn(),
  requireUnimedAccess: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/unimed/access.server", () => ({
  requireUnimedAccess: mocks.requireUnimedAccess,
}));
vi.mock("@/lib/unimed/workbook-processing", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/unimed/workbook-processing")
  >()),
  readPayrollLoanWorkbook: mocks.readPayrollLoanWorkbook,
}));
vi.mock("@/lib/unimed/importer", () => ({
  UNIMED_IMPORT_LIMITS: {
    maxFiles: 50,
    maxFileBytes: 10 * 1024 * 1024,
    maxTotalBytes: 20 * 1024 * 1024,
  },
  UnimedImportValidationError: class UnimedImportValidationError extends Error {},
  parsePayrollLoanRows: mocks.parsePayrollLoanRows,
}));
vi.mock("@/lib/unimed/payroll-loan-publisher", () => ({
  publishPayrollLoanImport: mocks.publishPayrollLoanImport,
}));
vi.mock("@/lib/unimed/publisher", () => ({
  UnimedPublishError: class UnimedPublishError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

import { POST } from "@/app/api/unimed/imports/payroll-loans/route";
import { UnimedWorkbookError } from "@/lib/unimed/workbook-processing";

let requestSequence = 1;

function requestWith(file = true) {
  const body = new FormData();
  body.set("year", "2026");
  body.set("month", "8");
  if (file) {
    body.set(
      "payrollLoanFile",
      new File([new Uint8Array([80, 75, 3, 4])], "consignado.xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    );
  }
  return new Request("http://localhost/api/unimed/imports/payroll-loans", {
    method: "POST",
    headers: {
      origin: "http://localhost",
      "x-forwarded-for": `127.0.2.${requestSequence++}`,
    },
    body,
  });
}

const parsedSource = {
  fileCount: 1,
  checksum: "checksum",
  rows: [
    {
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
    },
  ],
  rejectedCount: 0,
  skippedCount: 0,
  diagnostics: [],
  sourceSheet: "Planilha1",
};

describe("Unimed payroll loan import route", () => {
  it("enforces the multipart byte cap without Content-Length", async () => {
    const request = oversizedMultipartRequest("/api/unimed/imports/payroll-loans", 11);
    const response = await POST(request);
    expect(response.status).toBe(413);
    expect(mocks.readPayrollLoanWorkbook).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUnimedAccess.mockResolvedValue({
      ok: true,
      tenantId: "tenant-1",
      moduleSessionId: "module-session-1",
      accessLevel: "MANAGER",
    });
    mocks.readPayrollLoanWorkbook.mockResolvedValue({
      sheet: "Planilha1",
      rows: [["safe"]],
    });
    mocks.parsePayrollLoanRows.mockReturnValue(parsedSource);
    mocks.publishPayrollLoanImport.mockResolvedValue({
      idempotent: false,
      competencyId: "competency-1",
      batchId: "batch-1",
      summary: {
        payrollLoans: 1,
        totalInstallmentAmount: 100,
        matchedByCpf: 1,
        matchedByRegistration: 0,
        unmatched: 0,
        warnings: 0,
        sourceSheet: "Planilha1",
      },
    });
  });

  it("requires one XLSX file", async () => {
    const response = await POST(requestWith(false));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "UNIMED_PAYROLL_LOAN_FILE_REQUIRED" },
    });
  });

  it("reads the sheet outside the main thread and publishes inside the module tenant", async () => {
    const response = await POST(requestWith());
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.parsePayrollLoanRows).toHaveBeenCalledWith(
      "consignado.xlsx",
      "Planilha1",
      [["safe"]],
      { year: 2026, month: 8 },
    );
    expect(mocks.publishPayrollLoanImport).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-1",
        moduleSessionId: "module-session-1",
        year: 2026,
        month: 8,
        loans: parsedSource,
      }),
    );
  });

  it("keeps the previous base when the workbook cannot be read", async () => {
    mocks.readPayrollLoanWorkbook.mockRejectedValue(
      new UnimedWorkbookError("UNIMED_WORKBOOK_BUSY", "Aguarde.", 503),
    );
    const response = await POST(requestWith());
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "UNIMED_WORKBOOK_BUSY", message: "Aguarde." },
    });
    expect(mocks.publishPayrollLoanImport).not.toHaveBeenCalled();
  });

  it("refuses more rows than the safe limit", async () => {
    mocks.readPayrollLoanWorkbook.mockResolvedValue({
      sheet: "Planilha1",
      rows: new Array(25_001).fill([]),
    });
    const response = await POST(requestWith());
    expect(response.status).toBe(413);
    expect(mocks.parsePayrollLoanRows).not.toHaveBeenCalled();
  });

  it("does not publish rejected rows", async () => {
    mocks.parsePayrollLoanRows.mockReturnValue({
      ...parsedSource,
      rows: [],
      rejectedCount: 1,
      diagnostics: [{ severity: "ERROR", code: "INVALID", row: 2 }],
    });
    const response = await POST(requestWith());
    expect(response.status).toBe(400);
    expect(mocks.publishPayrollLoanImport).not.toHaveBeenCalled();
  });
});
