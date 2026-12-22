import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  findAgeBrackets: vi.fn(),
  findPlanPrices: vi.fn(),
  findAddonPrices: vi.fn(),
  findBilling: vi.fn(),
  findBillingPeriods: vi.fn(),
}));

const readClient = {
  unimedAgeBracket: { findMany: mocks.findAgeBrackets },
  unimedPlanPriceVersion: { findMany: mocks.findPlanPrices },
  unimedAddonPriceVersion: { findMany: mocks.findAddonPrices },
  unimedBillingSetting: { findFirst: mocks.findBilling, findMany: mocks.findBillingPeriods },
};

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/lib/unimed/access", () => ({
  canUseUnimed: vi.fn(() => true),
}));

import {
  getUnimedCalculationConfiguration,
  getUnimedPriceHistory,
  getUnimedSnapshotConfiguration,
  saveUnimedConfiguration,
} from "@/lib/unimed/configuration";
import { resolveUnimedPlanPrice } from "./pricing";

const validConfiguration = {
  validFrom: "2026-08-01",
  billingClosure: "AUTOMATIC_DAY_25" as const,
  annualAdjustmentPercent: 13,
  differencePercent: 1,
  ageBrackets: [
    {
      code: "00-18",
      label: "0 a 18",
      minAge: 0,
      maxAge: 18,
      sortOrder: 1,
    },
  ],
  planPrices: [
    {
      planCode: "1013",
      ageBracketCode: "00-18",
      companyAmount: 116.02,
      employeeAmount: 40,
    },
  ],
  addonPrices: [
    {
      code: "AEROMEDICO",
      label: "Aeromédico",
      amount: 12.5,
    },
  ],
  email: {
    enabled: true,
    recipients: ["unimed@example.com"],
    subjectTemplate: "Solicitação de Coparticipação" as const,
  },
};

