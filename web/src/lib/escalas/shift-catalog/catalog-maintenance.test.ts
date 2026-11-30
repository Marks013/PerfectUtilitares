import { beforeEach, describe, expect, it, vi } from "vitest";
import { newInput } from "@/components/escalas/workspace-model";
import { buildEscalaApprovedPolicy } from "../approved-policy";
import type { EscalaEmployee, EscalaShift } from "../types";
import { applyCatalogMaintenance, previewCatalogMaintenance } from "./catalog-maintenance";

const access = vi.hoisted(() => ({ lock: vi.fn(), capability: vi.fn() }));
vi.mock("../access", () => ({ lockEscalaAccess: access.lock, requireEscalaCapability: access.capability }));
const tx = {
  $queryRaw: vi.fn(async () => []),
  shiftCatalogSequence: { findUnique: vi.fn(), update: vi.fn() },
  shiftCatalogEntry: { findMany: vi.fn(), update: vi.fn(), deleteMany: vi.fn() },
  escalaSolveOperation: { findFirst: vi.fn() },
  turnoExportManifest: { findFirst: vi.fn(), findMany: vi.fn() },
  escalaRevision: { findMany: vi.fn() },
  escalaBranchPolicyVersion: { findMany: vi.fn() },
  escalaWorkforce: { findUnique: vi.fn() },
  escalaImportedTeam: { findMany: vi.fn() },
  escalaWorkspace: { findMany: vi.fn() },
  auditLog: { create: vi.fn() },
};
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: (execute: (db: typeof tx) => Promise<unknown>) => execute(tx) },
}));

const actor = { tenantId: "company", userId: "admin", admin: true, accountSessionId: "session" };
const archived = new Date("2026-11-30T12:00:00Z");
const row = (code: number, firstIn: number, archivedAt: Date | null = null) => ({
  id: `row-${code}`, tenantId: actor.tenantId, code, firstIn, firstOut: firstIn + 240, secondIn: 0, secondOut: 0, archivedAt,
});
const shift = (start: number, id = "local"): EscalaShift => ({ id, name: "Local", segments: [{ start, end: start + 240, kind: "WORK" }] });
const person = (id: string): EscalaEmployee => ({
  id: "person", registration: "0001", name: "Exemplo", sector: "Caixa", role: "Atendente", weeklyHours: 42,
  activeFrom: "2026-01-01", offMode: "VARIABLE", offPattern: "ANY", fixedOffDays: [], preferredOffDays: [],
  maxConsecutiveSundays: 2, historyKnown: false, history: [], shiftIds: [id], scheduleMode: "TIMED",
});
function revision(shifts: EscalaShift[], employees: EscalaEmployee[] = []) {
  return { id: "history", workspaceId: "draft", revision: 1, approvedPolicyVersionId: null, status: "PUBLISHED",
    input: { ...newInput("06", "Loja", "2026-12", 42), shifts, employees } };
}

