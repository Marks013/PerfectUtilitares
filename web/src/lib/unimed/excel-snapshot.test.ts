import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  configuration: vi.fn(),
  priceHistory: vi.fn(),
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

vi.mock("@/lib/unimed/configuration", () => ({
  getUnimedSnapshotConfiguration: mocks.configuration,
  getUnimedPriceHistory: mocks.priceHistory,
}));

import { toDbDecimal } from "@/lib/db-values";
import { createUnimedExcelSnapshot } from "@/lib/unimed/excel-snapshot";
import { dbFake } from "@/test/db-fake";

const { UnimedBranch, UnimedCompetency, UnimedPayrollLoan } = dbFake.models;

function decimal(value: number) {
  return {
    toFixed: (digits: number) => value.toFixed(digits),
    toNumber: () => value,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  UnimedBranch.all.mockResolvedValue([
    {
      code: "001",
      name: "Matriz",
      companyName: "Empresa",
      cnpj: "76361807000111",
      addressLine: "Rua A",
      number: "10",
      district: "Centro",
      postalCode: "87500000",
      city: "Umuarama",
      state: "PR",
      stateRegistration: "123",
      phone: "4430000000",
      active: true,
    },
  ]);
  const competencies = [
    {
      year: 2026,
      month: 8,
      id: "competency-1",
      status: "ACTIVE",
      beneficiaries: [
        {
          sourceKey: "beneficiary-1",
          holder: null,
          branch: { code: "001" },
          registration: "1001",
          fullName: "JOAO DA SILVA",
          cpf: "52998224725",
          rg: "1234567",
          birthDate: "1990-01-02",
          inclusionDate: "2020-03-04",
          category: "HOLDER",
          relationship: "TITULAR",
          planCode: "P1",
          planName: "PLANO 1",
          accommodation: "ENFERMARIA",
          companyCnpj: "76361807000111",
          hasAddon: true,
          address: {
            addressLine: "Rua A",
            number: "10",
            complement: null,
            district: "Centro",
            postalCode: "87500000",
            city: "Umuarama",
            state: "PR",
            pis: "12345678901",
          },
        },
      ],
      invoiceItems: [
        {
          sourceKey: "invoice-1",
          beneficiary: { sourceKey: "beneficiary-1" },
          branch: { code: "001" },
          beneficiaryName: "JOAO DA SILVA",
          holderName: "JOAO DA SILVA",
          category: "HOLDER",
          itemCode: "CONSULTA",
          itemDescription: "Consulta",
          amount: toDbDecimal(25.5),
          planCode: "P1",
          planName: "PLANO 1",
        },
      ],
      payrollLoans: [
        {
          competencyId: "competency-1",
          sourceKey: "loan-1",
          beneficiary: { sourceKey: "beneficiary-1" },
          sourceRow: 2,
          competence: "2026-08",
          cpfNormalized: "52998224725",
          registration: "1001",
          employeeName: "JOAO DA SILVA",
          contractNumber: "C1",
          installmentAmount: toDbDecimal(100),
          startCompetence: "2026-01",
          endCompetence: "2026-12",
          bankCode: "001",
          bankName: "Banco",
          totalInstallments: 12,
          loanAmount: toDbDecimal(1200),
          releasedAmount: null,
          contractStartDate: "2026-01-01",
          contractEndDate: null,
          companyCnpj: "76361807000111",
          matchMethod: "CPF",
        },
      ],
    },
  ];
  UnimedCompetency.all.mockResolvedValue(competencies);
  UnimedPayrollLoan.all.mockResolvedValue(competencies[0].payrollLoans);
  mocks.priceHistory.mockResolvedValue([
    {
      status: "ACTIVE",
      validFrom: new Date("2026-08-01T00:00:00.000Z"),
      validTo: new Date("2027-07-31T00:00:00.000Z"),
      planPrices: [
        {
          planCode: "P1",
          companyAmount: decimal(116.02),
          employeeAmount: decimal(61.26),
          ageBracket: {
            code: "34-38",
            label: "34 a 38 anos",
            minAge: 34,
            maxAge: 38,
            sortOrder: 5,
          },
        },
      ],
      addonPrices: [{ code: "FUNERAL", label: "Funeral", amount: decimal(6.12) }],
    },
  ]);
  mocks.configuration.mockResolvedValue({
    ageBrackets: [{ code: "34-38", label: "34 a 38 anos", minAge: 34, maxAge: 38, sortOrder: 5 }],
    billing: {
      closure: "AUTOMATIC_DAY_25",
      closingDay: 25,
      validFrom: new Date("2026-08-01T00:00:00.000Z"),
      validTo: null,
    },
    rules: {
      annualAdjustment: decimal(0.13),
      difference: decimal(0.01),
      validFrom: new Date("2026-08-01T00:00:00.000Z"),
      validTo: null,
    },
    reasons: [{ code: 1, label: "Exclusao", documentKind: "RN561" }],
  });
});

