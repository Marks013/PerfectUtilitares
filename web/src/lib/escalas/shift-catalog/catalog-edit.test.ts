import { beforeEach, describe, expect, it, vi } from "vitest";
import { db as database } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import { deleteTurnoCatalogEntry, listShiftRegistry, updateTurnoCatalogEntry } from "./catalog-edit";
import { readShiftCodeRenumbering } from "./code-renumbering";
import { catalogShiftId, manualCatalogShift } from "./manual-override";
import { assertManualCatalogSelections } from "../draft-save-policy";
import type { EscalaInput } from "../types";
import type { TurnoClockMarks } from "./contracts";

vi.mock("../access/access", () => ({ lockEscalaAccess: async () => undefined, requireEscalaCapability: async () => undefined }));

vi.mock("./catalog-maintenance", () => ({ readShiftCodeUsage: async () => (code: number) => db.used.includes(code) }));

const db = vi.hoisted(() => ({
  used: [] as number[],
  catalog: [] as { id: string; code: number; firstIn: number; firstOut: number; secondIn: number; secondOut: number; archivedAt: Date | null }[],
  payroll: [] as { code: number; markings: string }[],
  audit: [] as { entity: string; metadata: Record<string, unknown> }[],
  nextCode: 1502,
  guard: 0,
}));
// catalog.ts reaches the planning service, which still imports the previous client.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

type Where = { where: Record<string, unknown> };
const match = (where: Record<string, unknown>) => (row: Record<string, unknown>) => Object.entries(where).every(([field, value]) => row[field] === value);

/** In-memory registries behind the fake database. */
function installStore() {
  const { models } = dbFake;
  dbFake.execute.mockImplementation(async ({ sql }) => {
    if (sql.includes("escalas.catalog_admin_edit")) db.guard++;
    return { affectedRows: 0 };
  });
  models.GlobalShiftCatalogEntry.all.mockImplementation(async () => db.catalog);
  models.GlobalShiftCatalogEntry.first.mockImplementation(async ({ where }: Where) => db.catalog.find(match(where)) ?? null);
  models.GlobalShiftCatalogEntry.updateFirst.mockImplementation(async ({ where, data }: Where & { data: object }) =>
    Object.assign(db.catalog.find(match(where)) as object, data),
  );
  models.GlobalShiftCatalogEntry.deleteFirst.mockImplementation(async ({ where }: Where) => {
    const row = db.catalog.find(match(where)) ?? null;
    db.catalog = db.catalog.filter(item => item !== row);
    return row;
  });
  models.GlobalShiftCatalogSequence.updateAndCount.mockImplementation(
    async ({ where, data }: { where: { nextCode: { lte: number } }; data: { nextCode: number } }) => {
      if (db.nextCode > where.nextCode.lte) return 0;
      db.nextCode = data.nextCode;
      return 1;
    },
  );
  models.EscalaPayrollShiftReference.all.mockImplementation(async () => db.payroll);
  models.EscalaPayrollShiftReference.first.mockImplementation(async ({ where }: Where) => db.payroll.find(match(where)) ?? null);
  models.EscalaPayrollShiftReference.updateFirst.mockImplementation(async ({ where, data }: Where & { data: object }) =>
    Object.assign(db.payroll.find(match(where)) as object, data),
  );
  models.EscalaPayrollShiftReference.deleteFirst.mockImplementation(async ({ where }: Where) => {
    const row = db.payroll.find(match(where)) ?? null;
    db.payroll = db.payroll.filter(item => item !== row);
    return row;
  });
  models.AuditLog.create.mockImplementation(async ({ data }: { data: { entity: string; metadata: Record<string, unknown> } }) => {
    db.audit.push(data);
    return data;
  });
  models.AuditLog.all.mockImplementation(async ({ where }: { where: { entity: string } }) => db.audit.filter(row => row.entity === where.entity));
}

const admin = { userId: "admin", tenantId: "tenant", admin: true };
const morning: TurnoClockMarks = ["08:00", "12:00", "13:00", "17:00"];
const later: TurnoClockMarks = ["09:00", "13:00", "14:00", "18:00"];
const short: TurnoClockMarks = ["07:00", "11:00", "00:00", "00:00"];