describe("catalog maintenance", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    tx.shiftCatalogSequence.findUnique.mockResolvedValue({ nextCode: 2000 });
    tx.shiftCatalogEntry.findMany.mockResolvedValue([row(1500, 540), row(1501, 480), row(1503, 600, archived)]);
    tx.escalaSolveOperation.findFirst.mockResolvedValue(null);
    tx.turnoExportManifest.findFirst.mockResolvedValue(null);
    tx.turnoExportManifest.findMany.mockResolvedValue([]);
    tx.escalaRevision.findMany.mockResolvedValue([]);
    tx.escalaBranchPolicyVersion.findMany.mockResolvedValue([]);
    tx.escalaWorkforce.findUnique.mockResolvedValue(null);
    tx.escalaImportedTeam.findMany.mockResolvedValue([]);
    tx.escalaWorkspace.findMany.mockResolvedValue([]);
  });

  it("fills holes in current order, leaving archives and used codes anchored", async () => {
    tx.shiftCatalogEntry.findMany.mockResolvedValue([row(1501, 480), row(1503, 540, archived), row(1504, 600), row(1508, 420)]);
    tx.escalaRevision.findMany.mockResolvedValue([revision([shift(600)])]);
    const preview = await previewCatalogMaintenance(actor, "KEEP_ORDER");
    expect(preview).toMatchObject({ blockedReason: null, protectedCount: 2, changes: [
      { code: 1501, nextCode: 1500 }, { code: 1508, nextCode: 1501 },
    ] });
    expect(preview.previewId).toMatch(/^[a-f0-9]{64}$/);
    expect(tx.shiftCatalogEntry.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("permutes clocks with two unique phases and never resets sequence or writes geometries", async () => {
    const rows = [row(1500, 540), row(1501, 480), row(1503, 600, archived)];
    tx.shiftCatalogEntry.findMany.mockResolvedValue(rows);
    const live = structuredClone(rows);
    tx.shiftCatalogEntry.update.mockImplementation(async ({ where, data }) => {
      const target = live.find(item => item.id === where.id && item.code === where.code && item.tenantId === where.tenantId);
      if (!target || live.some(item => item.code === data.code)) throw new Error("Uniqueness/CAS");
      Object.assign(target, data);
    });
    const preview = await previewCatalogMaintenance(actor, "BY_TIME");
    expect(preview.changes.map(change => [change.code, change.nextCode])).toEqual([[1501, 1500], [1500, 1501]]);
    await expect(applyCatalogMaintenance(actor, "BY_TIME", preview.previewId)).resolves.toEqual({ changedCount: 2 });
    expect(live).toEqual([{ ...rows[0], code: 1501 }, { ...rows[1], code: 1500 }, rows[2]]);
    expect(tx.shiftCatalogEntry.update.mock.calls.map(([call]) => call.data.code)).toEqual([-1, -2, 1500, 1501]);
    expect(tx.shiftCatalogSequence.update).not.toHaveBeenCalled();
    expect(access.capability).toHaveBeenLastCalledWith(actor, "settings.manage", undefined, tx);
    expect(access.lock.mock.invocationCallOrder[1]).toBeLessThan(access.capability.mock.invocationCallOrder[1]);
    expect(tx.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(tx.shiftCatalogEntry.update.mock.invocationCallOrder[0]);
    expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      metadata: { tenantId: "company", operation: "BY_TIME", changes: [
        { id: "row-1501", code: 1501, nextCode: 1500, markings: ["08:00", "12:00", "00:00", "00:00"] },
        { id: "row-1500", code: 1500, nextCode: 1501, markings: ["09:00", "13:00", "00:00", "00:00"] },
      ] },
    }) }));
  });

  it("pins old code IDs, imported and global geometry, approvals and expired exported codes", async () => {
    tx.shiftCatalogEntry.findMany.mockResolvedValue([row(1500, 420), row(1501, 480), row(1502, 540), row(1503, 600), row(1504, 660), row(1505, 720), row(1507, 780, archived)]);
    tx.escalaRevision.findMany.mockResolvedValue([revision([shift(450, "catalog-1500")])]);
    tx.escalaImportedTeam.findMany.mockResolvedValue([{ branchCode: "06", sourceWorkspaceId: "old", sourceRevision: 1,
      snapshot: { version: 1, employees: [], shifts: [shift(480)] } }]);
    tx.escalaWorkforce.findUnique.mockResolvedValue({ revision: 2,
      snapshot: { version: 1, people: [], catalogs: [{ branchCode: "06", shifts: [shift(540)] }], absences: [] } });
    const input = revision([shift(600)], [person("local")]).input;
    const approval = buildEscalaApprovedPolicy({ input, version: 1, selectedSeedAssignments: [],
      provenance: { tenantId: actor.tenantId, approvedById: actor.userId, approvedAt: archived.toISOString(), origin: null },
      regimeModelSelections: [{ id: "template", label: "Modelo", employeeId: "person" }],
    });
    if (!approval.ok) throw new Error("Invalid synthetic approval");
    tx.escalaBranchPolicyVersion.findMany.mockResolvedValue([{ id: "policy", ...approval.value, revokedAt: archived }]);
    tx.turnoExportManifest.findMany.mockResolvedValue([{ id: "exported", expiresAt: archived, payload: {
      version: 2, selectionDigest: "a".repeat(64), request: {
        selectionVersion: 2, mode: "CATALOG", scope: "ALL", year: 2026, month: 12, sources: [], codes: [1504],
        filters: { catalogCodes: [], branchCodes: [], registrations: [], employeeKeys: [], sectors: [] },
      },
    } }]);
    const preview = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    expect(preview).toMatchObject({ blockedReason: null, protectedCount: 5,
      changes: [{ code: 1505, nextCode: null }, { code: 1507, nextCode: null }] });
    tx.shiftCatalogEntry.deleteMany.mockResolvedValue({ count: 2 });
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).resolves.toEqual({ changedCount: 2 });
    expect(tx.shiftCatalogEntry.deleteMany).toHaveBeenCalledWith({ where: { tenantId: actor.tenantId, id: { in: ["row-1505", "row-1507"] } } });
    expect(tx.shiftCatalogSequence.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      metadata: { tenantId: "company", operation: "DELETE_UNUSED", changes: [
        { id: "row-1505", code: 1505, nextCode: null, markings: ["12:00", "16:00", "00:00", "00:00"] },
        { id: "row-1507", code: 1507, nextCode: null, markings: ["13:00", "17:00", "00:00", "00:00"] },
      ] },
    }) }));
  });

  it("blocks ambiguities or active usage, and caps changes before returning a preview", async () => {
    tx.escalaSolveOperation.findFirst.mockResolvedValueOnce({ id: "active" });
    await expect(previewCatalogMaintenance(actor, "BY_TIME")).resolves.toMatchObject({ changes: [], blockedReason: expect.stringContaining("andamento") });
    tx.turnoExportManifest.findFirst.mockResolvedValueOnce({ id: "active" });
    await expect(previewCatalogMaintenance(actor, "BY_TIME")).resolves.toMatchObject({ changes: [], blockedReason: expect.stringContaining("vigente") });
    tx.escalaRevision.findMany.mockResolvedValueOnce([{ ...revision([]), input: { unsupported: true } }]);
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", "a".repeat(64))).rejects.toMatchObject({ code: "TURNO_MAINTENANCE_BLOCKED" });
    tx.shiftCatalogEntry.findMany.mockResolvedValueOnce(Array.from({ length: 251 }, (_, index) => row(1500 + index, 300 + index)));
    await expect(previewCatalogMaintenance(actor, "DELETE_UNUSED")).resolves.toMatchObject({ changes: [], blockedReason: expect.stringContaining("demais") });
    expect(tx.shiftCatalogEntry.update).not.toHaveBeenCalled();
    expect(tx.shiftCatalogEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects when caller, operation, catalogue or reference data differ from the preview", async () => {
    const preview = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    const denied = { code: "TURNO_MAINTENANCE_STALE" };
    await expect(applyCatalogMaintenance({ ...actor, userId: "another" }, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject(denied);
    await expect(applyCatalogMaintenance({ ...actor, tenantId: "another" }, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject(denied);
    await expect(applyCatalogMaintenance(actor, "BY_TIME", preview.previewId)).rejects.toMatchObject(denied);
    tx.shiftCatalogSequence.findUnique.mockResolvedValueOnce({ nextCode: 2001 });
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject(denied);
    tx.escalaRevision.findMany.mockResolvedValueOnce([revision([shift(330)])]);
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject(denied);
    expect(tx.shiftCatalogEntry.update).not.toHaveBeenCalled();
    expect(tx.shiftCatalogEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("scans later pages and never assigns a pinned code with no current catalog row", async () => {
    const histories = Array.from({ length: 25 }, (_, index) => ({
      ...revision(index === 24 ? [shift(390, "catalog-1500")] : []),
      id: `history-${index}`, revision: index + 1,
    }));
    tx.escalaRevision.findMany.mockImplementation(async ({ skip, take }) => histories.slice(skip, skip + take));
    tx.shiftCatalogEntry.findMany.mockResolvedValue([row(1504, 480)]);
    const preview = await previewCatalogMaintenance(actor, "KEEP_ORDER");
    expect(preview).toMatchObject({ blockedReason: null, changes: [{ code: 1504, nextCode: 1501 }] });
    expect(tx.escalaRevision.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 24, take: 24 }));
  });

  it("permits two expired legacy manifests with deleted origins, and protects explicit v2 export filters", async () => {
    const legacy = ["old-a", "old-b"].map((workspaceId, index) => ({
      id: `legacy-${index}`, expiresAt: archived, payload: {
        version: 1, month: 12, year: 2026, rowsHash: "a".repeat(64), selections: [
          { workspaceId, revision: 5, employees: [{ employeeId: "member", localShiftId: "local" }] },
        ],
      },
    }));
    tx.turnoExportManifest.findMany.mockResolvedValue([...legacy, { id: "employee", expiresAt: archived, payload: {
      version: 2, selectionDigest: "a".repeat(64), request: {
        selectionVersion: 2, mode: "EMPLOYEES", year: 2026, month: 12,
        sources: [{ workspaceId: "old-a", revision: 5 }], members: [{ workspaceId: "old-a", employeeId: "member", localShiftId: "local" }],
        filters: { catalogCodes: [1501], branchCodes: [], registrations: [], employeeKeys: [], sectors: [] },
      },
    } }]);
    const preview = await previewCatalogMaintenance(actor, "DELETE_UNUSED");
    expect(preview).toMatchObject({ blockedReason: null, protectedCount: 1, changes: [
      { code: 1500, nextCode: null }, { code: 1503, nextCode: null },
    ] });
    tx.turnoExportManifest.findFirst.mockResolvedValueOnce({ id: legacy[0].id });
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).rejects.toMatchObject({ code: "TURNO_MAINTENANCE_BLOCKED" });
    expect(tx.shiftCatalogEntry.deleteMany).not.toHaveBeenCalled();
    tx.shiftCatalogEntry.deleteMany.mockResolvedValueOnce({ count: 2 });
    await expect(applyCatalogMaintenance(actor, "DELETE_UNUSED", preview.previewId)).resolves.toEqual({ changedCount: 2 });
  });

  it("fails closed when an expired manifest has unknown structure", async () => {
    tx.turnoExportManifest.findMany.mockResolvedValue([{ id: "unknown", expiresAt: archived, payload: { version: 99 } }]);
    await expect(previewCatalogMaintenance(actor, "DELETE_UNUSED")).resolves.toMatchObject({
      blockedReason: expect.stringContaining("históricos"), changes: [],
    });
  });

  it("rejects non-administrators and a revoked admin under the access lock before any catalogue reads", async () => {
    await expect(previewCatalogMaintenance({ ...actor, admin: false }, "KEEP_ORDER")).rejects.toMatchObject({ status: 403 });
    const preview = await previewCatalogMaintenance(actor, "KEEP_ORDER");
    tx.shiftCatalogEntry.findMany.mockClear();
    access.capability.mockRejectedValueOnce(Object.assign(new Error("Revoked"), { status: 403 }));
    await expect(applyCatalogMaintenance(actor, "KEEP_ORDER", preview.previewId)).rejects.toMatchObject({ status: 403 });
    expect(tx.shiftCatalogEntry.findMany).not.toHaveBeenCalled();
  });
});