function transactionClient() {
  return {
    $queryRaw: vi.fn(),
    user: {
      findFirst: vi.fn().mockResolvedValue({
        id: "user-1",
        name: "Administrador",
        role: "ADMIN",
        unimedAccess: null,
      }),
    },
    unimedModuleSession: { findFirst: vi.fn() },
    unimedAgeBracket: {
      aggregate: vi.fn().mockResolvedValue({ _max: { sortOrder: 10 } }),
      upsert: vi.fn().mockResolvedValue({ id: "bracket-1" }),
    },
    unimedPlanPriceVersion: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    unimedAddonPriceVersion: {
      findMany: vi.fn().mockResolvedValue([
        {
          code: "AEROMEDICO",
          validFrom: new Date("2026-09-01T00:00:00.000Z"),
        },
      ]),
      updateMany: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    unimedBillingSetting: {
      findFirst: vi.fn().mockResolvedValue({
        validFrom: new Date("2026-09-01T00:00:00.000Z"),
      }),
      updateMany: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    unimedCalculationRuleVersion: {
      findFirst: vi.fn().mockResolvedValue({
        validFrom: new Date("2026-09-01T00:00:00.000Z"),
      }),
      updateMany: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    unimedEmailSetting: { upsert: vi.fn() },
    unimedExclusionReason: {
      upsert: vi.fn(),
      updateMany: vi.fn(),
    },
    auditLog: { create: vi.fn() },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
  mocks.transaction.mockImplementation(async callback => callback(readClient));
  mocks.findAgeBrackets.mockResolvedValue([{ code: "00-18" }]);
  mocks.findPlanPrices.mockResolvedValue([{ planCode: "UNIFIED" }]);
  mocks.findAddonPrices.mockResolvedValue([{ code: "FUNERAL" }]);
  mocks.findBilling.mockResolvedValue({ closure: "AUTOMATIC_DAY_25" });
  mocks.findBillingPeriods.mockResolvedValue([]);
});

afterEach(() => vi.useRealTimers());

describe("Unimed configuration history", () => {
  it.each(["previous", "future"] as const)("reconciles same-date add-ons with a %s period", async (side) => {
    const tenantId = "tenant-12345678";
    const validFrom = new Date("2026-08-01");
    const previous = { tenantId, code: "AEROMEDICO", validFrom: new Date("2026-07-01"), validTo: new Date("2026-07-31") };
    const current = { tenantId, code: "AEROMEDICO", validFrom, validTo: new Date("2026-08-31") };
    const future = { tenantId, code: "AEROMEDICO", validFrom: new Date("2026-09-01"), validTo: null };
    const other = { ...current, tenantId: "another-tenant" };
    const neighboring = side === "previous" ? previous : future;
    let rows = [neighboring, current, other];
    const tx = transactionClient();
    tx.unimedPlanPriceVersion.findMany.mockImplementation(async (args) =>
      args.where.validFrom
        ? []
        : side === "future"
          ? [{ validFrom: future.validFrom }, { validFrom }]
          : [{ validFrom }, { validFrom: previous.validFrom }],
    );
    if (side === "previous") {
      tx.unimedAddonPriceVersion.findMany.mockResolvedValue([]);
      tx.unimedBillingSetting.findFirst.mockResolvedValue(null);
    }
    tx.unimedAddonPriceVersion.deleteMany.mockImplementation(async ({ where }) => {
      rows = rows.filter((row) => {
        if (row.tenantId !== where.tenantId) return true;
        if (where.validFrom instanceof Date) {
          return row.validFrom.getTime() !== where.validFrom.getTime() ||
            where.code?.notIn.includes(row.code);
        }
        return where.validFrom.notIn.some(
          (date: Date) => date.getTime() === row.validFrom.getTime(),
        );
      });
    });
    tx.unimedAddonPriceVersion.upsert.mockImplementation(async ({ create }) => {
      rows = rows.filter((row) =>
        row.tenantId !== create.tenantId ||
        row.code !== create.code ||
        row.validFrom.getTime() !== create.validFrom.getTime(),
      );
      rows.push(create);
    });
    mocks.findAddonPrices.mockImplementation(async ({ where }) =>
      rows.filter((row) =>
        row.tenantId === where.tenantId &&
        row.validFrom <= where.validFrom.lte &&
        (!row.validTo || row.validTo >= where.validFrom.lte),
      ),
    );
    mocks.transaction.mockImplementation(async (callback) => callback(tx));

    const read = async (date: string, tenant = tenantId) => {
      mocks.transaction.mockImplementationOnce(async callback => callback(readClient));
      return (await getUnimedCalculationConfiguration(tenant, new Date(date))).addonPrices.map(
        ({ code }) => code,
      );
    };

    const replacement = {
      ...validConfiguration,
      addonPrices: [{ code: "NOVO", label: "Novo adicional", amount: 12.5 }],
    };
    await saveUnimedConfiguration(tenantId, "user-1", replacement);
    await saveUnimedConfiguration(tenantId, "user-1", replacement);

    expect(await read("2026-08-15")).toEqual(["NOVO"]);
    await saveUnimedConfiguration(tenantId, "user-1", {
      ...validConfiguration,
      addonPrices: [],
    });
    expect(await read("2026-08-15")).toEqual([]);
    expect(await read(side === "previous" ? "2026-07-15" : "2026-09-15")).toEqual(["AEROMEDICO"]);
    expect(await read("2026-08-15", other.tenantId)).toEqual(["AEROMEDICO"]);
  });

  it("loads only the four data sets required by the calculation", async () => {
    const referenceDate = new Date("2026-08-15T00:00:00.000Z");

    const configuration = await getUnimedCalculationConfiguration(
      "tenant-12345678",
      referenceDate,
    );

    expect(configuration).toEqual({
      ageBrackets: [{ code: "00-18" }],
      planPrices: [{ planCode: "UNIFIED" }],
      addonPrices: [{ code: "FUNERAL" }],
      billing: { closure: "AUTOMATIC_DAY_25" },
    });
    expect(mocks.findAgeBrackets).toHaveBeenCalledOnce();
    expect(mocks.findPlanPrices).toHaveBeenCalledOnce();
    expect(mocks.findAddonPrices).toHaveBeenCalledOnce();
    expect(mocks.findBilling).toHaveBeenCalledOnce();
  });

  it("keeps a retroactive version bounded by the next future version", async () => {
    const tx = transactionClient();
    tx.unimedPlanPriceVersion.findMany.mockResolvedValueOnce([
        { validFrom: new Date("2026-09-01T00:00:00.000Z") },
        { validFrom: new Date("2026-08-01T00:00:00.000Z") },
      ]);
    mocks.transaction.mockImplementation(
      async (callback: (client: typeof tx) => unknown) =>
        Promise.resolve(callback(tx)),
    );

    await saveUnimedConfiguration(
      "tenant-12345678",
      "user-12345678",
      validConfiguration,
    );

    const expectedPreviousEnd = new Date("2026-07-31T00:00:00.000Z");
    const expectedRetroactiveEnd = new Date("2026-08-31T00:00:00.000Z");

    expect(tx.unimedPlanPriceVersion.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { validTo: expectedPreviousEnd } }),
    );
    expect(tx.unimedPlanPriceVersion.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ validTo: expectedRetroactiveEnd }),
        update: expect.objectContaining({ validTo: expectedRetroactiveEnd }),
      }),
    );
    expect(tx.unimedAddonPriceVersion.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ validTo: expectedRetroactiveEnd }),
        update: expect.objectContaining({ validTo: expectedRetroactiveEnd }),
      }),
    );
    expect(tx.unimedBillingSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ validTo: expectedRetroactiveEnd }),
        update: expect.objectContaining({ validTo: expectedRetroactiveEnd }),
      }),
    );
    expect(tx.unimedCalculationRuleVersion.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ validTo: expectedRetroactiveEnd }),
        update: expect.objectContaining({ validTo: expectedRetroactiveEnd }),
      }),
    );
  });

  it("keeps only 2027 and 2026 when the 2027 competence is saved", async () => {
    const tx = transactionClient();
    tx.unimedPlanPriceVersion.findMany.mockResolvedValueOnce([
        { validFrom: new Date("2026-08-01T00:00:00.000Z") },
        { validFrom: new Date("2025-08-01T00:00:00.000Z") },
      ]);
    tx.unimedAddonPriceVersion.findMany.mockResolvedValueOnce([]);
    tx.unimedBillingSetting.findFirst.mockResolvedValueOnce(null);
    tx.unimedCalculationRuleVersion.findFirst.mockResolvedValueOnce(null);
    mocks.transaction.mockImplementation(
      async (callback: (client: typeof tx) => unknown) =>
        Promise.resolve(callback(tx)),
    );

    const result = await saveUnimedConfiguration(
      "tenant-12345678",
      "user-12345678",
      { ...validConfiguration, validFrom: "2027-08-01" },
    );
    const retainedDates = [
      new Date("2027-08-01T00:00:00.000Z"),
      new Date("2026-08-01T00:00:00.000Z"),
    ];

    for (const repository of [
      tx.unimedPlanPriceVersion,
      tx.unimedAddonPriceVersion,
      tx.unimedBillingSetting,
      tx.unimedCalculationRuleVersion,
    ]) {
      expect(repository.deleteMany).toHaveBeenCalledWith({
        where: {
          tenantId: "tenant-12345678",
          validFrom: { notIn: retainedDates },
        },
      });
    }
    expect(result.removedConfigurationPeriods).toEqual(["2025-08-01"]);
  });

  it("rejects a second future configuration before writing and allows it once the pending one is in use", async () => {
    const tx = transactionClient();
    tx.unimedPlanPriceVersion.findMany.mockResolvedValue([
      { validFrom: new Date("2027-01-01"), validTo: null },
      { validFrom: new Date("2026-12-01"), validTo: new Date("2026-12-31") },
    ]);
    tx.unimedBillingSetting.findFirst.mockResolvedValue(null);
    mocks.transaction.mockImplementation(async callback => callback(tx));
    const candidate = { ...validConfiguration, validFrom: "2027-02-01" };

    await expect(saveUnimedConfiguration("tenant-a", "user-1", candidate)).rejects.toMatchObject({
      name: "UnimedCurrentConfigurationRequiredError",
    });
    expect(tx.unimedAgeBracket.upsert).not.toHaveBeenCalled();
    expect(tx.unimedPlanPriceVersion.deleteMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();

    vi.setSystemTime(new Date("2027-01-01T12:00:00Z"));
    await expect(saveUnimedConfiguration("tenant-a", "user-1", candidate)).resolves.toMatchObject({
      removedConfigurationPeriods: ["2026-12-01"],
    });
    expect(tx.unimedBillingSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ ageBracketSnapshot: candidate.ageBrackets }),
    }));
    expect(tx.unimedAgeBracket.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: {} }));
  });

  it("retains current pricing when replacing a scheduled period and scopes pair removal to the resaved date", async () => {
    const tx = transactionClient();
    tx.unimedPlanPriceVersion.findMany.mockResolvedValue([
      { validFrom: new Date("2027-01-01"), validTo: null },
      { validFrom: new Date("2026-12-01"), validTo: new Date("2026-12-31") },
    ]);
    tx.unimedBillingSetting.findFirst.mockResolvedValue(null);
    mocks.transaction.mockImplementation(async callback => callback(tx));
    await expect(saveUnimedConfiguration("tenant-a", "user-1", {
      ...validConfiguration, validFrom: "2027-01-01",
    })).resolves.toMatchObject({ removedConfigurationPeriods: [] });
    expect(tx.unimedPlanPriceVersion.deleteMany).toHaveBeenCalledWith({
      where: {
        tenantId: "tenant-a", validFrom: new Date("2027-01-01"),
        NOT: { OR: [{ ageBracketId: "bracket-1", planCode: "1013" }] },
      },
    });
    expect(tx.unimedPlanPriceVersion.deleteMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant-a", validFrom: { notIn: [new Date("2027-01-01"), new Date("2026-12-01")] } },
    });
  });

  it("saves the official document for reasons 1, 2 and 8 whatever the form sends", async () => {
    const tx = transactionClient();
    mocks.transaction.mockImplementation(async callback => callback(tx));
    await saveUnimedConfiguration("tenant-a", "user-1", { ...validConfiguration, reasons: [
      { code: 1, label: "Dependente", documentKind: "NONE" },
      { code: 8, label: "Dispensa", documentKind: "RN561" },
      { code: 9, label: "Outro", documentKind: "INACTIVE_TERM" },
    ] });
    expect(tx.unimedExclusionReason.upsert.mock.calls.map(([call]) => [call.update.documentKind, call.create.documentKind])).toEqual([
      ["RN561", "RN561"], ["INACTIVE_TERM", "INACTIVE_TERM"], ["INACTIVE_TERM", "INACTIVE_TERM"],
    ]);
  });

  it("calculates with the brackets for the requested date and reuses them for the Excel snapshot", async () => {
    const past = [
      { ...validConfiguration.ageBrackets[0], code: "LOW", maxAge: 39 },
      { ...validConfiguration.ageBrackets[0], code: "HIGH", minAge: 40, maxAge: null, sortOrder: 2 },
    ];
    const future = [{ ...past[0], maxAge: 49 }, { ...past[1], minAge: 50 }];
    mocks.findBilling.mockImplementation(async ({ where }) => ({
      ageBracketSnapshot: where.validFrom.lte.getUTCFullYear() === 2026 ? past : future,
    }));
    mocks.findPlanPrices.mockResolvedValue(future.map((ageBracket, i) => ({
      ageBracket, planCode: "1013", companyAmount: { toFixed: () => i ? "120.00" : "80.00" },
      employeeAmount: { toFixed: () => "40.00" },
    })));
    const referenceDate = new Date("2026-12-01");
    const configuration = await getUnimedCalculationConfiguration("tenant-a", referenceDate);
    const price = resolveUnimedPlanPrice({
      birthDate: new Date("1982-01-01"), referenceDate, planCode: "1013",
      ageBrackets: configuration.ageBrackets,
      prices: configuration.planPrices.map(({ ageBracket, planCode, companyAmount, employeeAmount }) => ({
        planCode, ageBracketCode: ageBracket.code,
        companyAmount: companyAmount.toFixed(2), employeeAmount: employeeAmount.toFixed(2),
      })),
    });
    expect(price).toMatchObject({ ageBracketCode: "HIGH", companyAmount: "120.00" });
    expect(configuration.planPrices[1]?.ageBracket.minAge).toBe(40);
    expect(mocks.findAgeBrackets).not.toHaveBeenCalled();
    const snapshot = await getUnimedSnapshotConfiguration("tenant-a", referenceDate, {
      ...readClient,
      unimedCalculationRuleVersion: { findFirst: vi.fn() },
      unimedExclusionReason: { findMany: vi.fn().mockResolvedValue([
        { code: 8, label: "Dispensa S/J", documentKind: "RN561" },
        { code: 9, label: "Outro", documentKind: "RN561" },
      ]) },
    } as never);
    expect(snapshot.reasons.map(reason => reason.documentKind)).toEqual(["INACTIVE_TERM", "RN561"]);
    expect(snapshot.ageBrackets).toEqual(past);
    expect((await getUnimedCalculationConfiguration("tenant-a", new Date("2027-01-01"))).ageBrackets).toEqual(future);
  });

  it("returns active and previous price tables in chronological order", async () => {
    const activeDate = new Date("2026-08-01T00:00:00.000Z");
    const previousDate = new Date("2025-08-01T00:00:00.000Z");
    mocks.findPlanPrices
      .mockResolvedValueOnce([
        { validFrom: activeDate },
        { validFrom: previousDate },
      ])
      .mockResolvedValueOnce([
        {
          validFrom: activeDate,
          validTo: new Date("2027-07-31T00:00:00.000Z"),
          planCode: "UNIFIED",
          ageBracket: { code: "00-18", sortOrder: 1 },
        },
        {
          validFrom: previousDate,
          validTo: new Date("2026-07-31T00:00:00.000Z"),
          planCode: "UNIFIED",
          ageBracket: { code: "00-18", sortOrder: 1 },
        },
      ]);
    mocks.findAddonPrices.mockResolvedValueOnce([
      { validFrom: activeDate, code: "FUNERAL" },
      { validFrom: previousDate, code: "FUNERAL" },
    ]);
    mocks.findBillingPeriods.mockResolvedValueOnce([
      { validFrom: activeDate, ageBracketSnapshot: [{ ...validConfiguration.ageBrackets[0], maxAge: 24 }] },
      { validFrom: previousDate, ageBracketSnapshot: validConfiguration.ageBrackets },
    ]);

    const history = await getUnimedPriceHistory("tenant-12345678");

    expect(history.map(({ status, validFrom }) => [status, validFrom])).toEqual([
      ["ACTIVE", activeDate],
      ["PREVIOUS", previousDate],
    ]);
    expect(history[0]?.planPrices).toHaveLength(1);
    expect(history[0]?.planPrices[0]?.ageBracket.maxAge).toBe(24);
    expect(history[1]?.planPrices[0]?.ageBracket.maxAge).toBe(18);
    expect(history[1]?.addonPrices).toHaveLength(1);
  });
});
