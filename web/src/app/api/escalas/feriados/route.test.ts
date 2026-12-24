import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newInput } from "@/components/escalas/workspace/workspace-model";
import { applyLocalHolidayCalendar } from "@/lib/escalas/calendar/calendar";
import { emptyMunicipalHolidaySettings } from "@/lib/escalas/holidays/municipal-holiday-settings";
import { dbFake } from "@/test/db-fake";
import { GET, POST, PUT } from "./route";

const mocks = vi.hoisted(() => ({ guard: vi.fn(), limit: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: mocks.guard }));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: mocks.limit,
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
const { models } = dbFake;
const spies = {
  policy: models.EscalaModuleAccessPolicy.first,
  user: models.User.first,
  find: models.EscalaMunicipalHolidaySettings.first,
  createMany: models.EscalaMunicipalHolidaySettings.createAndCount,
  updateMany: models.EscalaMunicipalHolidaySettings.updateAndCount,
  findDenials: models.EscalaHolidayWorkDenial.all,
  createDenials: models.EscalaHolidayWorkDenial.createAndCount,
  deleteDenials: models.EscalaHolidayWorkDenial.deleteAndCount,
  groupBranches: models.EscalaWorkspace.aggregate,
  findPlans: models.EscalaWorkspace.all,
  findRevisions: models.EscalaRevision.all,
  audit: models.AuditLog.create,
  execute: dbFake.execute,
};

