import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/test/unimed-route-rate-limit.mock";
import { Prisma } from "@/generated/prisma/client";

const mocks = vi.hoisted(() => ({
  requireUnimedAccess: vi.fn(),
  findReason: vi.fn(),
  findBeneficiary: vi.fn(),
  findPayrollCompetence: vi.fn(),
  findPayrollLoans: vi.fn(),
  getUnimedCalculationConfiguration: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    unimedExclusionReason: { findFirst: mocks.findReason },
    unimedBeneficiary: { findFirst: mocks.findBeneficiary },
    unimedPayrollLoan: {
      findFirst: mocks.findPayrollCompetence,
      findMany: mocks.findPayrollLoans,
    },
  },
}));

vi.mock("@/lib/unimed/access.server", () => ({
  requireUnimedAccess: mocks.requireUnimedAccess,
}));

vi.mock("@/lib/unimed/configuration", () => ({
  getUnimedCalculationConfiguration: mocks.getUnimedCalculationConfiguration,
}));

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

import { GET, POST } from "@/app/api/unimed/calculation/route";

const validInput = {
  beneficiaryId: "beneficiary-12345678",
  dependentIds: ["dependent-12345678"],
  reasonCode: 8,
  exclusionDate: "2026-07-22",
  planEnrollmentDate: "2022-01-22",
  billingClosure: "AUTOMATIC_DAY_25",
};