beforeEach(() => {
  dbFake.reset();
  installStore();
  db.catalog = [
    { id: "a", code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020, archivedAt: null },
    { id: "b", code: 1501, firstIn: 420, firstOut: 660, secondIn: 720, secondOut: 960, archivedAt: null },
  ];
  db.payroll = [
    { code: 341, markings: short.join(" ") },
    { code: 342, markings: "06:00 10:00 00:00 00:00" },
  ];
  db.audit = [];
  db.nextCode = 1502;
  db.guard = 0;
  db.used = [];
});

const change = (code: number, nextCode: number, expectedMarkings: TurnoClockMarks, markings = expectedMarkings) =>
  updateTurnoCatalogEntry(admin, { code, nextCode, expectedMarkings, markings });

describe("administrator correction of codes and clocks", () => {
  it("changes an Escalas code and clock, advances the numbering and records it", async () => {
    await expect(change(1500, 1600, morning, later)).resolves.toEqual({ code: 1600, markings: later, source: "CATALOG" });
    expect(db.catalog[0]).toMatchObject({ code: 1600, firstIn: 540, secondOut: 1080 });
    expect(db.nextCode).toBe(1601);
    expect(db.guard).toBe(1);
    expect(db.audit[0].metadata).toMatchObject({ previousCode: 1500, code: 1600, previousMarkings: morning, markings: later, registry: "CATALOG" });
    await expect(listShiftRegistry(admin, "1600", "ALL", 0)).resolves.toMatchObject({ entries: [{ code: 1600, markings: later, source: "CATALOG" }] });
  });

  it("changes a payroll code and keeps the renumbering followable only while the clock is the same", async () => {
    await change(341, 343, short);
    expect(db.payroll[0]).toEqual({ code: 343, markings: short.join(" ") });
    const current = await readShiftCodeRenumbering(database);
    expect(current(341, short)).toBe(343);
    expect(current(341, morning)).toBe(341);
    await change(343, 343, short, ["07:00", "11:15", "00:00", "00:00"]);
    expect(db.payroll[0].markings).toBe("07:00 11:15 00:00 00:00");
  });

  it("writes nothing when the request repeats the current values", async () => {
    await change(1500, 1500, morning);
    expect(db.audit).toEqual([]);
    expect(db.guard).toBe(0);
  });

  it.each([
    ["TURNO_CODE_IN_USE", () => change(1500, 1501, morning)],
    ["TURNO_CODE_IN_USE", () => change(341, 342, short)],
    ["TURNO_DUPLICATE", () => change(1500, 1500, morning, ["07:00", "11:00", "12:00", "16:00"])],
    ["TURNO_DUPLICATE", () => change(1500, 1500, morning, short)],
    ["TURNO_DUPLICATE", () => change(341, 341, short, morning)],
    ["TURNO_CODE_RANGE", () => change(341, 1500, short)],
    ["TURNO_CODE_RANGE", () => change(1500, 10_000, morning)],
    ["TURNO_CATALOG_STALE", () => change(1500, 1600, later)],
    ["TURNO_NOT_FOUND", () => change(1999, 2000, morning)],
    ["TURNO_MEAL_MINIMUM", () => change(1500, 1500, morning, ["08:00", "12:00", "12:30", "16:00"])],
  ])("rejects %s without writing", async (code, run) => {
    await expect(run()).rejects.toMatchObject({ code });
    expect(db.audit).toEqual([]);
  });

  it("refuses anyone who is not an administrator", async () => {
    const operator = { ...admin, admin: false };
    await expect(updateTurnoCatalogEntry(operator, { code: 1500, nextCode: 1600, expectedMarkings: morning, markings: morning })).rejects.toMatchObject({
      status: 403,
    });
    await expect(listShiftRegistry(operator, "", "ALL", 0)).rejects.toMatchObject({ status: 403 });
    await expect(deleteTurnoCatalogEntry(operator, { code: 1500, expectedMarkings: morning })).rejects.toMatchObject({ status: 403 });
    expect(db.catalog[0].code).toBe(1500);
  });
});

