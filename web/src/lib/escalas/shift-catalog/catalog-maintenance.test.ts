import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newInput } from "@/components/escalas/workspace/workspace-model";
import { dbFake, sqlError } from "@/test/db-fake";
import { buildEscalaApprovedPolicy } from "../policy/approved-policy";
import type { EscalaEmployee, EscalaShift } from "../types";
import { applyCatalogMaintenance, getTurnoCatalogSeal, previewCatalogMaintenance, readShiftCodeUsage } from "./catalog-maintenance";

const access = vi.hoisted(() => ({ lock: vi.fn(), capability: vi.fn(), global: vi.fn() }));
vi.mock("../access/access", () => ({ lockEscalaAccess: access.lock, requireEscalaCapability: access.capability }));
vi.mock("./catalog", () => ({ lockGlobalTurnoCatalog: access.global }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
const models = dbFake.models;
/** The database spies under short names; the fake keeps the same references across resets. */
const tx = {
  $queryRaw: dbFake.query,
  $executeRaw: dbFake.execute,
  globalShiftCatalogSequence: { findUnique: models.GlobalShiftCatalogSequence.first, update: models.GlobalShiftCatalogSequence.updateFirst },
  globalShiftCatalogEntry: {
    findMany: models.GlobalShiftCatalogEntry.all,
    update: models.GlobalShiftCatalogEntry.updateFirst,
    deleteMany: models.GlobalShiftCatalogEntry.deleteAndCount,
  },
  escalaSolveOperation: { findFirst: models.EscalaSolveOperation.first },
  /** Pages of revisions, served to the raw query below. */
  escalaRevision: { findMany: vi.fn() },
  escalaBranchPolicyVersion: { findMany: models.EscalaBranchPolicyVersion.all },
  escalaWorkforce: { findMany: models.EscalaWorkforce.all },
  escalaImportedTeam: { findMany: models.EscalaImportedTeam.all },
  escalaWorkspace: { findMany: models.EscalaWorkspace.all },
  auditLog: { create: models.AuditLog.create },
};
const client = dbFake.db as never;

const actor = { tenantId: "company", userId: "admin", admin: true, accountSessionId: "session" };
const archived = new Date("2026-11-30T12:00:00Z");
const row = (code: number, firstIn: number, archivedAt: Date | null = null) => ({
  id: `row-${code}`,
  code,
  firstIn,
  firstOut: firstIn + 240,
  secondIn: 0,
  secondOut: 0,
  archivedAt,
});
const shift = (start: number, id = "local"): EscalaShift => ({ id, name: "Local", segments: [{ start, end: start + 240, kind: "WORK" }] });
const person = (id: string): EscalaEmployee => ({
  id: "person",
  registration: "0001",
  name: "Exemplo",
  sector: "Caixa",
  role: "Atendente",
  weeklyHours: 42,
  activeFrom: "2026-01-01",
  offMode: "VARIABLE",
  offPattern: "ANY",
  fixedOffDays: [],
  preferredOffDays: [],
  maxConsecutiveSundays: 2,
  historyKnown: false,
  history: [],
  shiftIds: [id],
  scheduleMode: "TIMED",
});
function revision(shifts: EscalaShift[], employees: EscalaEmployee[] = []) {
  return {
    id: "history",
    workspaceId: "draft",
    revision: 1,
    approvedPolicyVersionId: null,
    status: "DRAFT",
    input: { ...newInput("06", "Loja", "2026-12", 42), shifts, employees },
  };
}

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("provisional global catalog maintenance", { timeout: 30_000 }, () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbFake.reset();
    tx.globalShiftCatalogSequence.findUnique.mockResolvedValue({ nextCode: 2000, sealedAt: null });
    tx.globalShiftCatalogEntry.findMany.mockResolvedValue([row(1500, 540), row(1501, 480), row(1503, 600, archived)]);
    tx.escalaSolveOperation.findFirst.mockResolvedValue(null);
    tx.escalaRevision.findMany.mockResolvedValue([]);
    let offset = 0;
    tx.$queryRaw.mockImplementation(async ({ sql, values }) => {
      const [after, take, known] = values as [string, number, string[]];
      expect(sql).toContain("sha256");
      if (!after) offset = 0;
      const rows: ReturnType<typeof revision>[] = await tx.escalaRevision.findMany({ take, skip: offset });
      offset += rows.length;
      return rows.map(({ input, ...meta }) => {
        const text = JSON.stringify(input);
        const fingerprint = createHash("sha256").update(text).digest("hex");
        return { ...meta, fingerprint, bytes: Buffer.byteLength(text), input: known.includes(fingerprint) ? null : input };
      });
    });
    tx.escalaBranchPolicyVersion.findMany.mockResolvedValue([]);
    tx.escalaWorkforce.findMany.mockResolvedValue([]);
    tx.escalaImportedTeam.findMany.mockResolvedValue([]);
    tx.escalaWorkspace.findMany.mockResolvedValue([]);
  });

  it("reports a code or clock found in a saved schedule as used, with references held still", async () => {
    tx.escalaRevision.findMany.mockResolvedValue([revision([shift(660, "catalog-1504"), shift(480, "linked")], [person("linked")])]);
    const used = await readShiftCodeUsage(client);
    expect(used(1504, ["01:00", "02:00", "00:00", "00:00"])).toBe(true);
    expect(used(341, ["08:00", "12:00", "00:00", "00:00"])).toBe(true);
    expect(used(1500, ["09:00", "13:00", "00:00", "00:00"])).toBe(false);
    expect(tx.$executeRaw.mock.calls[0]?.[0].sql).toContain("LOCK TABLE");
  });

  it("counts a payroll code named by a saved choice as used, with the payroll reference locked first", async () => {
    const chosen = {
      ...person("local"),
      manualShiftOverrides: [
        {
          shiftId: "local",
          catalogCode: 100,
          markings: ["11:00", "15:00", "00:00", "00:00"] as const,
          effectiveFrom: "2026-12-01",
          effectiveUntil: "2026-12-31",
        },
      ],
    };
    tx.escalaRevision.findMany.mockResolvedValue([revision([shift(660)], [chosen as unknown as EscalaEmployee])]);
    const used = await readShiftCodeUsage(client, true);
    expect(used(100, ["09:00", "13:00", "00:00", "00:00"])).toBe(true);
    expect(tx.$executeRaw.mock.calls[0]?.[0].sql).toContain("EscalaPayrollShiftReference");
  });

  it("preserves explicit IDs and archives but orders geographies linked without a code", async () => {
    tx.globalShiftCatalogEntry.findMany.mockResolvedValue([row(1500, 540), row(1501, 480), row(1503, 600, archived), row(1504, 660)]);
    tx.escalaRevision.findMany.mockResolvedValue([revision([shift(660, "catalog-1504"), shift(480, "linked")], [person("linked")])]);
    const preview = await previewCatalogMaintenance(actor, "BY_TIME");
    expect(preview).toMatchObject({
      blockedReason: null,
      protectedCount: 2,
      changes: [
        { code: 1501, nextCode: 1500 },
        { code: 1500, nextCode: 1501 },
      ],
    });
    expect(preview.previewId).toMatch(/^[a-f0-9]{64}$/);
    expect(tx.globalShiftCatalogEntry.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("protects published markings even without an explicit code and imported two-mark schedules from deletion", async () => {
    tx.globalShiftCatalogEntry.findMany.mockResolvedValue([row(1500, 540), row(1501, 480), row(1504, 600), row(1505, 660)]);
    const imported = {
      ...person("other"),
      sourceSchedule: { report: "FPRE136" as const, code: "1", description: "", weekday: "10:00-14:00", saturday: "00:00-00:00" },
    };
    tx.escalaRevision.findMany.mockResolvedValue([
      { ...revision([shift(480, "published")], [person("published")]), status: "PUBLISHED" },
      { ...revision([shift(540, "other")], [imported]), id: "another-revision" },
    ]);
    const reorder = await previewCatalogMaintenance(actor, "BY_TIME");
    expect(reorder.changes.map(change => change.code)).toEqual([1504, 1505]);
    const remove = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    expect(remove.changes.map(change => change.code)).toEqual([1505]);
  });

  it("permutes real codes under deferred uniqueness, with no change to times or sequence", async () => {
    const rows = [row(1500, 540), row(1501, 480), row(1503, 600, archived)];
    const live = structuredClone(rows);
    tx.globalShiftCatalogEntry.findMany.mockResolvedValue(rows);
    tx.globalShiftCatalogEntry.update.mockImplementation(async ({ where, data }) => {
      const target = live.find(item => item.id === where.id && item.code === where.code);
      if (!target) throw new Error("CAS");
      Object.assign(target, data);
      return target;
    });
    const preview = await previewCatalogMaintenance(actor, "BY_TIME");
    await expect(applyCatalogMaintenance(actor, "BY_TIME", preview.previewId)).resolves.toEqual({ changedCount: 2 });
    expect(live).toEqual([{ ...rows[0], code: 1501 }, { ...rows[1], code: 1500 }, rows[2]]);
    expect(tx.globalShiftCatalogEntry.update.mock.calls.map(([call]) => call.data)).toEqual([{ code: 1500 }, { code: 1501 }]);
    expect(tx.globalShiftCatalogSequence.update).not.toHaveBeenCalled();
    const locks = tx.$executeRaw.mock.calls.map(([statement]) => statement.sql);
    expect(locks[0]).toMatch(/LOCK TABLE[\s\S]+EscalaRevision[\s\S]+SHARE ROW EXCLUSIVE MODE NOWAIT/);
    expect(locks[1]).toContain('SET CONSTRAINTS "GlobalShiftCatalogEntry_code_key" DEFERRED');
    expect(access.lock.mock.invocationCallOrder[1]).toBeLessThan(access.capability.mock.invocationCallOrder[1]);
    expect(access.capability.mock.invocationCallOrder[1]).toBeLessThan(access.global.mock.invocationCallOrder[1]);
    expect(access.global.mock.invocationCallOrder[1]).toBeLessThan(tx.$executeRaw.mock.invocationCallOrder[0]);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.escalaRevision.findMany.mock.invocationCallOrder[1]);
    expect(tx.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(tx.globalShiftCatalogEntry.update.mock.invocationCallOrder[0]);
    expect(tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entityId: "global",
          metadata: expect.objectContaining({ tenantId: "company", operation: "BY_TIME" }),
        }),
      }),
    );
  });

  it("checks all companies, retains linked clocks and deletes unused definitions only", async () => {
    tx.globalShiftCatalogEntry.findMany.mockResolvedValue(Array.from({ length: 7 }, (_, i) => row(1500 + i, 420 + i * 60)));
    tx.escalaRevision.findMany.mockResolvedValue([{ ...revision([shift(420, "catalog-1500")]), tenantId: "foreign" }]);
    tx.escalaImportedTeam.findMany.mockResolvedValue([
      { branchCode: "06", sourceWorkspaceId: "old", sourceRevision: 1, snapshot: { version: 1, employees: [person("local")], shifts: [shift(480)] } },
    ]);
    tx.escalaWorkforce.findMany.mockResolvedValue([
      {
        revision: 2,
        snapshot: {
          version: 1,
          people: [{ branchCode: "06", dismissedFrom: null, employee: person("local") }],
          catalogs: [{ branchCode: "06", shifts: [shift(540), shift(660, "unused")] }],
          absences: [],
        },
      },
    ]);
    const input = revision([shift(600)], [person("local")]).input;
    const approval = buildEscalaApprovedPolicy({
      input,
      version: 1,
      selectedSeedAssignments: [],
      provenance: { tenantId: "foreign", approvedById: actor.userId, approvedAt: archived.toISOString(), origin: null },
      regimeModelSelections: [{ id: "template", label: "Modelo", employeeId: "person" }],
    });
    if (!approval.ok) throw new Error("Invalid synthetic approval");
    tx.escalaBranchPolicyVersion.findMany.mockResolvedValue([{ id: "policy", ...approval.value, revokedAt: archived }]);
    const preview = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    expect(preview).toMatchObject({
      blockedReason: null,
      protectedCount: 4,
      changes: [
        { code: 1504, nextCode: null },
        { code: 1505, nextCode: null },
        { code: 1506, nextCode: null },
      ],
    });
    for (const findMany of [tx.escalaRevision.findMany, tx.escalaImportedTeam.findMany, tx.escalaWorkforce.findMany, tx.escalaBranchPolicyVersion.findMany]) {
      expect(findMany.mock.lastCall?.[0]).not.toHaveProperty("where");
    }
    tx.globalShiftCatalogEntry.deleteMany.mockResolvedValue(3);
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).resolves.toEqual({ changedCount: 3 });
    expect(tx.globalShiftCatalogEntry.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["row-1504", "row-1505", "row-1506"] } } });
    expect(tx.globalShiftCatalogSequence.update).not.toHaveBeenCalled();
  });

  it("blocks ambiguity, active generation and too many changes", async () => {
    tx.escalaSolveOperation.findFirst.mockResolvedValueOnce({ id: "active" });
    await expect(previewCatalogMaintenance(actor, "BY_TIME")).resolves.toMatchObject({ changes: [], blockedReason: expect.stringContaining("andamento") });
    tx.escalaRevision.findMany.mockResolvedValueOnce([revision([], [person("missing")])]);
    await expect(previewCatalogMaintenance(actor, "DELETE_UNUSED")).resolves.toMatchObject({
      changes: [],
      blockedReason: expect.stringContaining("históricos"),
    });
    tx.globalShiftCatalogEntry.findMany.mockResolvedValueOnce(Array.from({ length: 251 }, (_, index) => row(1500 + index, 300 + index)));
    await expect(previewCatalogMaintenance(actor, "DELETE_UNUSED")).resolves.toMatchObject({
      changes: [],
      blockedReason: expect.stringContaining("251 alterações"),
    });
    expect(tx.globalShiftCatalogEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects stale actor, operation, catalog and a reference added after preview", async () => {
    const preview = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    const denied = { code: "TURNO_MAINTENANCE_STALE" };
    await expect(applyCatalogMaintenance({ ...actor, userId: "another" }, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject(denied);
    await expect(applyCatalogMaintenance({ ...actor, tenantId: "another" }, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject(denied);
    await expect(applyCatalogMaintenance(actor, "BY_TIME", preview.previewId)).rejects.toMatchObject(denied);
    tx.globalShiftCatalogSequence.findUnique.mockResolvedValueOnce({ nextCode: 2001, sealedAt: null });
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject(denied);
    tx.escalaRevision.findMany.mockResolvedValueOnce([revision([shift(540)], [person("local")])]);
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject(denied);
    expect(tx.globalShiftCatalogEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("scans later pages and never assigns a reserved code that has no catalog row", async () => {
    const histories = Array.from({ length: 25 }, (_, index) => ({
      ...revision(index === 24 ? [shift(390, "catalog-1500")] : []),
      id: `history-${index}`,
      revision: index + 1,
    }));
    tx.escalaRevision.findMany.mockImplementation(async ({ skip, take }) => histories.slice(skip, skip + take));
    tx.globalShiftCatalogEntry.findMany.mockResolvedValue([row(1504, 480)]);
    const preview = await previewCatalogMaintenance(actor, "KEEP_ORDER");
    expect(preview).toMatchObject({ blockedReason: null, changes: [{ code: 1504, nextCode: 1501 }] });
    expect(tx.escalaRevision.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 24, take: 8 }));
  });

  it("keeps the last reference beyond 2,000 retained revisions and rechecks modified input on confirmation", async () => {
    const histories = Array.from({ length: 2010 }, (_, i) => ({ ...revision([]), revision: i + 1, id: `r-${i}` }));
    histories[2009].input.shifts = [shift(420, "catalog-1500")];
    tx.escalaRevision.findMany.mockImplementation(async ({ skip, take }) => histories.slice(skip, skip + take));
    const preview = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    expect(preview.blockedReason).toBeNull();
    expect(preview.changes.some(change => change.code === 1500)).toBe(false);
    histories[2009].input.shifts = [shift(420, "catalog-1501")];
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject({ status: 409 });
    expect(tx.globalShiftCatalogEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("checks an accumulated history over 128 MiB and keeps references from the final page", async () => {
    const sample = revision([shift(540, "local")], [person("local")]);
    sample.input.demands = Array.from({ length: 5_200 }, (_, index) => ({
      id: `cashier-coverage-${index}`,
      date: "2026-12-15",
      sector: "Frente de caixa",
      role: "Operador de caixa",
      start: 480,
      end: 540,
      minimum: 1,
    }));
    const historicalRows = 374;
    expect(Buffer.byteLength(JSON.stringify(sample)) * historicalRows).toBeGreaterThan(230 * 1024 * 1024);
    const histories = Array.from({ length: historicalRows }, (_, index) => ({
      ...sample,
      id: `history-${index}`,
      revision: index + 1,
    }));
    histories.push({
      ...revision([shift(480, "catalog-1500"), shift(600, "published")], [person("published")]),
      id: "last-history",
      revision: historicalRows + 1,
      status: "PUBLISHED",
    });
    tx.escalaRevision.findMany.mockImplementation(async ({ skip, take }) => histories.slice(skip, skip + take));
    tx.globalShiftCatalogEntry.findMany.mockResolvedValue([row(1500, 480), row(1503, 600), row(1504, 660)]);

    const preview = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    expect(preview).toMatchObject({ blockedReason: null, protectedCount: 2, changes: [{ code: 1504, nextCode: null }] });
    expect(tx.globalShiftCatalogEntry.deleteMany).not.toHaveBeenCalled();
    tx.globalShiftCatalogEntry.deleteMany.mockResolvedValue(1);
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).resolves.toEqual({ changedCount: 1 });
    expect(tx.globalShiftCatalogEntry.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { id: { in: ["row-1504"] } } });
  }, 45_000);

  it("rejects preview and apply after sealing even with a previously valid preview", async () => {
    const preview = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    expect(await getTurnoCatalogSeal()).toBeNull();
    tx.globalShiftCatalogSequence.findUnique.mockResolvedValue({ nextCode: 2000, sealedAt: archived });
    expect(await getTurnoCatalogSeal()).toBe(archived.toISOString());
    await expect(previewCatalogMaintenance(actor, "DELETE_UNUSED")).rejects.toMatchObject({ status: 409, code: "TURNO_CATALOG_SEALED" });
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject({ status: 409, code: "TURNO_CATALOG_SEALED" });
    expect(tx.globalShiftCatalogEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("does not wait or write when a reference writer owns an incompatible lock", async () => {
    const preview = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    tx.$executeRaw.mockRejectedValueOnce(sqlError("55P03"));
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject({ status: 409, code: "TURNO_MAINTENANCE_BUSY" });
    expect(tx.globalShiftCatalogEntry.findMany).toHaveBeenCalledTimes(1);
    expect(tx.globalShiftCatalogEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("rechecks authorization before reading or taking global locks", async () => {
    await expect(previewCatalogMaintenance({ ...actor, admin: false }, "KEEP_ORDER")).rejects.toMatchObject({ status: 403 });
    expect(access.global).not.toHaveBeenCalled();
    const preview = await previewCatalogMaintenance(actor, "KEEP_ORDER");
    tx.globalShiftCatalogEntry.findMany.mockClear();
    access.capability.mockRejectedValueOnce(Object.assign(new Error("Revoked"), { status: 403 }));
    await expect(applyCatalogMaintenance(actor, "KEEP_ORDER", preview.previewId)).rejects.toMatchObject({ status: 403 });
    expect(tx.globalShiftCatalogEntry.findMany).not.toHaveBeenCalled();
  });
});
