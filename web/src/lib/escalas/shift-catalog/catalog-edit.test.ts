import { beforeEach, describe, expect, it, vi } from "vitest";
import { readTurnoCatalogEditableEntry, updateTurnoCatalogEntry } from "./catalog-edit";
import { readShiftCodeRenumbering } from "./code-renumbering";
import { catalogShiftId, manualCatalogShift } from "./manual-override";
import { assertManualCatalogSelections } from "../draft-save-policy";
import type { EscalaInput } from "../types";
import type { TurnoClockMarks } from "./contracts";

vi.mock("../access", () => ({ lockEscalaAccess: async () => undefined, requireEscalaCapability: async () => undefined }));

const db = vi.hoisted(() => ({
  catalog: [] as { id: string; code: number; firstIn: number; firstOut: number; secondIn: number; secondOut: number; archivedAt: Date | null }[],
  payroll: [] as { code: number; markings: string }[],
  audit: [] as { entity: string; metadata: Record<string, unknown> }[],
  nextCode: 1502,
  guard: 0,
}));
vi.mock("@/lib/prisma", () => {
  const match = (where: Record<string, unknown>) => (row: Record<string, unknown>) => Object.entries(where.firstIn_firstOut_secondIn_secondOut
    ?? where).every(([field, value]) => row[field] === value);
  const tx = {
    $executeRaw: async (strings: TemplateStringsArray) => { if (strings.join("").includes("escalas.catalog_admin_edit")) db.guard++; },
    globalShiftCatalogEntry: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => db.catalog.find(match(where)) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: object }) => Object.assign(db.catalog.find(row => row.id === where.id) as object, data),
    },
    globalShiftCatalogSequence: { updateMany: async ({ where, data }: { where: { nextCode: { lte: number } }; data: { nextCode: number } }) => {
      if (db.nextCode <= where.nextCode.lte) db.nextCode = data.nextCode;
    } },
    escalaPayrollShiftReference: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => db.payroll.find(match(where)) ?? null,
      findFirst: async ({ where }: { where: Record<string, unknown> }) => db.payroll.find(match(where)) ?? null,
      update: async ({ where, data }: { where: { code: number }; data: object }) => Object.assign(db.payroll.find(row => row.code === where.code) as object, data),
    },
    auditLog: {
      create: async ({ data }: { data: { entity: string; metadata: Record<string, unknown> } }) => { db.audit.push(data); },
      findMany: async ({ where }: { where: { entity: string } }) => db.audit.filter(row => row.entity === where.entity),
    },
  };
  return { prisma: { ...tx, $transaction: (run: (client: typeof tx) => unknown) => run(tx) } };
});

const admin = { userId: "admin", tenantId: "tenant", admin: true };
const morning: TurnoClockMarks = ["08:00", "12:00", "13:00", "17:00"];
const later: TurnoClockMarks = ["09:00", "13:00", "14:00", "18:00"];
const short: TurnoClockMarks = ["07:00", "11:00", "00:00", "00:00"];

beforeEach(() => {
  db.catalog = [{ id: "a", code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020, archivedAt: null },
    { id: "b", code: 1501, firstIn: 420, firstOut: 660, secondIn: 720, secondOut: 960, archivedAt: null }];
  db.payroll = [{ code: 341, markings: short.join(" ") }, { code: 342, markings: "06:00 10:00 00:00 00:00" }];
  db.audit = [];
  db.nextCode = 1502;
  db.guard = 0;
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
    await expect(readTurnoCatalogEditableEntry(admin, 1600)).resolves.toEqual({ code: 1600, markings: later, source: "CATALOG" });
  });

  it("changes a payroll code and keeps the renumbering followable only while the clock is the same", async () => {
    await change(341, 343, short);
    expect(db.payroll[0]).toEqual({ code: 343, markings: short.join(" ") });
    const current = await readShiftCodeRenumbering((await import("@/lib/prisma")).prisma);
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
    await expect(updateTurnoCatalogEntry(operator, { code: 1500, nextCode: 1600, expectedMarkings: morning, markings: morning }))
      .rejects.toMatchObject({ status: 403 });
    await expect(readTurnoCatalogEditableEntry(operator, 1500)).rejects.toMatchObject({ status: 403 });
    expect(db.catalog[0].code).toBe(1500);
  });
});

describe("saved plans after a correction", () => {
  const saved = manualCatalogShift({ catalogCode: 1500, shiftId: "catalog-1500", markings: morning, effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-01" });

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
  const input = (until: string, markings = morning) => ({ employees: [{ id: "e1", manualShiftOverrides: [{ ...choice, markings, effectiveUntil: until }] }] }) as unknown as EscalaInput;
  const tx = {} as Parameters<typeof assertManualCatalogSelections>[3];

  it("keeps the saved choice without consulting the corrected catalog", async () => {
    await expect(assertManualCatalogSelections(admin, input("2026-12-05"), input("2026-12-10"), tx)).resolves.toBeUndefined();
  });

  it("still checks a choice that was not saved with that clock", async () => {
    await expect(assertManualCatalogSelections(admin, input("2026-12-10", later), input("2026-12-10"), tx)).rejects.toThrow();
  });
});
