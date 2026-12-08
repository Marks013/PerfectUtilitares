import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyMunicipalHolidaySettings } from "@/lib/escalas/municipal-holiday-settings";
import { GET, PUT } from "./route";

const mocks = vi.hoisted(() => ({
  guard: vi.fn(), policy: vi.fn(), user: vi.fn(), limit: vi.fn(), execute: vi.fn(), query: vi.fn(),
  find: vi.fn(), createMany: vi.fn(), updateMany: vi.fn(), audit: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access.server", () => ({ requireEscalaAccess: mocks.guard }));
vi.mock("@/lib/api/security", async original => ({
  ...await original<typeof import("@/lib/api/security")>(), enforcePersistentRateLimit: mocks.limit,
}));
vi.mock("@/lib/prisma", () => {
  const database = {
    escalaMunicipalHolidaySettings: { findUnique: mocks.find, createMany: mocks.createMany, updateMany: mocks.updateMany },
    escalaModuleAccessPolicy: { findUnique: mocks.policy }, user: { findFirst: mocks.user },
    $executeRaw: mocks.execute, $queryRaw: mocks.query, auditLog: { create: mocks.audit },
  };
  return { prisma: { ...database, $transaction: (run: (tx: typeof database) => unknown) => run(database) } };
});

const tenantId = "tenant-a";
const admin = { tenantId, userId: "admin", admin: true };
const address = "http://localhost/api/escalas/feriados";
const put = (body: unknown, origin = "http://localhost") => new Request(address, {
  method: "PUT", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body),
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", "1");
  mocks.guard.mockImplementation(async () => ({ ok: true, actor: { ...admin } }));
  mocks.policy.mockResolvedValue({ tenantId, mode: "SCOPED", version: 1 });
  mocks.user.mockImplementation(async ({ where }) => ({ ...where, status: "ACTIVE", role: "ADMIN", securityVersion: 1 }));
  mocks.limit.mockResolvedValue(null);
  mocks.execute.mockResolvedValue(1);
  mocks.query.mockResolvedValue([]);
  mocks.find.mockResolvedValue(null);
  mocks.createMany.mockResolvedValue({ count: 1 });
  mocks.updateMany.mockResolvedValue({ count: 1 });
});
afterEach(() => vi.unstubAllEnvs());

describe("configuração compartilhada de feriados municipais", () => {
  it("reads empty defaults for the authenticated company, then saves and reads distinct dates by municipality", async () => {
    const empty = emptyMunicipalHolidaySettings();
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revision: 0, settings: empty, writesEnabled: true });
    const settings = {
      UMUARAMA: { holidayDates: ["2027-06-28"], closedDates: ["2027-06-28"] },
      ICARAIMA: { holidayDates: ["2027-07-26"], closedDates: [] },
    };
    const saved = await PUT(put({ expectedRevision: 0, settings }));
    expect(saved.status).toBe(200);
    expect(saved.headers.get("cache-control")).toBe("private, no-store");
    expect(await saved.json()).toEqual({ revision: 1, settings, writesEnabled: true });
    expect(mocks.createMany).toHaveBeenCalledExactlyOnceWith({
      data: { tenantId, revision: 1, snapshot: settings }, skipDuplicates: true,
    });
    expect(mocks.execute.mock.calls[0]?.[1]).toBe("escala-access:tenant-a");
    expect(mocks.query).toHaveBeenCalledOnce();
    expect(mocks.audit).toHaveBeenCalledExactlyOnceWith({ data: {
      userId: "admin", action: "UPDATE", entity: "EscalaMunicipalHolidaySettings", entityId: tenantId,
      metadata: { previousRevision: 0, revision: 1 },
    } });
    mocks.find.mockResolvedValue({ revision: 1, snapshot: settings });
    expect(await (await GET()).json()).toEqual({ revision: 1, settings, writesEnabled: true });
    expect(mocks.find.mock.calls.every(([query]) => query.where.tenantId === tenantId)).toBe(true);
  });

  it.each([undefined, "0"])("keeps existing calendars readable and rejects updates before writes when the gate is %s", async flag => {
    vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", flag);
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-25");
    mocks.find.mockResolvedValue({ revision: 2, snapshot: settings });
    const view = await GET();
    expect(view.status).toBe(200);
    expect(await view.json()).toEqual({ revision: 2, settings, writesEnabled: false });
    const update = await PUT(put({ expectedRevision: 2, settings: emptyMunicipalHolidaySettings() }));
    expect(update.status).toBe(409);
    expect(await update.json()).toMatchObject({ error: { code: "ESCALA_HOLIDAY_SETTINGS_PAUSED" } });
    expect(mocks.find).toHaveBeenCalledOnce();
    expect(mocks.limit).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.createMany).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("replaces an existing version only with the current revision and never audits an unsuccessful CAS", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-26");
    mocks.find.mockResolvedValue({ revision: 2, snapshot: emptyMunicipalHolidaySettings() });
    const old = await PUT(put({ expectedRevision: 1, settings }));
    expect(old.status).toBe(409);
    expect(await old.json()).toMatchObject({ error: { code: "ESCALA_HOLIDAY_SETTINGS_STALE" } });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await PUT(put({ expectedRevision: 2, settings }))).status).toBe(409);
    expect(mocks.audit).not.toHaveBeenCalled();
    const saved = await PUT(put({ expectedRevision: 2, settings }));
    expect(await saved.json()).toEqual({ revision: 3, settings, writesEnabled: true });
    expect(mocks.updateMany).toHaveBeenLastCalledWith({ where: { tenantId, revision: 2 }, data: { revision: 3, snapshot: settings } });
    expect(mocks.audit).toHaveBeenCalledOnce();
  });

  it("denies an operator before a read or write", async () => {
    mocks.guard.mockResolvedValue({ ok: true, actor: { tenantId, userId: null, admin: false, moduleSessionId: "operator" } });
    expect((await GET()).status).toBe(403);
    expect((await PUT(put({ expectedRevision: 0, settings: emptyMunicipalHolidaySettings() }))).status).toBe(403);
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it("does not advance the revision when only the input order changes", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.UMUARAMA.holidayDates.push("2027-05-01", "2027-06-26");
    mocks.find.mockResolvedValue({ revision: 2, snapshot: settings });
    const reordered = {
      ...settings, UMUARAMA: { ...settings.UMUARAMA, holidayDates: ["2027-06-26", "2027-05-01"] },
    };
    const response = await PUT(put({ expectedRevision: 2, settings: reordered }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revision: 2, settings, writesEnabled: true });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("rechecks the administrative identity after acquiring the write lock", async () => {
    mocks.user.mockResolvedValueOnce({ ...admin, id: "admin", status: "ACTIVE", role: "ADMIN", securityVersion: 1 });
    mocks.user.mockResolvedValueOnce({ ...admin, id: "admin", status: "INACTIVE", role: "ADMIN", securityVersion: 2 });
    const settings = emptyMunicipalHolidaySettings();
    settings.UMUARAMA.holidayDates.push("2027-06-28");
    expect((await PUT(put({ expectedRevision: 0, settings }))).status).toBe(403);
    expect(mocks.execute).toHaveBeenCalledOnce();
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("refuses cross-origin changes, invalid dates and forged selectors before touching storage", async () => {
    const request = { expectedRevision: 0, settings: emptyMunicipalHolidaySettings() };
    expect((await PUT(put(request, "https://another.example"))).status).toBe(403);
    expect((await PUT(put({ ...request, tenantId: "other-tenant" }))).status).toBe(400);
    request.settings.ICARAIMA.holidayDates.push("2027-02-29");
    expect((await PUT(put(request))).status).toBe(400);
    request.settings.ICARAIMA.holidayDates = [];
    request.settings.ICARAIMA.closedDates = ["2027-07-26"];
    expect((await PUT(put(request))).status).toBe(400);
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.createMany).not.toHaveBeenCalled();
  });
});
