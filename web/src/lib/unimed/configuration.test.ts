import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

vi.mock("@/lib/unimed/access", () => ({
  canUseUnimed: vi.fn(() => true),
}));

import { db } from "@/lib/db";
import { toDbDecimal } from "@/lib/db-values";
import { getUnimedCalculationConfiguration, getUnimedPriceHistory, getUnimedSnapshotConfiguration, saveUnimedConfiguration } from "@/lib/unimed/configuration";
import { dbFake } from "@/test/db-fake";
import { resolvePlanPrice } from "@/lib/health-plan/pricing";

const {
  AuditLog,
  UnimedAddonPriceVersion,
  UnimedAgeBracket,
  UnimedBillingSetting,
  UnimedCalculationRuleVersion,
  UnimedExclusionReason,
  UnimedPlanPriceVersion,
  User,
} = dbFake.models;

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

function planRow(overrides: Record<string, unknown> = {}) {
  return {
    planCode: "UNIFIED",
    ageBracket: { code: "00-18", sortOrder: 1 },
    validFrom: "2026-08-01",
    validTo: null,
    companyAmount: toDbDecimal(116.02),
    employeeAmount: toDbDecimal(40),
    ...overrides,
  };
}

function addonRow(overrides: Record<string, unknown> = {}) {
  return { code: "FUNERAL", validFrom: "2026-08-01", validTo: null, amount: toDbDecimal(12.5), ...overrides };
}

/** Respostas de uma gravação: administrador, faixa já existente e uma vigência posterior. */
function savingDatabase() {
  User.first.mockResolvedValue({ id: "user-1", name: "Administrador", role: "ADMIN", unimedAccess: null });
  UnimedAgeBracket.aggregate.mockResolvedValue({ sortOrder: 10 });
  UnimedAgeBracket.first.mockResolvedValue({ id: "bracket-1" });
  UnimedAgeBracket.create.mockResolvedValue({ id: "bracket-1" });
  UnimedAddonPriceVersion.first.mockResolvedValue({ validFrom: "2026-09-01" });
  UnimedBillingSetting.first.mockResolvedValue({ validFrom: "2026-09-01" });
  UnimedCalculationRuleVersion.first.mockResolvedValue({ validFrom: "2026-09-01" });
}

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
});

afterEach(() => vi.useRealTimers());