describe("consulting the registered codes", () => {
  it("lists payroll and Escalas codes together and filters by origin, code and clock", async () => {
    db.catalog[1].archivedAt = new Date();
    const codes = async (search: string, filter: "ALL" | "PAYROLL" | "CATALOG" | "ARCHIVED") =>
      (await listShiftRegistry(admin, search, filter, 0)).entries.map(entry => entry.code);
    await expect(codes("", "ALL")).resolves.toEqual([341, 342, 1500, 1501]);
    await expect(codes("", "PAYROLL")).resolves.toEqual([341, 342]);
    await expect(codes("", "ARCHIVED")).resolves.toEqual([1501]);
    await expect(codes("0341", "ALL")).resolves.toEqual([341]);
    await expect(codes("08:00 - 12:00", "CATALOG")).resolves.toEqual([1500]);
  });

  it("pages by code and reports the total", async () => {
    db.payroll = Array.from({ length: 45 }, (_, index) => ({ code: index + 1, markings: `07:00 11:${String(index).padStart(2, "0")} 00:00 00:00` }));
    const first = await listShiftRegistry(admin, "", "PAYROLL", 0);
    expect(first).toMatchObject({ total: 45, nextCursor: "40" });
    const second = await listShiftRegistry(admin, "", "PAYROLL", 40);
    expect(second.entries.map(entry => entry.code)).toEqual([41, 42, 43, 44, 45]);
    expect(second.nextCursor).toBeNull();
  });
});

describe("deleting a code", () => {
  const remove = (code: number, expectedMarkings: TurnoClockMarks) => deleteTurnoCatalogEntry(admin, { code, expectedMarkings });

  it("deletes an unused Escalas code under the database guard and records it", async () => {
    await expect(remove(1500, morning)).resolves.toEqual({ code: 1500 });
    expect(db.catalog.map(row => row.code)).toEqual([1501]);
    expect(db.guard).toBe(1);
    expect(db.audit[0]).toMatchObject({ entity: "EscalaShiftCodeDelete", metadata: { code: 1500, markings: morning, registry: "CATALOG" } });
  });

  it("deletes an unused payroll code", async () => {
    await remove(341, short);
    expect(db.payroll.map(row => row.code)).toEqual([342]);
    expect(db.guard).toBe(0);
  });

  it.each([
    [
      "TURNO_IN_USE",
      () => {
        db.used = [1500];
        return remove(1500, morning);
      },
    ],
    [
      "TURNO_IN_USE",
      () => {
        db.used = [341];
        return remove(341, short);
      },
    ],
    ["TURNO_CATALOG_STALE", () => remove(1500, later)],
    ["TURNO_NOT_FOUND", () => remove(1999, morning)],
  ])("keeps the code on %s", async (code, run) => {
    await expect(run()).rejects.toMatchObject({ code });
    expect(db.catalog).toHaveLength(2);
    expect(db.payroll).toHaveLength(2);
    expect(db.audit).toEqual([]);
  });
});

describe("saved plans after a correction", () => {
  const saved = manualCatalogShift({
    catalogCode: 1500,
    shiftId: "catalog-1500",
    markings: morning,
    effectiveFrom: "2026-12-01",
    effectiveUntil: "2026-12-01",
  });

  it("gives the corrected clock its own local shift and leaves the saved one alone", () => {
    expect(catalogShiftId("catalog", 1500, later, [saved])).toBe("catalog-1500.0900130014001800");
    expect(catalogShiftId("catalog", 1500, morning, [saved])).toBe("catalog-1500");
    expect(catalogShiftId("catalog", 1500, later, [])).toBe("catalog-1500");
  });

  it("keeps the collision guard for a local shift that did not come from a code", () => {
    expect(catalogShiftId("catalog", 1500, later, [{ ...saved, name: "Turno da loja" }])).toBe("catalog-1500");
  });
});

describe("saving a draft written before a correction", () => {
  const choice = { catalogCode: 1500, shiftId: "catalog-1500", markings: morning, effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-10" };
  const input = (until: string, markings = morning) =>
    ({ employees: [{ id: "e1", manualShiftOverrides: [{ ...choice, markings, effectiveUntil: until }] }] }) as unknown as EscalaInput;
  const tx = {} as Parameters<typeof assertManualCatalogSelections>[3];

  it("keeps the saved choice without consulting the corrected catalog", async () => {
    await expect(assertManualCatalogSelections(admin, input("2026-12-05"), input("2026-12-10"), tx)).resolves.toBeUndefined();
  });

  it("still checks a choice that was not saved with that clock", async () => {
    await expect(assertManualCatalogSelections(admin, input("2026-12-10", later), input("2026-12-10"), tx)).rejects.toThrow();
  });
});
