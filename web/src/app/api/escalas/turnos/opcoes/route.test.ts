import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import { listTurnoCatalogOptions } from "@/lib/escalas/shift-catalog/catalog-options";
import { buildEscalaApprovedPolicy } from "@/lib/escalas/policy/approved-policy";
import { escalaInputSchema } from "@/lib/escalas/schema";
import type { EscalaInput } from "@/lib/escalas/types";
import { GET, POST } from "./route";
afterEach(() => vi.unstubAllEnvs());

const state = vi.hoisted(() => ({
  guard: vi.fn(),
  workspace: vi.fn(),
  revision: vi.fn(),
  catalog: vi.fn(),
  validator: vi.fn(),
  workforce: vi.fn(),
  approval: vi.fn(),
  session: vi.fn(),
  user: vi.fn(),
  policy: vi.fn(),
  actor: { userId: null as string | null, tenantId: "t", admin: false, moduleSessionId: "session" },
  limit: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: state.guard }));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: state.limit }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
function fixture(): EscalaInput {
  return {
    schemaVersion: 1,
    branchCode: "01",
    branchName: "Filial sintética",
    startDate: "2026-11-30",
    endDate: "2027-01-03",
    visibleMonth: "2026-12",
    defaultWeeklyHours: 40,
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "Fonte sintética",
      validFrom: "2026-01-01",
      validUntil: "2027-12-31",
      reviewed: true,
      reviewedBy: "Responsável",
      weeklyLimit: 44,
      dailyLimitMinutes: 600,
      compensationAuthorized: true,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      limitContinuousWorkBlocks: false,
      closedDates: [],
      holidayDates: [],
      authorizedHolidayDates: [],
      holidayRestAllowed: true,
      nightWorkReviewed: false,
    },
    employees: [
      {
        id: "e1",
        registration: "0007",
        name: "Pessoa sintética",
        sector: "A",
        role: "Atendente",
        weeklyHours: 40,
        shiftIds: ["s1"],
        activeFrom: "",
        scheduleMode: "TIMED",
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        maxConsecutiveSundays: 1,
        preferredOffDays: [],
        historyKnown: false,
        history: [],
      },
    ],
    shifts: [
      {
        id: "s1",
        name: "Dia",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1020, kind: "WORK" },
        ],
      },
    ],
    assignments: [],
    demands: [],
  };
}
const query = {
  workspaceId: "w1",
  expectedRevision: 1,
  employeeId: "e1",
  effectiveFrom: "2026-12-01",
  effectiveUntil: "2026-12-31",
  search: "",
  cursor: 0,
  limit: 1,
};
const request = (extra = "") =>
  new Request(
    `http://localhost/api/escalas/turnos/opcoes?workspaceId=w1&expectedRevision=1&employeeId=e1&effectiveFrom=2026-12-01&effectiveUntil=2026-12-31&limit=1${extra}`,
  );
