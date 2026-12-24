import { beforeEach, describe, expect, it, vi } from "vitest";
import { toDbDecimal } from "@/lib/db-values";
import { dbFake } from "@/test/db-fake";
import { readFeriasSnapshot } from "./repository";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const findCompetencies = dbFake.models.UnimedCompetency.all;
const findSnapshots = dbFake.models.UnimedImportSnapshot.all;
const findPublications = dbFake.models.UnimedImportBatch.all;
const findBranches = dbFake.models.UnimedBranch.all;
const findBeneficiaries = dbFake.models.UnimedBeneficiary.all;
const findInvoices = dbFake.models.UnimedInvoiceItem.all;
const findLoans = dbFake.models.UnimedPayrollLoan.all;
const findPrices = dbFake.models.UnimedPlanPriceVersion.all;
const findPricingPeriod = dbFake.models.UnimedBillingSetting.first;

const september = { id: "c-september", year: 2026, month: 9, status: "DRAFT" };
const august = { id: "c-august", year: 2026, month: 8, status: "DRAFT" };
const publication = (competencyId: string, ...sources: string[]) => ({
  id: `batch-${competencyId}-${sources.join("-")}`,
  competencyId,
  sourceResults: sources.map(source => ({ source })),
});
const snapshot = (competencyId: string, source: string) => ({ competencyId, source, rowCount: 0 });

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  findCompetencies.mockResolvedValue([september]);
  findPublications.mockResolvedValue([publication(september.id, "PAYROLL_LOANS")]);
});