function calculationRequest(
  body: unknown,
  options: {
    origin?: string;
    contentType?: string;
    contentLength?: string;
  } = {},
) {
  const payload = JSON.stringify(body);
  const headers = new Headers({
    "content-type": options.contentType ?? "application/json",
    origin: options.origin ?? "http://localhost",
    "x-forwarded-for": `127.0.0.${Math.floor(Math.random() * 200) + 1}`,
  });
  if (options.contentLength) {
    headers.set("content-length", options.contentLength);
  }

  return new Request("http://localhost/api/unimed/calculation", {
    method: "POST",
    headers,
    body: payload,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findReason.mockResolvedValue({ documentKind: "INACTIVE_TERM" });
  mocks.findBeneficiary.mockResolvedValue({
    cpf: "52998224725",
    birthDate: new Date("1990-01-01T00:00:00.000Z"),
    inclusionDate: new Date("2022-01-22T00:00:00.000Z"),
    planCode: "HOLDER",
    hasAddon: true,
    dependents: [
      {
        id: "dependent-12345678",
        birthDate: new Date("2015-01-01T00:00:00.000Z"),
        inclusionDate: new Date("2022-01-22T00:00:00.000Z"),
        planCode: "DEPENDENT",
        hasAddon: false,
      },
    ],
  });
  mocks.getUnimedCalculationConfiguration.mockResolvedValue({
    ageBrackets: [{ code: "ALL", minAge: 0, maxAge: null }],
    planPrices: [
      {
        planCode: "HOLDER",
        ageBracket: { code: "ALL" },
        companyAmount: new Prisma.Decimal("200.00"),
        employeeAmount: new Prisma.Decimal("170.00"),
      },
      {
        planCode: "DEPENDENT",
        ageBracket: { code: "ALL" },
        companyAmount: new Prisma.Decimal("82.97"),
        employeeAmount: new Prisma.Decimal("82.97"),
      },
    ],
    addonPrices: [{ amount: new Prisma.Decimal("10.00") }],
    billing: { closure: "AUTOMATIC_DAY_25" },
    rules: null,
    email: null,
    reasons: [],
  });
  mocks.findPayrollCompetence.mockResolvedValue(null);
  mocks.findPayrollLoans.mockResolvedValue([]);
  mocks.requireUnimedAccess.mockResolvedValue({
    ok: true,
    session: {
      expires: new Date(Date.now() + 60_000).toISOString(),
      user: {
        id: "user-12345678",
        tenantId: "tenant-12345678",
        role: "OPERATOR",
        status: "ACTIVE",
      },
    },
    tenantId: "tenant-12345678",
    accessLevel: "OPERATOR",
  });
});

describe("Unimed calculation API", () => {
  it("explains an exclusion before the holder enrollment inherited from the base", async () => {
    mocks.findBeneficiary.mockResolvedValue({
      inclusionDate: new Date("2026-10-01T00:00:00.000Z"),
      dependents: [],
    });
    const response = await POST(
      calculationRequest({
        ...validInput,
        reasonCode: 5,
        exclusionDate: "2026-09-30",
        planEnrollmentDate: undefined,
        dependentIds: [],
      }),
    );
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "UNIMED_ENROLLMENT_DATE_INVALID" },
    });
    expect(mocks.findPayrollLoans).not.toHaveBeenCalled();
  });

  it("accepts only POST", async () => {
    const response = GET();

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });

  it("rejects requests from another origin before checking access", async () => {
    const response = await POST(calculationRequest(validInput, { origin: "https://attacker.test" }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "ORIGIN_NOT_ALLOWED" },
    });
    expect(mocks.requireUnimedAccess).not.toHaveBeenCalled();
  });

  it("requires explicit Unimed calculation access", async () => {
    mocks.requireUnimedAccess.mockResolvedValue({
      ok: false,
      response: Response.json({ error: { code: "UNIMED_ACCESS_DENIED" } }, { status: 403 }),
    });

    const response = await POST(calculationRequest(validInput));

    expect(response.status).toBe(403);
    expect(mocks.requireUnimedAccess).toHaveBeenCalledWith("CALCULATE");
  });

  it("rejects non-JSON and oversized requests", async () => {
    const wrongType = await POST(calculationRequest(validInput, { contentType: "text/plain" }));
    const oversized = await POST(
      calculationRequest(validInput, {
        contentLength: String(16 * 1024 + 1),
      }),
    );

    expect(wrongType.status).toBe(415);
    expect(oversized.status).toBe(413);
  });

  it("returns structured Zod validation errors", async () => {
    const response = await POST(
      calculationRequest({
        ...validInput,
        exclusionDate: "2026-02-30",
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "UNIMED_CALCULATION_INVALID",
        details: [
          {
            path: "exclusionDate",
          },
        ],
      },
    });
  });

  it("calculates monetary values with two decimal places and no cache", async () => {
    const response = await POST(calculationRequest(validInput));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({
      calculation: {
        invoiceTotal: "292.97",
        payrollCharge: "262.97",
        documentKind: "INACTIVE_TERM",
        emailHasAttachment: false,
        display: {
          invoiceTotal: "292.97",
          payrollCharge: "262.97",
        },
      },
      payrollLoans: null,
    });
  });

  it("accepts a manual dependent without applying the official ownership check", async () => {
    mocks.findBeneficiary.mockResolvedValue({
      cpf: "52998224725",
      birthDate: new Date("1990-01-01T00:00:00.000Z"),
      inclusionDate: new Date("2022-01-22T00:00:00.000Z"),
      planCode: "HOLDER",
      hasAddon: true,
      dependents: [],
    });
    const response = await POST(
      calculationRequest({
        ...validInput,
        dependentIds: [],
        reasonCode: 1,
        exclusionDate: "2026-07-20",
        manualDependents: [
          {
            clientId: "manual-dependent-123",
            fullName: "Dependente manual",
            birthDate: "2015-01-01",
            inclusionDate: "2026-07-11",
            hasAddon: false,
          },
        ],
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      officialInput: {
        dependents: [
          {
            clientId: "manual-dependent-123",
            planEnrollmentDate: "2026-07-11",
            invoicePlanAmount: 200,
            addonAmount: 0,
          },
        ],
      },
      calculation: {
        usedProrata: "64.52",
        currentCompetencyRefund: "135.48",
        dependentUsage: [
          {
            clientId: "manual-dependent-123",
            usedDays: 10,
          },
        ],
      },
    });
  });

  it.each(["OPEN", "AUTOMATIC_DAY_25"])("prices manual dependents using their dates without a dated beneficiary base (%s)", async billingClosure => {
    mocks.findBeneficiary.mockImplementation(async ({ where }) =>
      where.competency.OR
        ? null
        : {
            cpf: null,
            birthDate: null,
            inclusionDate: new Date("2022-08-01T00:00:00.000Z"),
            planCode: "HOLDER",
            hasAddon: true,
            dependents: [],
          },
    );
    mocks.getUnimedCalculationConfiguration.mockImplementation(async (_tenantId: string, referenceDate: Date) => ({
      ageBrackets: [{ code: "27", minAge: 27, maxAge: 27 }],
      planPrices: [
        {
          planCode: "HOLDER",
          ageBracket: { code: "27" },
          companyAmount: new Prisma.Decimal(referenceDate.getUTCMonth() === 8 ? "341" : "310"),
          employeeAmount: new Prisma.Decimal("310"),
        },
      ],
      addonPrices: [],
      billing: { closure: "AUTOMATIC_DAY_25" },
      rules: null,
      email: null,
      reasons: [],
    }));
    const response = await POST(
      calculationRequest({
        ...validInput,
        dependentIds: [],
        reasonCode: 1,
        exclusionDate: "2026-08-26",
        planEnrollmentDate: "2022-08-01",
        billingClosure,
        manualDependents: [
          {
            clientId: "manual-dependent-123",
            fullName: "Dependente manual",
            birthDate: "1999-02-23",
            inclusionDate: "2026-08-13",
            hasAddon: false,
          },
        ],
      }),
    );
    expect(response.status).toBe(200);
    expect(mocks.findBeneficiary).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: validInput.beneficiaryId,
          tenantId: "tenant-12345678",
          category: "HOLDER",
          competency: { status: { in: ["ACTIVE", "PREVIOUS"] } },
        },
      }),
    );
    await expect(response.json()).resolves.toMatchObject({
      officialInput: {
        holder: { invoicePlanAmount: 0, payrollPlanAmount: 0, addonAmount: 0 },
        dependents: [{ invoicePlanAmount: 310, planEnrollmentDate: "2026-08-13" }],
      },
      calculation: {
        invoiceTotal: "310.00",
        usedProrata: "140.00",
        currentCompetencyRefund: "170.00",
        nextCompetencyRefund: billingClosure === "OPEN" ? "0.00" : "341.00",
        dependentUsage: [{ clientId: "manual-dependent-123", usedDays: 14 }],
      },
    });
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("uses the available holder base and the exclusion-month prices for reason %i", async reasonCode => {
    mocks.findBeneficiary.mockImplementation(async ({ where }) =>
      where.competency.OR
        ? null
        : {
            cpf: null,
            birthDate: new Date("1990-01-01T00:00:00.000Z"),
            inclusionDate: new Date("2022-01-22T00:00:00.000Z"),
            planCode: "HOLDER",
            hasAddon: false,
            dependents: [
              {
                id: "dependent-12345678",
                birthDate: new Date("2015-01-01T00:00:00.000Z"),
                inclusionDate: new Date("2022-01-22T00:00:00.000Z"),
                planCode: "DEPENDENT",
                hasAddon: false,
              },
            ],
          },
    );
    const response = await POST(
      calculationRequest({
        ...validInput,
        reasonCode,
        exclusionDate: "2026-09-30",
      }),
    );
    expect(response.status).toBe(200);
    expect(mocks.findBeneficiary).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: validInput.beneficiaryId,
          tenantId: "tenant-12345678",
          category: "HOLDER",
          competency: { status: { in: ["ACTIVE", "PREVIOUS"] } },
        },
      }),
    );
    expect(mocks.getUnimedCalculationConfiguration).toHaveBeenNthCalledWith(1, "tenant-12345678", new Date("2026-09-30T00:00:00.000Z"));
    await expect(response.json()).resolves.toMatchObject({
      pricingCompetencies: { current: "2026-09", next: "2026-10" },
      calculation: { invoiceTotal: reasonCode === 1 ? "82.97" : "282.97" },
    });
  });

  it.each(["holder", "price"])("still validates the %s for manual dependents", async missing => {
    mocks.findBeneficiary.mockResolvedValue(
      missing === "holder"
        ? null
        : {
            cpf: null,
            birthDate: null,
            inclusionDate: new Date("2022-01-22T00:00:00.000Z"),
            planCode: "UNCONFIGURED",
            hasAddon: false,
            dependents: [],
          },
    );
    const response = await POST(
      calculationRequest({
        ...validInput,
        reasonCode: 1,
        dependentIds: [],
        manualDependents: [
          { clientId: "manual-dependent-123", fullName: "Dependente manual", birthDate: "1999-02-23", inclusionDate: "2026-07-11", hasAddon: false },
        ],
      }),
    );
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: missing === "holder" ? "UNIMED_BENEFICIARY_NOT_CURRENT" : "UNIMED_PRICE_NOT_CONFIGURED",
      },
    });
  });

  it("preserves a holder inclusion date edited by the user", async () => {
    const response = await POST(
      calculationRequest({
        ...validInput,
        planEnrollmentDate: "2026-07-10",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      officialInput: { planEnrollmentDate: "2026-07-10" },
    });
  });

  it("uses each official dependent inclusion date and falls back to the holder date", async () => {
    mocks.findBeneficiary.mockResolvedValue({
      cpf: "52998224725",
      birthDate: new Date("1990-01-01T00:00:00.000Z"),
      inclusionDate: new Date("2026-07-01T00:00:00.000Z"),
      planCode: "HOLDER",
      hasAddon: true,
      dependents: [
        {
          id: "dependent-12345678",
          birthDate: new Date("2015-01-01T00:00:00.000Z"),
          inclusionDate: new Date("2026-07-11T00:00:00.000Z"),
          planCode: "DEPENDENT",
          hasAddon: false,
        },
      ],
    });

    const response = await POST(
      calculationRequest({
        ...validInput,
        reasonCode: 1,
        exclusionDate: "2026-07-20",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      officialInput: {
        dependents: [
          {
            clientId: "dependent-12345678",
            planEnrollmentDate: "2026-07-11",
          },
        ],
      },
      calculation: {
        dependentUsage: [{ usedDays: 10 }],
      },
    });
  });

  it("uses only selected dependents for dependent exclusion", async () => {
    mocks.findReason.mockResolvedValue({ documentKind: "RN561" });

    const response = await POST(calculationRequest({ ...validInput, reasonCode: 1 }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      calculation: {
        invoiceTotal: "82.97",
        payrollCharge: "82.97",
      },
      officialInput: {
        dependents: [{ invoicePlanAmount: 82.97 }],
      },
    });
  });

  it("requires a selected dependent for dependent exclusion", async () => {
    const response = await POST(calculationRequest({ ...validInput, dependentIds: [], reasonCode: 1 }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "UNIMED_CALCULATION_INVALID",
        details: [{ path: "dependentIds" }],
      },
    });
  });

  it("honors fatura aberta selected in the calculation", async () => {
    const response = await POST(
      calculationRequest({
        ...validInput,
        exclusionDate: "2026-08-25",
        billingClosure: "OPEN",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getUnimedCalculationConfiguration).toHaveBeenCalledTimes(1);

    await expect(response.json()).resolves.toMatchObject({
      pricingCompetencies: {
        current: "2026-08",
        next: null,
      },
      officialInput: {
        billingClosure: "OPEN",
      },
      calculation: {
        cutoffApplied: false,
        nextCompetency: null,
      },
    });
  });

  it("uses the August table for 6 proportional days and the September table for the next 30 days", async () => {
    mocks.findBeneficiary.mockResolvedValue({
      cpf: "52998224725",
      birthDate: new Date("1990-01-01T00:00:00.000Z"),
      inclusionDate: new Date("2022-01-22T00:00:00.000Z"),
      planCode: "HOLDER",
      hasAddon: false,
      dependents: [
        {
          id: "dependent-12345678",
          birthDate: new Date("2015-01-01T00:00:00.000Z"),
          planCode: "DEPENDENT",
          hasAddon: false,
        },
      ],
    });
    mocks.getUnimedCalculationConfiguration.mockImplementation(async (_tenantId: string, referenceDate: Date) => {
      const isSeptember = referenceDate.getUTCMonth() === 8;
      return {
        ageBrackets: [{ code: "ALL", minAge: 0, maxAge: null }],
        planPrices: [
          {
            planCode: "HOLDER",
            ageBracket: { code: "ALL" },
            companyAmount: new Prisma.Decimal(isSeptember ? "120.00" : "100.00"),
            employeeAmount: new Prisma.Decimal(isSeptember ? "70.00" : "60.00"),
          },
          {
            planCode: "DEPENDENT",
            ageBracket: { code: "ALL" },
            companyAmount: new Prisma.Decimal(isSeptember ? "60.00" : "50.00"),
            employeeAmount: new Prisma.Decimal(isSeptember ? "60.00" : "50.00"),
          },
        ],
        addonPrices: [],
        billing: { closure: "AUTOMATIC_DAY_25" },
        rules: null,
        email: null,
        reasons: [],
      };
    });

    const response = await POST(
      calculationRequest({
        ...validInput,
        exclusionDate: "2026-08-25",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.getUnimedCalculationConfiguration).toHaveBeenNthCalledWith(1, "tenant-12345678", new Date("2026-08-25T00:00:00.000Z"));
    expect(mocks.getUnimedCalculationConfiguration).toHaveBeenNthCalledWith(2, "tenant-12345678", new Date("2026-09-01T00:00:00.000Z"));
    await expect(response.json()).resolves.toMatchObject({
      pricingCompetencies: { current: "2026-08", next: "2026-09" },
      officialInput: {
        holder: { invoicePlanAmount: 100, payrollPlanAmount: 60 },
        dependents: [{ invoicePlanAmount: 50 }],
        nextCompetency: {
          holder: { invoicePlanAmount: 120, payrollPlanAmount: 70 },
          dependents: [{ invoicePlanAmount: 60 }],
        },
      },
      calculation: {
        currentCompetency: "2026-08",
        nextCompetency: "2026-09",
        refundDays: 6,
        nextCompetencyDays: 30,
        totalRefundDays: 36,
        currentCompetencyRefund: "29.03",
        nextCompetencyRefund: "180.00",
        invoiceRefund: "209.03",
        employeeFullRefund: "151.29",
        companyFullRefund: "57.74",
      },
    });
  });

  it("resolves payroll loans by tenant, beneficiary CPF and exclusion competence", async () => {
    mocks.findPayrollCompetence.mockResolvedValue({ competence: "2026-08" });
    mocks.findPayrollLoans.mockResolvedValue([
      {
        contractNumber: "CONTRATO-1",
        installmentAmount: new Prisma.Decimal("100.10"),
        startCompetence: "2026-08",
        endCompetence: "2027-07",
        bankCode: "001",
        bankName: "Banco Um",
      },
      {
        contractNumber: "CONTRATO-2",
        installmentAmount: new Prisma.Decimal("20.05"),
        startCompetence: "2026-08",
        endCompetence: "2026-12",
        bankCode: "341",
        bankName: "Banco Dois",
      },
    ]);

    const response = await POST(
      calculationRequest({
        ...validInput,
        beneficiaryId: "beneficiary-12345678",
        exclusionDate: "2026-08-31",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.findBeneficiary).toHaveBeenCalledWith({
      where: {
        id: "beneficiary-12345678",
        tenantId: "tenant-12345678",
        competency: {
          status: { in: ["ACTIVE", "PREVIOUS"] },
        },
        category: "HOLDER",
      },
      select: {
        cpf: true,
        birthDate: true,
        inclusionDate: true,
        planCode: true,
        hasAddon: true,
        dependents: {
          where: { id: { in: ["dependent-12345678"] } },
          orderBy: { sourceKey: "asc" },
          select: {
            id: true,
            birthDate: true,
            inclusionDate: true,
            planCode: true,
            hasAddon: true,
          },
        },
      },
    });
    expect(mocks.findPayrollCompetence).toHaveBeenCalledWith({
      where: {
        tenantId: "tenant-12345678",
        cpfNormalized: "52998224725",
        competence: { lte: "2026-08" },
      },
      orderBy: { competence: "desc" },
      select: { competence: true },
    });
    expect(mocks.findPayrollLoans).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: "tenant-12345678",
          cpfNormalized: "52998224725",
          competence: "2026-08",
          startCompetence: { lte: "2026-08" },
          endCompetence: { gte: "2026-08" },
        },
        orderBy: [{ bankCode: "asc" }, { contractNumber: "asc" }],
      }),
    );
    await expect(response.json()).resolves.toMatchObject({
      payrollLoans: {
        competence: "2026-08",
        totalAmount: "120.15",
        contracts: [
          {
            contractNumber: "CONTRATO-1",
            installmentAmount: "100.10",
            startCompetence: "2026-08",
            endCompetence: "2027-07",
            bankCode: "001",
            bankName: "Banco Um",
          },
          {
            contractNumber: "CONTRATO-2",
            installmentAmount: "20.05",
          },
        ],
      },
    });
  });

  it("does not borrow another employee's newer payroll competence", async () => {
    mocks.findPayrollCompetence.mockResolvedValue({ competence: "2026-07" });
    mocks.findPayrollLoans.mockResolvedValue([]);

    const response = await POST(
      calculationRequest({
        ...validInput,
        exclusionDate: "2026-08-31",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.findPayrollCompetence).toHaveBeenCalledWith({
      where: {
        tenantId: "tenant-12345678",
        cpfNormalized: "52998224725",
        competence: { lte: "2026-08" },
      },
      orderBy: { competence: "desc" },
      select: { competence: true },
    });
    expect(mocks.findPayrollLoans).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          cpfNormalized: "52998224725",
          competence: "2026-07",
        }),
      }),
    );
  });

  it("does not query loans when the selected beneficiary has no CPF", async () => {
    mocks.findBeneficiary.mockResolvedValue({
      cpf: null,
      birthDate: new Date("1990-01-01T00:00:00.000Z"),
      inclusionDate: new Date("2022-01-22T00:00:00.000Z"),
      planCode: "HOLDER",
      hasAddon: true,
      dependents: [
        {
          id: "dependent-12345678",
          birthDate: new Date("2015-01-01T00:00:00.000Z"),
          planCode: "DEPENDENT",
          hasAddon: false,
        },
      ],
    });

    const response = await POST(
      calculationRequest({
        ...validInput,
        beneficiaryId: "beneficiary-without-cpf",
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.findPayrollLoans).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      payrollLoans: null,
    });
  });

  it("rejects a selected beneficiary that is not a current holder", async () => {
    mocks.findBeneficiary.mockResolvedValue(null);

    const response = await POST(
      calculationRequest({
        ...validInput,
        beneficiaryId: "dependent-beneficiary",
      }),
    );

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "UNIMED_BENEFICIARY_NOT_CURRENT" },
    });
    expect(mocks.findPayrollLoans).not.toHaveBeenCalled();
  });
});