const tenantId = "tenant-a";
const admin = { tenantId, userId: "admin", admin: true };
const address = "http://localhost/api/escalas/feriados";
const emptyDenials = { UMUARAMA: [], ICARAIMA: [] };
const put = (body: unknown, origin = "http://localhost") =>
  new Request(address, {
    method: "PUT",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const preview = (body: unknown, origin = "http://localhost") =>
  new Request(address, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", "1");
  mocks.guard.mockImplementation(async () => ({ ok: true, actor: { ...admin } }));
  spies.policy.mockResolvedValue({ tenantId, mode: "SCOPED", version: 1 });
  spies.user.mockImplementation(async ({ where }) => ({ ...where, status: "ACTIVE", role: "ADMIN", securityVersion: 1 }));
  mocks.limit.mockResolvedValue(null);
  spies.find.mockResolvedValue(null);
  spies.findDenials.mockResolvedValue([]);
  spies.groupBranches.mockResolvedValue([{ branchCode: "01" }, { branchCode: "02" }]);
  spies.findPlans.mockResolvedValue([]);
  spies.findRevisions.mockResolvedValue([]);
  spies.createMany.mockResolvedValue(1);
  spies.updateMany.mockResolvedValue(1);
});
afterEach(() => vi.unstubAllEnvs());

describe("configuração compartilhada de feriados municipais", () => {
  it("previews Icaraíma dates only for branch 02, labels publications preserved and never writes", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-25");
    settings.ICARAIMA.closedDates.push("2027-07-25");
    const july = { startDate: "2027-07-01", endDate: "2027-07-31" };
    const current = { ...july, branchCode: "02", branchName: "Icaraíma" };
    const published = { ...current, endDate: "2027-07-30" };
    const input = { ...newInput("02", "Icaraíma", "2027-07", 42), ...july };
    const localized = applyLocalHolidayCalendar({ ...input, policy: { ...input.policy, calendarMode: "LOCAL" } });
    spies.findPlans.mockResolvedValue([
      { ...current, id: "draft", revision: 2, status: "DRAFT" },
      { ...published, id: "published", revision: 3, status: "PUBLISHED" },
    ]);
    spies.findRevisions.mockResolvedValue([{ workspaceId: "draft", input: localized }]);
    const response = await POST(preview({ expectedRevision: 0, settings }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      revision: 0,
      changes: [{ municipality: "ICARAIMA", date: "2027-07-25", name: "Fundação de Icaraíma", before: "OPEN_HOLIDAY", after: "CLOSED_HOLIDAY" }],
      drafts: [{ ...current, dates: ["2027-07-25"] }],
      publications: [{ ...published, dates: ["2027-07-25"] }],
    });
    expect(spies.findPlans).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          tenantId,
          status: { in: ["DRAFT", "PUBLISHED"] },
          OR: [
            { branchCode: { in: ["02"] }, OR: [{ startDate: { lte: "2027-07-25" }, endDate: { gte: "2027-07-25" } }] },
            // Drafts keep the profile stamped at creation, so each snapshot decides for itself.
            { status: "DRAFT", branchCode: { in: ["01", "02"] }, OR: [{ startDate: { lte: "2027-07-25" }, endDate: { gte: "2027-07-25" } }] },
          ],
        },
        select: { id: true, revision: true, branchCode: true, branchName: true, startDate: true, endDate: true, status: true },
      }),
    );
    expect(spies.findRevisions).toHaveBeenCalledExactlyOnceWith({
      where: { tenantId, OR: [{ workspaceId: "draft", revision: 2 }] },
      select: { workspaceId: true, input: true },
    });
    expect(spies.createMany).not.toHaveBeenCalled();
    expect(spies.updateMany).not.toHaveBeenCalled();
    expect(spies.audit).not.toHaveBeenCalled();
  });

  it("applies the 250-plan limit after the municipal filter and includes legacy branch aliases", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-25");
    settings.ICARAIMA.closedDates.push("2027-07-25");
    const scope = { startDate: "2027-07-01", endDate: "2027-07-31", revision: 1, status: "PUBLISHED" };
    const unrelated = Array.from({ length: 251 }, (_, i) => ({ ...scope, id: `u-${i}`, branchName: "Umuarama", branchCode: "01" }));
    const plans = [...unrelated, { ...scope, id: "local", branchName: "Icaraíma", branchCode: " 0002 " }];
    spies.groupBranches.mockResolvedValue([{ branchCode: "01" }, { branchCode: " 0002 " }]);
    spies.findPlans.mockImplementation(async ({ where, take }) =>
      plans
        .filter(plan =>
          where.OR.some(
            (condition: { branchCode?: { in: string[] }; status?: string }) =>
              (!condition.status || condition.status === plan.status) && (!condition.branchCode || condition.branchCode.in.includes(plan.branchCode)),
          ),
        )
        .slice(0, take),
    );
    const response = await POST(preview({ expectedRevision: 0, settings }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ drafts: [], publications: [{ branchCode: "02", dates: ["2027-07-25"] }] });
    expect(spies.groupBranches).toHaveBeenCalledExactlyOnceWith({
      by: ["branchCode"],
      aggregate: { n: "count" },
      where: { tenantId, status: { in: ["DRAFT", "PUBLISHED"] }, OR: [{ startDate: { lte: "2027-07-25" }, endDate: { gte: "2027-07-25" } }] },
    });
    expect(spies.findRevisions).not.toHaveBeenCalled();
    plans.push(...unrelated.slice(0, 250).map(plan => ({ ...plan, branchCode: " 0002 " })));
    const limited = await POST(preview({ expectedRevision: 0, settings }));
    expect(limited.status).toBe(422);
    expect(await limited.json()).toMatchObject({ error: { code: "ESCALA_HOLIDAY_PREVIEW_LIMIT" } });
    expect(spies.findRevisions).not.toHaveBeenCalled();
  });

  it("scans only drafts when no branch currently belongs to the edited municipality", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-25");
    settings.ICARAIMA.closedDates.push("2027-07-25");
    spies.groupBranches.mockResolvedValue([{ branchCode: "01" }]);
    spies.findPlans.mockResolvedValue([]);
    const response = await POST(preview({ expectedRevision: 0, settings }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ changes: [{ date: "2027-07-25" }], drafts: [], publications: [] });
    expect(spies.findPlans).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: expect.objectContaining({ OR: [expect.objectContaining({ status: "DRAFT", branchCode: { in: ["01"] } })] }),
      }),
    );
  });

  it("keeps the automatic holiday on removing an equivalent adjustment and skips unchanged settings", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.UMUARAMA.holidayDates.push("2027-06-26");
    spies.find.mockResolvedValue({ revision: 3, snapshot: settings });
    const unchanged = await POST(preview({ expectedRevision: 3, settings: emptyMunicipalHolidaySettings() }));
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toEqual({ revision: 3, changes: [], drafts: [], publications: [] });
    expect(spies.findPlans).toHaveBeenCalledOnce();
    spies.findPlans.mockClear();
    expect((await POST(preview({ expectedRevision: 3, settings }))).status).toBe(200);
    expect(spies.findPlans).not.toHaveBeenCalled();
    expect(spies.updateMany).not.toHaveBeenCalled();
  });

  it("lists effects on the exact manual draft even when the municipal default does not change", async () => {
    const input = newInput("02", "Icaraíma", "2027-07", 42);
    const manual = {
      ...input,
      policy: { ...input.policy, calendarMode: "MANUAL", holidayDates: [], closedDates: [], paidHolidayDates: [], authorizedHolidayDates: [] },
    };
    spies.findPlans.mockResolvedValue([
      { branchCode: "02", branchName: "Icaraíma", startDate: input.startDate, endDate: input.endDate, id: "draft", revision: 1, status: "DRAFT" },
    ]);
    spies.findRevisions.mockResolvedValue([{ workspaceId: "draft", input: manual }]);
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-25");
    const response = await POST(preview({ expectedRevision: 0, settings }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ changes: [], drafts: [{ branchCode: "02", dates: ["2027-07-25"] }] });
    expect(spies.audit).not.toHaveBeenCalled();
  });

  it("checks origin, revision and writes flag before scanning plans for a preview", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-26");
    const body = { expectedRevision: 2, settings };
    expect((await POST(preview(body, "https://another.example"))).status).toBe(403);
    const stale = await POST(preview(body));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "ESCALA_HOLIDAY_SETTINGS_STALE" } });
    vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", "0");
    expect((await POST(preview(body))).status).toBe(409);
    expect(spies.findPlans).not.toHaveBeenCalled();
    expect(spies.audit).not.toHaveBeenCalled();
  });
  it("reads empty defaults for the authenticated company, then saves and reads distinct dates by municipality", async () => {
    const empty = emptyMunicipalHolidaySettings();
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revision: 0, settings: empty, writesEnabled: true, holidayWorkDenials: emptyDenials });
    const settings = {
      UMUARAMA: { holidayDates: ["2027-06-28"], closedDates: ["2027-06-28"] },
      ICARAIMA: { holidayDates: ["2027-07-26"], closedDates: [] },
    };
    const saved = await PUT(put({ expectedRevision: 0, settings }));
    expect(saved.status).toBe(200);
    expect(saved.headers.get("cache-control")).toBe("private, no-store");
    expect(await saved.json()).toEqual({ revision: 1, settings, writesEnabled: true, holidayWorkDenials: emptyDenials });
    expect(spies.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [{ tenantId, revision: 1, snapshot: settings }],
      skipDuplicates: true,
    });
    expect(spies.execute.mock.calls[0]?.[0].values).toEqual(["escala-access:tenant-a"]);
    expect(spies.audit).toHaveBeenCalledExactlyOnceWith({
      data: {
        userId: "admin",
        action: "UPDATE",
        entity: "EscalaMunicipalHolidaySettings",
        entityId: tenantId,
        metadata: {
          previousRevision: 0,
          revision: 1,
          changes: [
            { municipality: "UMUARAMA", date: "2027-06-28", before: "NO_OVERRIDE", after: "REGISTERED_CLOSED" },
            { municipality: "ICARAIMA", date: "2027-07-26", before: "NO_OVERRIDE", after: "REGISTERED_OPEN" },
          ],
        },
      },
    });
    spies.find.mockResolvedValue({ revision: 1, snapshot: settings });
    expect(await (await GET()).json()).toEqual({ revision: 1, settings, writesEnabled: true, holidayWorkDenials: emptyDenials });
    expect(spies.find.mock.calls.every(([query]) => query.where.tenantId === tenantId)).toBe(true);
  });

  it("enables municipal calendar writes by default, like the other kill switches", async () => {
    vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", undefined);
    spies.find.mockResolvedValue({ revision: 1, snapshot: emptyMunicipalHolidaySettings() });
    expect((await (await GET()).json()).writesEnabled).toBe(true);
  });

  it.each(["0"])("keeps existing calendars readable and rejects updates before writes when the gate is %s", async flag => {
    vi.stubEnv("ESCALAS_MUNICIPAL_HOLIDAY_SETTINGS_WRITES", flag);
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-25");
    spies.find.mockResolvedValue({ revision: 2, snapshot: settings });
    const view = await GET();
    expect(view.status).toBe(200);
    expect(await view.json()).toEqual({ revision: 2, settings, writesEnabled: false, holidayWorkDenials: emptyDenials });
    const update = await PUT(put({ expectedRevision: 2, settings: emptyMunicipalHolidaySettings() }));
    expect(update.status).toBe(409);
    expect(await update.json()).toMatchObject({ error: { code: "ESCALA_HOLIDAY_SETTINGS_PAUSED" } });
    expect(spies.find).toHaveBeenCalledOnce();
    expect(mocks.limit).not.toHaveBeenCalled();
    expect(spies.execute).not.toHaveBeenCalled();
    expect(spies.createMany).not.toHaveBeenCalled();
    expect(spies.updateMany).not.toHaveBeenCalled();
    expect(spies.audit).not.toHaveBeenCalled();
  });

  it("replaces an existing version only with the current revision and never audits an unsuccessful CAS", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-26");
    spies.find.mockResolvedValue({ revision: 2, snapshot: emptyMunicipalHolidaySettings() });
    const old = await PUT(put({ expectedRevision: 1, settings }));
    expect(old.status).toBe(409);
    expect(await old.json()).toMatchObject({ error: { code: "ESCALA_HOLIDAY_SETTINGS_STALE" } });
    expect(spies.updateMany).not.toHaveBeenCalled();
    spies.updateMany.mockResolvedValueOnce(0);
    expect((await PUT(put({ expectedRevision: 2, settings }))).status).toBe(409);
    expect(spies.audit).not.toHaveBeenCalled();
    const saved = await PUT(put({ expectedRevision: 2, settings }));
    expect(await saved.json()).toEqual({ revision: 3, settings, writesEnabled: true, holidayWorkDenials: emptyDenials });
    expect(spies.updateMany).toHaveBeenLastCalledWith({ where: { tenantId, revision: 2 }, data: { revision: 3, snapshot: settings } });
    expect(spies.audit).toHaveBeenCalledOnce();
  });

  it("denies an operator before a read or write", async () => {
    mocks.guard.mockResolvedValue({ ok: true, actor: { tenantId, userId: null, admin: false, moduleSessionId: "operator" } });
    expect((await GET()).status).toBe(403);
    expect((await POST(preview({ expectedRevision: 0, settings: emptyMunicipalHolidaySettings() }))).status).toBe(403);
    expect((await PUT(put({ expectedRevision: 0, settings: emptyMunicipalHolidaySettings() }))).status).toBe(403);
    expect(spies.find).not.toHaveBeenCalled();
    expect(spies.createMany).not.toHaveBeenCalled();
  });

  it("does not advance the revision when only the input order changes", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.UMUARAMA.holidayDates.push("2027-05-01", "2027-06-26");
    spies.find.mockResolvedValue({ revision: 2, snapshot: settings });
    const reordered = {
      ...settings,
      UMUARAMA: { ...settings.UMUARAMA, holidayDates: ["2027-06-26", "2027-05-01"] },
    };
    const response = await PUT(put({ expectedRevision: 2, settings: reordered }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revision: 2, settings, writesEnabled: true, holidayWorkDenials: emptyDenials });
    expect(spies.updateMany).not.toHaveBeenCalled();
    expect(spies.audit).not.toHaveBeenCalled();
  });

  it("audits both registered states when removing a single municipal closure", async () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-25");
    settings.ICARAIMA.closedDates.push("2027-07-25");
    spies.find.mockResolvedValue({ revision: 5, snapshot: settings });
    const response = await PUT(put({ expectedRevision: 5, settings: emptyMunicipalHolidaySettings() }));
    expect(response.status).toBe(200);
    expect(spies.audit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: {
            previousRevision: 5,
            revision: 6,
            changes: [{ municipality: "ICARAIMA", date: "2027-07-25", before: "REGISTERED_CLOSED", after: "NO_OVERRIDE" }],
          },
        }),
      }),
    );
  });

  it("reviews and changes holiday-work permission under CAS without changing the calendar snapshot", async () => {
    const settings = emptyMunicipalHolidaySettings();
    const date = "2027-12-25";
    const holidayWorkChanges = [{ municipality: "ICARAIMA", date, allowed: false }];
    const command = { expectedRevision: 0, settings, holidayWorkChanges };
    expect((await POST(preview(command))).status).toBe(200);
    expect(spies.createDenials).not.toHaveBeenCalled();
    const saved = await PUT(put(command));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ revision: 0, settings, writesEnabled: true, holidayWorkDenials: { ...emptyDenials, ICARAIMA: [date] } });
    expect(spies.createDenials).toHaveBeenCalledExactlyOnceWith({ data: [{ tenantId, municipality: "ICARAIMA", date }] });
    expect(spies.execute.mock.invocationCallOrder.at(-1)).toBeLessThan(spies.createDenials.mock.invocationCallOrder[0]);
    expect(spies.createMany).not.toHaveBeenCalled();
    expect(spies.updateMany).not.toHaveBeenCalled();
    expect(spies.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: { previousRevision: 0, revision: 0, changes: [], holidayWorkChanges },
        }),
      }),
    );

    spies.findDenials.mockResolvedValue([
      { municipality: "ICARAIMA", date },
      { municipality: "UMUARAMA", date },
    ]);
    expect((await PUT(put(command))).status).toBe(409);
    const reenable = { ...command, holidayWorkChanges: [{ ...holidayWorkChanges[0], allowed: true }] };
    expect(spies.deleteDenials).not.toHaveBeenCalled();
    const updated = await PUT(put(reenable));
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ revision: 0, holidayWorkDenials: { ICARAIMA: [], UMUARAMA: [date] } });
    expect(spies.deleteDenials).toHaveBeenCalledExactlyOnceWith({ where: { tenantId, OR: [{ municipality: "ICARAIMA", date }] } });
  });

  it("rejects holiday-work permission on ordinary dates and open holidays", async () => {
    const settings = emptyMunicipalHolidaySettings();
    for (const date of ["2027-02-18", "2027-04-21"]) {
      const body = { expectedRevision: 0, settings, holidayWorkChanges: [{ municipality: "UMUARAMA", date, allowed: false }] };
      for (const response of [await POST(preview(body)), await PUT(put(body))]) {
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "ESCALA_HOLIDAY_WORK_NOT_CLOSED" } });
      }
    }
    expect(spies.createDenials).not.toHaveBeenCalled();
  });

  it("rechecks the administrative identity after acquiring the write lock", async () => {
    spies.user.mockResolvedValueOnce({ ...admin, id: "admin", status: "ACTIVE", role: "ADMIN", securityVersion: 1 });
    spies.user.mockResolvedValueOnce({ ...admin, id: "admin", status: "INACTIVE", role: "ADMIN", securityVersion: 2 });
    const settings = emptyMunicipalHolidaySettings();
    settings.UMUARAMA.holidayDates.push("2027-06-28");
    expect((await PUT(put({ expectedRevision: 0, settings }))).status).toBe(403);
    expect(spies.execute.mock.calls.map(c => c[0].values)).toEqual([["escala-access:tenant-a"], ["admin", "tenant-a"]]);
    expect(spies.find).not.toHaveBeenCalled();
    expect(spies.audit).not.toHaveBeenCalled();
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
    expect(spies.find).not.toHaveBeenCalled();
    expect(spies.createMany).not.toHaveBeenCalled();
  });
});