describe("Férias: leitura consistente e isolada", () => {
  it("keeps the historical pricing bracket and report fingerprint after a later bracket edit", async () => {
    const price = {
      id: "price-a",
      planCode: "1013",
      companyAmount: toDbDecimal(120),
      employeeAmount: toDbDecimal(40),
      validFrom: "2026-09-01",
      validTo: "2026-09-30",
      ageBracket: { code: "A", minAge: 0, maxAge: 39 },
    };
    findPrices.mockResolvedValue([price]);
    findPricingPeriod.mockResolvedValue({
      ageBracketSnapshot: [{ ...price.ageBracket, label: "A", sortOrder: 1 }],
    });
    const before = await readFeriasSnapshot("tenant-a", "2026-09");
    findPrices.mockResolvedValue([{ ...price, ageBracket: { ...price.ageBracket, maxAge: 49 } }]);
    const after = await readFeriasSnapshot("tenant-a", "2026-09");
    expect(after.prices).toEqual(before.prices);
    expect(after.prices[0]).toMatchObject({ companyAmount: "120.00", employeeAmount: "40.00", validFrom: "2026-09-01", validTo: "2026-09-30" });
    expect(after.prices[0]?.ageBracket.maxAge).toBe(39);
    expect(after.revision).toBe(before.revision);
  });
  it("scopes branch identity evidence to the tenant and fingerprints changes", async () => {
    findBranches.mockResolvedValue([{ code: "MATRIZ", cnpj: "76361807000898" }]);
    const first = await readFeriasSnapshot("tenant-a", "2026-09");
    expect(first.branches).toEqual([{ code: "MATRIZ", cnpj: "76361807000898" }]);
    expect(findBranches.mock.calls[0][0].where).toEqual({ tenantId: "tenant-a" });
    findBranches.mockResolvedValue([{ code: "MATRIZ", cnpj: "76361807000111" }]);
    expect((await readFeriasSnapshot("tenant-a", "2026-09")).revision).not.toBe(first.revision);
  });
  it("uses the previous month only for Unimed and keeps loans on the requested month", async () => {
    const result = await readFeriasSnapshot("tenant-a", "2026-09");
    expect(result.sources).toEqual([
      { name: "Cadastro Unimed", ready: false, competency: "2026-08", fallback: true },
      { name: "Fatura e coparticipação", ready: false, competency: "2026-08", fallback: true },
      { name: "Consignado Digital", ready: true, competency: "2026-09", fallback: false },
    ]);
    expect(findCompetencies).toHaveBeenCalledWith({
      where: {
        tenantId: "tenant-a",
        OR: [
          { year: 2026, month: 9 },
          { year: 2026, month: 8 },
        ],
      },
      select: { id: true, year: true, month: true, status: true },
    });
    expect(findBeneficiaries.mock.calls[0][0].where).toEqual({ tenantId: "tenant-a", competencyId: "" });
    expect(findInvoices.mock.calls[0][0].where).toEqual({ competencyId: "", competency: { some: { tenantId: "tenant-a" } } });
    expect(findLoans.mock.calls[0][0].where).toEqual({ tenantId: "tenant-a", competencyId: "c-september" });
    expect(findPrices.mock.calls[0][0].where.validFrom).toEqual({ lte: "2026-09-01" });
    expect(dbFake.transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: "RepeatableRead", timeout: 20_000 });
    expect(dbFake.calls.every(call => call.inTransaction)).toBe(true);
  });

  it("uses the requested month when both Unimed sources are complete", async () => {
    findSnapshots.mockResolvedValue([snapshot(september.id, "BENEFICIARIES"), snapshot(september.id, "INVOICES")]);
    findPublications.mockResolvedValue([publication(september.id, "BENEFICIARIES", "INVOICES", "PAYROLL_LOANS")]);
    const result = await readFeriasSnapshot("tenant-a", "2026-09");
    expect(result.sources.every(source => source.ready)).toBe(true);
    expect(result.sources.every(source => !source.fallback)).toBe(true);
    expect(findBeneficiaries.mock.calls[0][0].where.competencyId).toBe(september.id);
  });

  it("uses a complete previous Unimed base atomically without moving loans", async () => {
    findCompetencies.mockResolvedValue([september, august]);
    findSnapshots.mockResolvedValue([snapshot(august.id, "BENEFICIARIES"), snapshot(august.id, "INVOICES")]);
    findPublications.mockResolvedValue([publication(august.id, "BENEFICIARIES", "INVOICES"), publication(september.id, "PAYROLL_LOANS")]);
    const result = await readFeriasSnapshot("tenant-a", "2026-09");
    expect(result.sources.slice(0, 2).every(source => source.ready && source.fallback && source.competency === "2026-08")).toBe(true);
    expect(result.sources[2]).toEqual({ name: "Consignado Digital", ready: true, competency: "2026-09", fallback: false });
    expect(findBeneficiaries.mock.calls[0][0].where.competencyId).toBe(august.id);
    expect(findLoans.mock.calls[0][0].where.competencyId).toBe(september.id);
  });

  it("never uses previous-month loans, including across a year boundary", async () => {
    const december = { id: "c-december", year: 2025, month: 12, status: "DRAFT" };
    findCompetencies.mockResolvedValue([december]);
    findSnapshots.mockResolvedValue([snapshot(december.id, "BENEFICIARIES"), snapshot(december.id, "INVOICES")]);
    findPublications.mockResolvedValue([publication(december.id, "BENEFICIARIES", "INVOICES", "PAYROLL_LOANS")]);
    const result = await readFeriasSnapshot("tenant-a", "2026-01");
    expect(result.sources.slice(0, 2).every(source => source.ready && source.competency === "2025-12")).toBe(true);
    expect(result.sources[2]).toEqual({ name: "Consignado Digital", ready: false, competency: "2026-01", fallback: false });
    expect(findLoans.mock.calls[0][0].where.competencyId).toBe("");
  });

  it("binds revision to tenant, source selection and price revisions", async () => {
    const first = await readFeriasSnapshot("tenant-a", "2026-09");
    expect((await readFeriasSnapshot("tenant-b", "2026-09")).revision).not.toBe(first.revision);
    findCompetencies.mockResolvedValue([september, august]);
    expect((await readFeriasSnapshot("tenant-a", "2026-09")).revision).not.toBe(first.revision);
  });

  it("rejects invalid references before querying", async () => {
    await expect(readFeriasSnapshot("tenant-a", "2026-13")).rejects.toThrow();
    await expect(readFeriasSnapshot("", "2026-09")).rejects.toThrow();
    expect(dbFake.transaction).not.toHaveBeenCalled();
  });

  it("fails closed when source size exceeds bound", async () => {
    findBeneficiaries.mockResolvedValue(new Array(20_001).fill({}));
    await expect(readFeriasSnapshot("tenant-a", "2026-09")).rejects.toThrow(/limite/);
  });
});
