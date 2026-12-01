import { beforeEach, describe, expect, it, vi } from "vitest";
import { listTurnoCatalogOptions } from "@/lib/escalas/shift-catalog/catalog-options";
import { buildEscalaApprovedPolicy } from "@/lib/escalas/approved-policy";
import { withFixedRestSlots } from "@/lib/escalas/fixed-rest";
import { escalaInputSchema } from "@/lib/escalas/schema";
import type { EscalaInput } from "@/lib/escalas/types";
import { GET, POST } from "./route";

const state = vi.hoisted(() => ({ guard: vi.fn(), workspace: vi.fn(), revision: vi.fn(), catalog: vi.fn(), workforce: vi.fn(), approval: vi.fn(), session: vi.fn(), user: vi.fn(), policy: vi.fn(),
  actor: { userId: null as string | null, tenantId: "t", admin: false, moduleSessionId: "session" }, limit: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access.server", () => ({ requireEscalaAccess: state.guard }));
vi.mock("@/lib/api/security", async original => ({ ...await original<typeof import("@/lib/api/security")>(), enforcePersistentRateLimit: state.limit }));
vi.mock("@/lib/prisma", () => ({ prisma: { escalaWorkspace: { findFirst: state.workspace }, escalaRevision: { findUnique: state.revision },
  escalaWorkforce: { findUnique: state.workforce },
  escalaModuleAccessPolicy: { findUnique: state.policy }, escalaModuleSession: { findFirst: state.session }, user: { findFirst: state.user },
  escalaBranchPolicyVersion: { findFirst: state.approval }, shiftCatalogEntry: { findMany: state.catalog } } }));
function fixture(): EscalaInput {
  return { schemaVersion: 1, branchCode: "01", branchName: "Filial sintética", startDate: "2026-11-30", endDate: "2027-01-03", visibleMonth: "2026-12",
    defaultWeeklyHours: 40, timeZone: "America/Sao_Paulo",
    policy: { source: "Fonte sintética", validFrom: "2026-01-01", validUntil: "2027-12-31", reviewed: true, reviewedBy: "Responsável", weeklyLimit: 44,
      dailyLimitMinutes: 600, compensationAuthorized: true, minInterShiftMinutes: 660, minWeeklyRestMinutes: 2100, minMealMinutes: 60,
      maxConsecutiveWorkDays: 5, limitContinuousWorkBlocks: false, closedDates: [], holidayDates: [], authorizedHolidayDates: [], holidayRestAllowed: true, nightWorkReviewed: false },
    employees: [{ id: "e1", registration: "0007", name: "Pessoa sintética", sector: "A", role: "Atendente", weeklyHours: 40, shiftIds: ["s1"],
      activeFrom: "", scheduleMode: "TIMED", offMode: "VARIABLE", fixedOffDays: [], offPattern: "ANY", maxConsecutiveSundays: 1, preferredOffDays: [], historyKnown: false, history: [] }],
    shifts: [{ id: "s1", name: "Dia", segments: [{ start: 480, end: 720, kind: "WORK" }, { start: 720, end: 780, kind: "BREAK" }, { start: 780, end: 1020, kind: "WORK" }] }], assignments: [], demands: [] };
}
const query = { workspaceId: "w1", expectedRevision: 1, employeeId: "e1", effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-31", search: "", cursor: 0, limit: 1 };
const request = (extra = "") => new Request("http://localhost/api/escalas/turnos/opcoes?workspaceId=w1&expectedRevision=1&employeeId=e1&effectiveFrom=2026-12-01&effectiveUntil=2026-12-31&limit=1" + extra);
beforeEach(() => {
  vi.resetAllMocks(); state.actor = { userId: null, tenantId: "t", admin: false, moduleSessionId: "session" }; state.limit.mockResolvedValue(null);
  state.guard.mockImplementation(async () => ({ ok: true, actor: state.actor }));
  const input = escalaInputSchema.parse(fixture());
  state.workspace.mockResolvedValue({ id: "w1", tenantId: "t", branchCode: "01", branchName: "Filial", startDate: input.startDate, endDate: input.endDate, revision: 1, status: "DRAFT", updatedAt: new Date("2026-12-01") });
  state.revision.mockResolvedValue({ input, revision: 1, status: "DRAFT", approvedPolicyVersionId: "approval", createdAt: new Date("2026-12-01") });
  const built = buildEscalaApprovedPolicy({ input, version: 1, provenance: { tenantId: "t", approvedById: "admin", approvedAt: "2026-11-13T12:00:00.000Z", origin: null },
    selectedSeedAssignments: [], regimeModelSelections: [{ id: "model", label: "Modelo", employeeId: "e1" }] });
  if (!built.ok) throw new Error("Invalid options fixture");
  state.approval.mockResolvedValue({ ...built.value, id: "approval", approvedAt: new Date(built.value.approvedAt), revokedAt: null });
  state.policy.mockResolvedValue({ tenantId: "t", mode: "SCOPED", version: 1 });
  state.session.mockResolvedValue({ id: "session", tenantId: "t", operatorId: "o", permissionVersion: 1, accessPolicyVersion: 1,
    createdAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 60000), revokedAt: null,
    operator: { id: "o", tenantId: "t", active: true, permissionVersion: 1, branchGrants: [{ tenantId: "t", operatorId: "o", branchCode: "01", active: true, capabilities: ["workspace.read", "shift.manage"] }] } });
  state.catalog.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }]);
  state.workforce.mockResolvedValue(null);
});
describe("contextual catalog options with real access and services", () => {
  it("returns only permitted existing definitions with exact context through HTTP", async () => {
    const response = await GET(request()); expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ context: { workspaceId: "w1", revision: 1, employeeId: "e1", effectiveFrom: query.effectiveFrom, effectiveUntil: query.effectiveUntil }, entries: [{ code: 1500 }], nextCursor: null, pageSize: 1 });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(state.catalog).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "t", archivedAt: null, code: { gt: 0 }, OR: [{ firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }] } }));
    expect(POST().status).toBe(405);
  });

  it("keeps approved options after a model enrollment changes personal rests", async () => {
    const revision = await state.revision();
    const employee = withFixedRestSlots({ ...revision.input.employees[0], id: "enrolled" },
      [{ weekday: 1, enabled: true }, { weekday: 3, enabled: false }]);
    revision.input.employees = [employee];
    state.catalog.mockResolvedValue([
      { code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 },
      { code: 1501, firstIn: 420, firstOut: 660, secondIn: 0, secondOut: 0 },
    ]);
    const enrolledRequest = () => new Request(request().url.replace("employeeId=e1", "employeeId=enrolled"));
    const response = await GET(enrolledRequest());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ entries: [{ code: 1500 }] });
    employee.weeklyHours = 42;
    const withoutModel = await GET(enrolledRequest());
    expect(withoutModel.status).toBe(200);
    expect(await withoutModel.json()).toMatchObject({ entries: [] });
  });
  it("returns only approved options for a legacy controlled shift without a persisted schedule mode", async () => {
    const revision = await state.revision();
    delete revision.input.employees[0].scheduleMode;
    const before = structuredClone(revision.input);
    state.catalog.mockResolvedValue([
      { code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 },
      { code: 1501, firstIn: 420, firstOut: 660, secondIn: 0, secondOut: 0 },
    ]);
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ context: { workspaceId: "w1", revision: 1, employeeId: "e1",
      effectiveFrom: query.effectiveFrom, effectiveUntil: query.effectiveUntil }, entries: [
      { code: 1500, markings: ["08:00", "12:00", "13:00", "17:00"], name: "08:00 12:00 13:00 17:00" },
    ], nextCursor: null, pageSize: 1 });
    expect(state.catalog).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "t", archivedAt: null, code: { gt: 0 },
      OR: [{ firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }] } }));
    expect(revision.input).toEqual(before);
  });
  it.each(["UNTIMED", "MISSING", "NO_SHIFT", "LEGACY_ZERO_CLOCK"] as const)(
    "withholds options for %s without broadening scope", async kind => {
      const revision = await state.revision();
      const employee = (revision.input as EscalaInput).employees[0];
      if (kind === "NO_SHIFT") {
        delete employee.scheduleMode;
        employee.shiftIds = [];
      } else if (kind === "LEGACY_ZERO_CLOCK") {
        delete employee.scheduleMode;
        employee.sourceSchedule = { report: "FPRE136", code: "zero", description: "Sem horário",
          weekday: "00:00-00:00 / 00:00-00:00", saturday: "00:00-00:00 / 00:00-00:00" };
      } else employee.scheduleMode = kind;
      const response = await GET(request());
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ entries: [], nextCursor: null });
      expect(state.catalog).not.toHaveBeenCalled();
    },
  );
  it("falls back to the employee reference only when no approved company code matches", async () => {
    state.catalog.mockResolvedValue([{ code: 1501, firstIn: 420, firstOut: 660, secondIn: 0, secondOut: 0 }]);
    const fallback = [{ code: null, branchShiftId: "workspace:s1", name: "08:00 12:00 13:00 17:00",
      markings: ["08:00", "12:00", "13:00", "17:00"] }];
    expect((await listTurnoCatalogOptions(state.actor, query)).entries).toEqual(fallback);
    state.catalog.mockResolvedValue([]); expect((await listTurnoCatalogOptions(state.actor, query)).entries).toEqual(fallback);
  });
  it("searches and paginates compatible local clocks in the selected branch only", async () => {
    const clock = (id: string, start: number, duration = 480) => ({ id, name: id, segments: [
      { start, end: start + 240, kind: "WORK" }, { start: start + 240, end: start + 300, kind: "BREAK" },
      { start: start + 300, end: start + 60 + duration, kind: "WORK" },
    ] });
    state.workforce.mockResolvedValue({ revision: 2, snapshot: { version: 1, people: [], absences: [], catalogs: [
      { branchCode: "01", shifts: [clock("branch-am", 540), clock("branch-pm", 600), clock("wrong-load", 450, 504)] },
      { branchCode: "02", shifts: [clock("outside", 660)] },
    ] } });
    const first = await (await GET(request())).json();
    expect(first.entries).toMatchObject([{ code: 1500 }]);
    const second = await (await GET(request("&cursor=1500"))).json();
    expect(second.entries).toMatchObject([{ code: null, branchShiftId: "branch:branch-am" }]);
    expect(second.nextCursor).toBe("L:1");
    const third = await (await GET(request("&cursor=L%3A1"))).json();
    expect(third.entries).toMatchObject([{ code: null, branchShiftId: "branch:branch-pm" }]);
    expect(third.nextCursor).toBe("L:2");
    const fourth = await (await GET(request("&cursor=L%3A2"))).json();
    expect(fourth.entries).toMatchObject([{ code: null, branchShiftId: "branch:wrong-load", unavailableReason: expect.stringContaining("distribuição semanal") }]);
    expect(fourth.nextCursor).toBeNull();
    expect((await (await GET(request("&search=10%3A00"))).json()).entries).toMatchObject([{ branchShiftId: "branch:branch-pm" }]);
    expect((await (await GET(request("&search=11%3A00"))).json()).entries).toEqual([]);
  });
  it("offers a compatible 8h24 clock already worked in the operational grade, without treating technical history as available", async () => {
    const revision = await state.revision();
    const clock = (id: string, start: number, workMinutes: number) => ({ id, name: id, segments: [
      { start, end: start + 240, kind: "WORK" as const }, { start: start + 240, end: start + 300, kind: "BREAK" as const },
      { start: start + 300, end: start + 60 + workMinutes, kind: "WORK" as const },
    ] });
    revision.input.defaultWeeklyHours = 42;
    revision.input.employees[0].weeklyHoursMode = "BRANCH";
    revision.input.shifts.push(clock("grade-visivel", 540, 504), clock("fora-da-grade", 600, 504));
    revision.input.assignments = [
      { employeeId: "e1", date: "2026-12-07", kind: "WORK", shiftId: "grade-visivel", locked: false },
      { employeeId: "e1", date: "2027-01-02", kind: "WORK", shiftId: "fora-da-grade", locked: false },
    ];
    state.catalog.mockResolvedValue([]);
    state.workforce.mockResolvedValue({ revision: 2, snapshot: { version: 1, people: [], absences: [], catalogs: [
      { branchCode: "01", shifts: [clock("base-7h20", 480, 440)] },
    ] } });
    const result = await (await GET(request())).json();
    expect(result.entries).toEqual([{ code: null, branchShiftId: "workspace:grade-visivel", name: "09:00 13:00 14:00 18:24",
      markings: ["09:00", "13:00", "14:00", "18:24"] }]);
    expect(result.nextCursor).toBe("L:1");
    const unavailable = await (await GET(request("&cursor=L%3A1"))).json();
    expect(unavailable.entries).toMatchObject([{ branchShiftId: "branch:base-7h20", unavailableReason: expect.any(String) }]);
    expect((await (await GET(request("&search=10%3A00"))).json()).entries).toEqual([]);
  });
  it("keeps a duplicated company code searchable but warns when the branch marks that clock as incompatible", async () => {
    const revision = await state.revision();
    revision.input.defaultWeeklyHours = 42;
    revision.input.employees[0].weeklyHoursMode = "BRANCH";
    const shift = revision.input.shifts[0];
    state.workforce.mockResolvedValue({ revision: 2, snapshot: { version: 1, people: [], absences: [], catalogs: [
      { branchCode: "01", shifts: [{ ...shift, id: "local-equivalent" }] },
    ] } });
    const response = await GET(request("&search=1500"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ entries: [{ code: 1500, unavailableReason: expect.stringContaining("distribuição semanal") }],
      nextCursor: null });
    expect((await (await GET(request("&search=08%3A00"))).json()).entries).toMatchObject([
      { code: 1500, unavailableReason: expect.any(String) },
    ]);
  });
  it("rejects stale revision, missing person, outside dates and revoked approval", async () => {
    expect((await GET(new Request(request().url.replace("expectedRevision=1", "expectedRevision=2")))).status).toBe(409);
    expect((await GET(new Request(request().url.replace("employeeId=e1", "employeeId=foreign")))).status).toBe(404);
    expect((await GET(new Request(request().url.replace("2026-12-31", "2027-01-04")))).status).toBe(400);
    const approval = await state.approval(); state.approval.mockResolvedValue({ ...approval, revokedAt: new Date() });
    expect((await GET(request())).status).toBe(409); expect(state.catalog).not.toHaveBeenCalled();
  });
  it("withholds the page after session revocation during the query", async () => {
    state.catalog.mockImplementationOnce(async () => { const session = await state.session(); state.session.mockResolvedValue({ ...session, revokedAt: new Date() }); return [{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }]; });
    const response = await GET(request()); expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_ACCESS_REQUIRED" } });
  });
  it("keeps assignment eligibility for excluded or uncontrolled people without inventing options", async () => {
    const revision = await state.revision(); revision.input.employees[0].planningEnabled = false;
    expect((await listTurnoCatalogOptions(state.actor, query)).entries).toEqual([]); expect(state.catalog).not.toHaveBeenCalled();
  });
  it("withholds swap options for Afastados and restores them after return to an operational sector", async () => {
    state.actor = { userId: "admin", tenantId: "t", admin: true, moduleSessionId: "" };
    state.user.mockResolvedValue({ id: "admin", tenantId: "t", status: "ACTIVE", role: "ADMIN", securityVersion: 0 });
    const revision = await state.revision();
    const employee = revision.input.employees[0];
    employee.sector = " Afástados ";
    employee.planningEnabled = true;
    const excluded = await GET(request());
    expect(excluded.status).toBe(200);
    expect(await excluded.json()).toMatchObject({ entries: [], nextCursor: null });
    expect(state.catalog).not.toHaveBeenCalled();
    employee.sector = "A";
    const eligible = await GET(request());
    expect(eligible.status).toBe(200);
    expect(await eligible.json()).toMatchObject({ entries: [{ code: 1500 }] });
  });
  it("paginates and searches company-wide only for an authorized administrator", async () => {
    state.actor = { userId: "admin", tenantId: "t", admin: true, moduleSessionId: "" };
    state.user.mockResolvedValue({ id: "admin", tenantId: "t", status: "ACTIVE", role: "ADMIN", securityVersion: 0 });
    const rows = [1500, 1501, 1502].map(code => ({ code, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }));
    state.catalog.mockImplementation(async ({ where }) => rows.filter(row => row.code > where.code.gt));
    const page = await listTurnoCatalogOptions(state.actor, query); expect(page.entries.map(entry => entry.code)).toEqual([1500]); expect(page.nextCursor).toBe("1500");
    expect((await listTurnoCatalogOptions(state.actor, { ...query, cursor: 1500 })).entries[0].code).toBe(1501);
    expect((await listTurnoCatalogOptions(state.actor, { ...query, search: "1502" })).entries[0].code).toBe(1502);
  });
});

it("rejects invalid query context before consulting persistence", async () => {
  for (const url of [request().url.replace("limit=1", "limit=101"), request("&workspaceId=other").url,
    request("&tenantId=other").url, request("&cursor=-1").url]) {
    expect((await GET(new Request(url))).status).toBe(400);
  }
  expect(state.workspace).not.toHaveBeenCalled();
  expect(state.catalog).not.toHaveBeenCalled();
});

it("preserves authentication denial without consulting source data", async () => {
  state.guard.mockResolvedValueOnce({ ok: false, response: Response.json({ error: { code: "DENIED" } }, { status: 401 }) });
  expect((await GET(request())).status).toBe(401);
  expect(state.workspace).not.toHaveBeenCalled();
  expect(state.catalog).not.toHaveBeenCalled();
});