describe("Unimed Excel snapshot", () => {
  it("minimizes newly scoped data and skips payroll-loan queries", async () => {
    const result = await createUnimedExcelSnapshot("tenant-1", {
      scope: "CALCULATION",
      asOf: new Date("2026-12-02T12:00:00Z"),
      version: "validator-from-revision",
    });
    expect(result.snapshotVersion).toBe("validator-from-revision");
    expect(result.competencies[0]).toMatchObject({
      beneficiaries: [
        {
          registration: "1001",
          birthDate: "1990-01-02",
          cpf: null,
          rg: null,
          address: null,
        },
      ],
      payrollLoans: [],
    });
    expect(result.competencies[0]?.invoiceItems[0]?.amount).toBe("25.50");
    expect(UnimedPayrollLoan.all).not.toHaveBeenCalled();
    // CPF, RG e endereço nem chegam a sair do banco neste escopo.
    const beneficiaries = UnimedCompetency.all.mock.calls[0]?.[0].include.beneficiaries;
    expect(beneficiaries.select).not.toHaveProperty("cpf");
    expect(beneficiaries.select).not.toHaveProperty("rg");
    expect(beneficiaries.select.address).toEqual({ where: { id: { in: [] } } });
  });

  it("serializes tenant data deterministically without persistence metadata", async () => {
    const first = await createUnimedExcelSnapshot("tenant-1");
    const second = await createUnimedExcelSnapshot("tenant-1");

    expect(first.snapshotVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(second.snapshotVersion).toBe(first.snapshotVersion);
    expect(first).toMatchObject({
      schemaVersion: 1,
      branches: [{ code: "001", active: true }],
      competencies: [
        {
          year: 2026,
          month: 8,
          status: "ACTIVE",
          beneficiaries: [
            {
              sourceKey: "beneficiary-1",
              birthDate: "1990-01-02",
              address: { city: "Umuarama" },
            },
          ],
          invoiceItems: [{ amount: "25.50" }],
          payrollLoans: [
            {
              installmentAmount: "100.00",
              loanAmount: "1200.00",
              releasedAmount: null,
            },
          ],
        },
      ],
      configuration: {
        billing: { closure: "AUTOMATIC_DAY_25" },
        rules: { annualAdjustmentPercent: 13, differencePercent: 1 },
        priceHistory: [
          {
            planPrices: [{ companyAmount: "116.02", employeeAmount: "61.26" }],
            addonPrices: [{ amount: "6.12" }],
          },
        ],
      },
    });
    expect(JSON.stringify(first)).not.toContain("tenant-1");
    expect(UnimedCompetency.all).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "tenant-1", status: { not: "DRAFT" } }, take: 2 }));
    expect(UnimedCompetency.all.mock.calls.at(-1)?.[0].include.beneficiaries.select).toMatchObject({ cpf: true, rg: true, address: true });
    expect(UnimedBranch.all).toHaveBeenCalledWith({ where: { tenantId: "tenant-1" }, orderBy: [{ active: "desc" }, { code: "asc" }] });
  });
});