async function reducedRevision(start: number, first: string, last: string) {
  vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED", "0");
  vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "0");
  const revision = await state.revision();
  const input = revision.input as EscalaInput;
  input.shifts[0].segments = [{ start, end: start + 360, kind: "WORK" }];
  input.employees[0].sourceSchedule = {
    report: "FPRE136",
    code: "src",
    description: "Jornada parcial",
    weekday: `${first}-${last} / 00:00-00:00`,
    saturday: "00:00-00:00",
  };
  state.revision.mockResolvedValue({ ...revision, approvedPolicyVersionId: null });
  return input;
}
beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  const { models } = dbFake;
  models.EscalaWorkspace.first.mockImplementation(state.workspace);
  models.EscalaRevision.first.mockImplementation(state.revision);
  models.EscalaWorkforce.first.mockImplementation(state.workforce);
  models.EscalaModuleAccessPolicy.first.mockImplementation(state.policy);
  models.EscalaModuleSession.first.mockImplementation(state.session);
  models.User.first.mockImplementation(state.user);
  models.EscalaBranchPolicyVersion.first.mockImplementation(state.approval);
  models.EscalaPayrollShiftReference.all.mockImplementation(state.validator);
  dbFake.query.mockImplementation(async ({ sql, values }) => state.catalog(sql, ...values));
  state.actor = { userId: null, tenantId: "t", admin: false, moduleSessionId: "session" };
  state.limit.mockResolvedValue(null);
  state.guard.mockImplementation(async () => ({ ok: true, actor: state.actor }));
  const input = escalaInputSchema.parse(fixture());
  state.workspace.mockResolvedValue({
    id: "w1",
    tenantId: "t",
    branchCode: "01",
    branchName: "Filial",
    startDate: input.startDate,
    endDate: input.endDate,
    revision: 1,
    status: "DRAFT",
    updatedAt: new Date("2026-12-01"),
  });
  state.revision.mockResolvedValue({ input, revision: 1, status: "DRAFT", approvedPolicyVersionId: "approval", createdAt: new Date("2026-12-01") });
  const built = buildEscalaApprovedPolicy({
    input,
    version: 1,
    provenance: { tenantId: "t", approvedById: "admin", approvedAt: "2026-11-13T12:00:00.000Z", origin: null },
    selectedSeedAssignments: [],
    regimeModelSelections: [{ id: "model", label: "Modelo", employeeId: "e1" }],
  });
  if (!built.ok) throw new Error("Invalid options fixture");
  state.approval.mockResolvedValue({ ...built.value, id: "approval", approvedAt: new Date(built.value.approvedAt), revokedAt: null });
  state.policy.mockResolvedValue({ tenantId: "t", mode: "SCOPED", version: 1 });
  state.session.mockResolvedValue({
    id: "session",
    tenantId: "t",
    operatorId: "o",
    permissionVersion: 1,
    accessPolicyVersion: 1,
    createdAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 60000),
    revokedAt: null,
    operator: {
      id: "o",
      tenantId: "t",
      active: true,
      permissionVersion: 1,
      branchGrants: [{ tenantId: "t", operatorId: "o", branchCode: "01", active: true, capabilities: ["workspace.read", "shift.manage"] }],
    },
  });
  state.catalog.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }]);
  state.workforce.mockResolvedValue(null);
  state.validator.mockResolvedValue([]);
});
describe("contextual catalog options with real access and services", () => {
  it("lists a code absent from the approved plan and never exposes an uncoded shift", async () => {
    state.catalog.mockResolvedValue([{ code: 1501, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1080 }]);
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      context: { workspaceId: "w1", revision: 1, employeeId: "e1", effectiveFrom: query.effectiveFrom, effectiveUntil: query.effectiveUntil },
      entries: [{ code: 1501, name: "09:00 13:00 14:00 18:00", markings: ["09:00", "13:00", "14:00", "18:00"] }],
      nextCursor: null,
      pageSize: 1,
    });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const [sql, ...args] = state.catalog.mock.calls[0];
    expect(sql).toContain('"GlobalShiftCatalogEntry"');
    expect(sql).not.toContain('"tenantId"');
    expect(args).toEqual([0, true, "", "%%", "%%", 2]);
    expect(POST().status).toBe(405);
  });

  it("returns the same code through distinct authorized company contexts and not through a foreign branch", async () => {
    const first = await (await GET(request())).json();
    const row = await state.workspace(),
      rev = await state.revision(),
      session = await state.session();
    const other = "other-tenant",
      branchCode = "03";
    state.actor = { ...state.actor, tenantId: other };
    state.workspace.mockResolvedValue({ ...row, tenantId: other, branchCode });
    state.revision.mockResolvedValue({ ...rev, input: { ...rev.input, branchCode }, approvedPolicyVersionId: null });
    state.policy.mockResolvedValue({ tenantId: other, mode: "SCOPED", version: 1 });
    const grant = { ...session.operator.branchGrants[0], tenantId: other, branchCode };
    state.session.mockResolvedValue({ ...session, tenantId: other, operator: { ...session.operator, tenantId: other, branchGrants: [grant] } });
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect((await response.json()).entries).toEqual(first.entries);
    state.workspace.mockResolvedValue({ ...row, tenantId: other, branchCode: "04" });
    state.catalog.mockClear();
    expect((await GET(request())).status).toBe(403);
    expect(state.catalog).not.toHaveBeenCalled();
  });

  it.each([false, true])("reports Validator availability and returns only matching unambiguous clocks for reduced journeys (enabled=%s)", async enabled => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", enabled ? "0" : "1");
    const revision = await state.revision();
    const input = revision.input as EscalaInput;
    input.employees[0].sourceSchedule = {
      report: "FPRE136",
      code: "src",
      description: "Reduzido",
      weekday: "08:00-11:00 / 12:00-15:00",
      saturday: "08:00-12:00",
    };
    state.revision.mockResolvedValue({ ...revision, approvedPolicyVersionId: null });
    state.validator.mockResolvedValue([
      { code: 1201, markings: "08:00 11:00 12:00 15:00" },
      { code: 1200, markings: "09:00 12:00 13:00 16:00" },
      { code: 1199, markings: "08:00 12:00 13:00 17:00" },
    ]);
    const result = await GET(request());
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body.validatorSearchAvailable).toBe(enabled);
    if (!enabled) {
      expect(body).not.toHaveProperty("validatorEntries");
      expect(body.entries).toMatchObject([{ code: 1500 }]);
      expect(state.validator).not.toHaveBeenCalled();
      return;
    }
    expect(body.validatorEntries).toMatchObject([
      { code: 1201, fromValidator: true },
      { code: 1200, fromValidator: true },
    ]);
    expect(body.pageSize).toBe(1);
    expect((await (await GET(request("&search=09%3A00"))).json()).validatorEntries).toMatchObject([{ code: 1200 }]);
    state.catalog.mockResolvedValueOnce([]);
    const miss = await GET(request("&search=sem-correspondencia"));
    expect(miss.status).toBe(200);
    const noMatch = await miss.json();
    expect(noMatch).toMatchObject({ validatorSearchAvailable: true, entries: [] });
    expect(noMatch).not.toHaveProperty("validatorEntries");
    expect(await (await GET(request("&cursor=1500"))).json()).not.toHaveProperty("validatorEntries");
  });

  it.each([
    { code: 993, codeText: "0993", start: 420, first: "07:00", last: "13:00", hasWork: true, linkOnly: false },
    { code: 3, codeText: "0003", start: 780, first: "13:00", last: "19:00", hasWork: false, linkOnly: true },
  ])("recognizes $codeText as the current reference, outside the swap list", async ({ code, codeText, start, first, last, hasWork, linkOnly }) => {
    const input = await reducedRevision(start, first, last);
    if (hasWork) input.assignments = [{ employeeId: "e1", date: "2026-12-15", kind: "WORK", shiftId: "s1" }];
    const markings = [first, last, "00:00", "00:00"];
    const rows = [
      { code, markings: markings.join(" "), linkOnly },
      { code: 1180, markings: "08:00 11:00 12:00 15:00", linkOnly: false },
    ];
    state.validator.mockImplementation(async ({ where }) =>
      rows.filter(row => (where.markings ? where.markings.in.includes(row.markings) : row.linkOnly === where.linkOnly)),
    );
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ currentPayrollReference: { code: codeText, markings }, validatorEntries: [{ code: 1180 }] });
    const matching = await GET(request(`&search=${codeText}`));
    const result = await matching.json();
    expect(result).toMatchObject({ currentPayrollReference: { code: codeText, markings } });
    expect(result).not.toHaveProperty("validatorEntries");
  });

  it.each(["different-work", "different-manual-choice", "ambiguous-base", "cutover-paused"] as const)(
    "does not imply a current code when the evidence is %s",
    async condition => {
      const input = await reducedRevision(420, "07:00", "13:00");
      input.shifts.push({ id: "s2", name: "Outro", segments: [{ start: 780, end: 1140, kind: "WORK" }] });
      if (condition === "ambiguous-base") input.employees[0].shiftIds.push("s2");
      else input.assignments.push({ employeeId: "e1", date: "2026-12-15", kind: "WORK", shiftId: "s1" });
      if (condition === "different-work") input.assignments.push({ employeeId: "e1", date: "2026-12-16", kind: "WORK", shiftId: "s2" });
      if (condition === "different-manual-choice")
        input.employees[0].manualShiftOverrides = [
          { catalogCode: null, shiftId: "s2", markings: ["13:00", "19:00", "00:00", "00:00"], effectiveFrom: "2026-12-16", effectiveUntil: "2026-12-17" },
        ];
      if (condition === "cutover-paused") vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED", "1");
      state.validator.mockResolvedValue([{ code: 993, markings: "07:00 13:00 00:00 00:00", linkOnly: false }]);
      const response = await GET(request());
      expect(response.status).toBe(200);
      expect(await response.json()).not.toHaveProperty("currentPayrollReference");
      if (condition === "cutover-paused") expect(state.validator).not.toHaveBeenCalled();
    },
  );

  it("paginates by stable codes, keeps an incompatible match visible, and consults only active entries", async () => {
    const rows = [
      { code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 },
      { code: 1501, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1040 },
    ];
    state.catalog.mockImplementation(async (_sql, cursor, activeOnly, search) => {
      expect(activeOnly).toBe(true);
      return rows.filter(row => row.code > cursor && (!search || String(row.code).includes(search)));
    });
    const page = await (await GET(request())).json();
    expect(page.entries.map((entry: { code: number }) => entry.code)).toEqual([1500]);
    expect(page.nextCursor).toBe("1500");
    const second = await (await GET(request("&cursor=1500"))).json();
    expect(second.entries).toMatchObject([
      { code: 1501, unavailableReason: "O horário soma 07:20 de trabalho. A duração prevista para esta jornada é 08:00." },
    ]);
    expect(second.nextCursor).toBeNull();
    expect((await (await GET(request("&search=1501"))).json()).entries).toEqual(second.entries);
  });

  it.each(["UNTIMED", "MISSING", "NO_SHIFT", "LEGACY_ZERO_CLOCK"] as const)("does not invent a reference for %s", async kind => {
    const revision = await state.revision();
    const employee = (revision.input as EscalaInput).employees[0];
    if (kind === "NO_SHIFT") {
      delete employee.scheduleMode;
      employee.shiftIds = [];
    } else if (kind === "LEGACY_ZERO_CLOCK") {
      delete employee.scheduleMode;
      employee.sourceSchedule = {
        report: "FPRE136",
        code: "zero",
        description: "Sem horário",
        weekday: "00:00-00:00 / 00:00-00:00",
        saturday: "00:00-00:00 / 00:00-00:00",
      };
    } else employee.scheduleMode = kind;
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ entries: [], nextCursor: null });
    expect(state.catalog).not.toHaveBeenCalled();
  });

  it("rejects stale revision, missing person, outside dates and revoked approval", async () => {
    expect((await GET(new Request(request().url.replace("expectedRevision=1", "expectedRevision=2")))).status).toBe(409);
    expect((await GET(new Request(request().url.replace("employeeId=e1", "employeeId=foreign")))).status).toBe(404);
    expect((await GET(new Request(request().url.replace("2026-12-31", "2027-01-04")))).status).toBe(400);
    const approval = await state.approval();
    state.approval.mockResolvedValue({ ...approval, revokedAt: new Date() });
    expect((await GET(request())).status).toBe(409);
    expect(state.catalog).not.toHaveBeenCalled();
  });
  it("withholds the page after session revocation during the query", async () => {
    state.catalog.mockImplementationOnce(async () => {
      const session = await state.session();
      state.session.mockResolvedValue({ ...session, revokedAt: new Date() });
      return [{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }];
    });
    const response = await GET(request());
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_ACCESS_REQUIRED" } });
  });
  it("keeps assignment eligibility for excluded or uncontrolled people without inventing options", async () => {
    const revision = await state.revision();
    revision.input.employees[0].planningEnabled = false;
    expect((await listTurnoCatalogOptions(state.actor, query)).entries).toEqual([]);
    expect(state.catalog).not.toHaveBeenCalled();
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
});

it("rejects invalid query context before consulting persistence", async () => {
  for (const url of [
    request().url.replace("limit=1", "limit=101"),
    request("&workspaceId=other").url,
    request("&tenantId=other").url,
    request("&cursor=-1").url,
  ]) {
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