describe("Unimed configuration history", () => {
  it.each(["previous", "future"] as const)("reconciles same-date add-ons with a %s period", async side => {
    const tenantId = "tenant-12345678";
    const validFrom = "2026-08-01";
    type Addon = { tenantId: string; code: string; validFrom: string; validTo: string | null };
    const previous = { tenantId, ...addonRow({ code: "AEROMEDICO", validFrom: "2026-07-01", validTo: "2026-07-31" }) } as Addon;
    const current = { tenantId, ...addonRow({ code: "AEROMEDICO", validFrom, validTo: "2026-08-31" }) } as Addon;
    const future = { tenantId, ...addonRow({ code: "AEROMEDICO", validFrom: "2026-09-01" }) } as Addon;
    const other = { ...current, tenantId: "another-tenant" };
    const neighboring = side === "previous" ? previous : future;
    let rows: Addon[] = [neighboring, current, other];
    savingDatabase();
    UnimedPlanPriceVersion.all.mockImplementation(async ({ where }) => {
      if (where.validFrom) return [];
      const periods = side === "future" ? [future.validFrom, validFrom] : [validFrom, previous.validFrom];
      return periods.map(period => ({ validFrom: period, validTo: null }));
    });
    UnimedBillingSetting.first.mockImplementation(async ({ where }) => (where.validFrom.gt && side === "future" ? { validFrom: future.validFrom } : null));
    if (side === "previous") UnimedAddonPriceVersion.first.mockResolvedValue(null);
    UnimedAddonPriceVersion.deleteAndCount.mockImplementation(async ({ where }) => {
      const before = rows.length;
      rows = rows.filter(row => {
        if (row.tenantId !== where.tenantId) return true;
        if (typeof where.validFrom === "string") return row.validFrom !== where.validFrom || where.code?.notIn.includes(row.code);
        return where.validFrom.notIn.includes(row.validFrom);
      });
      return before - rows.length;
    });
    UnimedAddonPriceVersion.upsert.mockImplementation(async ({ create }) => {
      rows = rows.filter(row => row.tenantId !== create.tenantId || row.code !== create.code || row.validFrom !== create.validFrom);
      rows.push(create);
      return create;
    });
    UnimedAddonPriceVersion.all.mockImplementation(async ({ where }) =>
      rows.filter(row => row.tenantId === where.tenantId && row.validFrom <= where.validFrom.lte && (!row.validTo || row.validTo >= where.validFrom.lte)),
    );

    const read = async (date: string, tenant = tenantId) =>
      (await getUnimedCalculationConfiguration(tenant, new Date(date))).addonPrices.map(({ code }) => code);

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
    UnimedAgeBracket.all.mockResolvedValue([{ code: "00-18" }]);
    UnimedPlanPriceVersion.all.mockResolvedValue([planRow()]);
    UnimedAddonPriceVersion.all.mockResolvedValue([addonRow()]);
    UnimedBillingSetting.first.mockResolvedValue({ closure: "AUTOMATIC_DAY_25", validFrom: "2026-08-01", validTo: null });

    const configuration = await getUnimedCalculationConfiguration("tenant-12345678", new Date("2026-08-15T00:00:00.000Z"));

    expect(configuration).toMatchObject({
      ageBrackets: [{ code: "00-18" }],
      planPrices: [{ planCode: "UNIFIED", validFrom: new Date("2026-08-01"), validTo: null }],
      addonPrices: [{ code: "FUNERAL", validFrom: new Date("2026-08-01") }],
      billing: { closure: "AUTOMATIC_DAY_25" },
    });
    expect(configuration.planPrices[0]?.companyAmount.toFixed(2)).toBe("116.02");
    expect(configuration.addonPrices[0]?.amount.toFixed(2)).toBe("12.50");
    expect(dbFake.calls.map(({ model }) => model)).toEqual(["UnimedPlanPriceVersion", "UnimedAddonPriceVersion", "UnimedBillingSetting", "UnimedAgeBracket"]);
    expect(dbFake.calls[0]?.args.where).toEqual({
      tenantId: "tenant-12345678",
      validFrom: { lte: "2026-08-15" },
      OR: [{ validTo: null }, { validTo: { gte: "2026-08-15" } }],
    });
    expect(dbFake.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" });
  });

  it("keeps a retroactive version bounded by the next future version", async () => {
    savingDatabase();
    UnimedPlanPriceVersion.all.mockResolvedValueOnce([
      { validFrom: "2026-09-01", validTo: null },
      { validFrom: "2026-08-01", validTo: null },
    ]);

    await saveUnimedConfiguration("tenant-12345678", "user-12345678", validConfiguration);

    expect(UnimedPlanPriceVersion.updateAndCount).toHaveBeenCalledWith(expect.objectContaining({ data: { validTo: "2026-07-31" } }));
    for (const model of [UnimedPlanPriceVersion, UnimedAddonPriceVersion, UnimedBillingSetting, UnimedCalculationRuleVersion]) {
      expect(model.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ validFrom: "2026-08-01", validTo: "2026-08-31" }),
          update: expect.objectContaining({ validTo: "2026-08-31" }),
        }),
      );
    }
    expect(dbFake.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "Serializable", timeout: 30_000 });
    expect(dbFake.query).toHaveBeenCalledWith({ sql: expect.stringContaining("pg_advisory_xact_lock"), values: ["unimed-config:tenant-12345678"] });
    expect(dbFake.calls.every(call => call.inTransaction)).toBe(true);
  });

  it("keeps only 2027 and 2026 when the 2027 competence is saved", async () => {
    savingDatabase();
    UnimedPlanPriceVersion.all.mockResolvedValueOnce([
      { validFrom: "2026-08-01", validTo: null },
      { validFrom: "2025-08-01", validTo: null },
    ]);
    UnimedAddonPriceVersion.first.mockResolvedValue(null);
    UnimedBillingSetting.first.mockResolvedValue(null);
    UnimedCalculationRuleVersion.first.mockResolvedValue(null);

    const result = await saveUnimedConfiguration("tenant-12345678", "user-12345678", { ...validConfiguration, validFrom: "2027-08-01" });

    for (const model of [UnimedPlanPriceVersion, UnimedAddonPriceVersion, UnimedBillingSetting, UnimedCalculationRuleVersion]) {
      expect(model.deleteAndCount).toHaveBeenCalledWith({
        where: {
          tenantId: "tenant-12345678",
          validFrom: { notIn: ["2027-08-01", "2026-08-01"] },
        },
      });
    }
    expect(result.removedConfigurationPeriods).toEqual(["2025-08-01"]);
  });

  it("rejects a second future configuration before writing and allows it once the pending one is in use", async () => {
    savingDatabase();
    UnimedPlanPriceVersion.all.mockResolvedValue([
      { validFrom: "2027-01-01", validTo: null },
      { validFrom: "2026-12-01", validTo: "2026-12-31" },
    ]);
    UnimedBillingSetting.first.mockResolvedValue(null);
    const candidate = { ...validConfiguration, validFrom: "2027-02-01" };

    await expect(saveUnimedConfiguration("tenant-a", "user-1", candidate)).rejects.toMatchObject({
      name: "UnimedCurrentConfigurationRequiredError",
    });
    expect(UnimedAgeBracket.first).not.toHaveBeenCalled();
    expect(UnimedPlanPriceVersion.deleteAndCount).not.toHaveBeenCalled();
    expect(AuditLog.create).not.toHaveBeenCalled();

    vi.setSystemTime(new Date("2027-01-01T12:00:00Z"));
    await expect(saveUnimedConfiguration("tenant-a", "user-1", candidate)).resolves.toMatchObject({
      removedConfigurationPeriods: ["2026-12-01"],
    });
    expect(UnimedBillingSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ ageBracketSnapshot: candidate.ageBrackets }),
      }),
    );
    // Uma faixa existente não é regravada.
    expect(UnimedAgeBracket.first).toHaveBeenCalledWith({ where: { tenantId: "tenant-a", code: "00-18" }, select: { id: true } });
    expect(UnimedAgeBracket.create).not.toHaveBeenCalled();
  });

  it("creates a missing age bracket as an inactive price identity after the highest order", async () => {
    savingDatabase();
    UnimedAgeBracket.first.mockResolvedValue(null);

    await saveUnimedConfiguration("tenant-a", "user-1", validConfiguration);

    expect(UnimedAgeBracket.create).toHaveBeenCalledWith({
      data: { tenantId: "tenant-a", code: "00-18", label: "0 a 18", minAge: 0, maxAge: 18, sortOrder: 11, active: false },
      select: { id: true },
    });
  });

  it("retains current pricing when replacing a scheduled period and scopes pair removal to the resaved date", async () => {
    savingDatabase();
    UnimedPlanPriceVersion.all.mockResolvedValue([
      { validFrom: "2027-01-01", validTo: null },
      { validFrom: "2026-12-01", validTo: "2026-12-31" },
    ]);
    UnimedBillingSetting.first.mockResolvedValue(null);
    await expect(
      saveUnimedConfiguration("tenant-a", "user-1", {
        ...validConfiguration,
        validFrom: "2027-01-01",
      }),
    ).resolves.toMatchObject({ removedConfigurationPeriods: [] });
    expect(UnimedPlanPriceVersion.deleteAndCount).toHaveBeenCalledWith({
      where: {
        tenantId: "tenant-a",
        validFrom: "2027-01-01",
        NOT: { OR: [{ ageBracketId: "bracket-1", planCode: "1013" }] },
      },
    });
    expect(UnimedPlanPriceVersion.deleteAndCount).toHaveBeenCalledWith({
      where: { tenantId: "tenant-a", validFrom: { notIn: ["2027-01-01", "2026-12-01"] } },
    });
  });

  it("saves the official document for reasons 1, 2 and 8 whatever the form sends", async () => {
    savingDatabase();
    await saveUnimedConfiguration("tenant-a", "user-1", {
      ...validConfiguration,
      reasons: [
        { code: 1, label: "Dependente", documentKind: "NONE" },
        { code: 8, label: "Dispensa", documentKind: "RN561" },
        { code: 9, label: "Outro", documentKind: "INACTIVE_TERM" },
      ],
    });
    expect(UnimedExclusionReason.upsert.mock.calls.map(([call]) => [call.update.documentKind, call.create.documentKind])).toEqual([
      ["RN561", "RN561"],
      ["INACTIVE_TERM", "INACTIVE_TERM"],
      ["INACTIVE_TERM", "INACTIVE_TERM"],
    ]);
  });

  it("calculates with the brackets for the requested date and reuses them for the Excel snapshot", async () => {
    const past = [
      { ...validConfiguration.ageBrackets[0], code: "LOW", maxAge: 39 },
      { ...validConfiguration.ageBrackets[0], code: "HIGH", minAge: 40, maxAge: null, sortOrder: 2 },
    ];
    const future = [
      { ...past[0], maxAge: 49 },
      { ...past[1], minAge: 50 },
    ];
    UnimedBillingSetting.first.mockImplementation(async ({ where }) => ({
      validFrom: "2026-08-01",
      validTo: null,
      ageBracketSnapshot: where.validFrom.lte.startsWith("2026") ? past : future,
    }));
    UnimedPlanPriceVersion.all.mockResolvedValue(
      future.map((ageBracket, i) => planRow({ ageBracket, planCode: "1013", companyAmount: toDbDecimal(i ? 120 : 80) })),
    );
    const referenceDate = new Date("2026-12-01");
    const configuration = await getUnimedCalculationConfiguration("tenant-a", referenceDate);
    const price = resolvePlanPrice({
      birthDate: new Date("1982-01-01"),
      referenceDate,
      planCode: "1013",
      ageBrackets: configuration.ageBrackets,
      prices: configuration.planPrices.map(({ ageBracket, planCode, companyAmount, employeeAmount }) => ({
        planCode,
        ageBracketCode: ageBracket.code,
        companyAmount: companyAmount.toFixed(2),
        employeeAmount: employeeAmount.toFixed(2),
      })),
    });
    expect(price).toMatchObject({ ageBracketCode: "HIGH", companyAmount: "120.00" });
    expect(configuration.planPrices[1]?.ageBracket.minAge).toBe(40);
    expect(UnimedAgeBracket.all).not.toHaveBeenCalled();
    UnimedExclusionReason.all.mockResolvedValue([
      { code: 8, label: "Dispensa S/J", documentKind: "RN561" },
      { code: 9, label: "Outro", documentKind: "RN561" },
    ]);
    const snapshot = await getUnimedSnapshotConfiguration("tenant-a", referenceDate, db);
    expect(snapshot.reasons.map(reason => reason.documentKind)).toEqual(["INACTIVE_TERM", "RN561"]);
    expect(snapshot.ageBrackets).toEqual(past);
    expect((await getUnimedCalculationConfiguration("tenant-a", new Date("2027-01-01"))).ageBrackets).toEqual(future);
  });

  it("returns active and previous price tables in chronological order", async () => {
    UnimedPlanPriceVersion.all
      .mockResolvedValueOnce([{ validFrom: "2026-08-01" }, { validFrom: "2025-08-01" }])
      .mockResolvedValueOnce([planRow({ validTo: "2027-07-31" }), planRow({ validFrom: "2025-08-01", validTo: "2026-07-31" })]);
    UnimedAddonPriceVersion.all.mockResolvedValueOnce([addonRow(), addonRow({ validFrom: "2025-08-01" })]);
    UnimedBillingSetting.all.mockResolvedValueOnce([
      { validFrom: "2026-08-01", ageBracketSnapshot: [{ ...validConfiguration.ageBrackets[0], maxAge: 24 }] },
      { validFrom: "2025-08-01", ageBracketSnapshot: validConfiguration.ageBrackets },
    ]);

    const history = await getUnimedPriceHistory("tenant-12345678");

    expect(history.map(({ status, validFrom, validTo }) => [status, validFrom, validTo])).toEqual([
      ["ACTIVE", new Date("2026-08-01"), new Date("2027-07-31")],
      ["PREVIOUS", new Date("2025-08-01"), new Date("2026-07-31")],
    ]);
    expect(history[0]?.planPrices).toHaveLength(1);
    expect(history[0]?.planPrices[0]?.ageBracket.maxAge).toBe(24);
    expect(history[1]?.planPrices[0]?.ageBracket.maxAge).toBe(18);
    expect(history[1]?.addonPrices).toHaveLength(1);
  });
});
