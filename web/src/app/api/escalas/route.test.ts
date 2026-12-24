import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake, uniqueViolation } from "@/test/db-fake";
import type { AppSession } from "@/auth";
import { EscalaError } from "@/lib/escalas/access/access";
import { buildEscalaApprovedPolicy } from "@/lib/escalas/policy/approved-policy";
import { branchWorkforceClockId } from "@/lib/escalas/workforce/global-workforce-shift-rules";
import { manualCatalogShift, materializeManualShiftOverrides, withManualShiftOverride } from "@/lib/escalas/shift-catalog/manual-override";
import { EscalaSolverError } from "@/lib/escalas/solver/solver-client";
import { RestOnlyClockRequired } from "@/lib/escalas/rest/rest-only-clock-error";
import { WorkforceDraftConflict } from "@/lib/escalas/workforce/workforce-conflict";
import { DELETE, GET, PATCH, POST as outdatedPost } from "./route";
import { postEscalaCommand as POST } from "@/test/escalas-command-post";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";

const candidateDb = vi.hoisted(() => ({
  row: vi.fn(),
  revision: vi.fn(),
  peers: vi.fn(),
  solver: vi.fn(),
  user: vi.fn(),
  policy: vi.fn(),
  approval: vi.fn(),
  updateWorkspace: vi.fn(),
  appendRevision: vi.fn(),
  appendAudit: vi.fn(),
  grants: vi.fn(),
  workforce: vi.fn(),
  moduleSession: vi.fn(),
  findOperation: vi.fn(),
  updateOperation: vi.fn(),
  createOperation: vi.fn(),
  countOperation: vi.fn(),
  holidayWork: vi.fn(),
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
/** Liga os espiões do cenário às operações do dublê do banco. */
function routeCandidateDb() {
  const { models } = dbFake;
  models.EscalaWorkspace.first.mockImplementation(candidateDb.row);
  models.EscalaWorkspace.all.mockImplementation(candidateDb.peers);
  models.EscalaWorkspace.updateAndCount.mockImplementation(candidateDb.updateWorkspace);
  models.EscalaRevision.first.mockImplementation(candidateDb.revision);
  models.EscalaRevision.create.mockImplementation(candidateDb.appendRevision);
  models.AuditLog.create.mockImplementation(candidateDb.appendAudit);
  models.EscalaBranchAccess.all.mockImplementation(candidateDb.grants);
  models.EscalaWorkforce.first.mockImplementation(candidateDb.workforce);
  models.User.first.mockImplementation(candidateDb.user);
  models.EscalaModuleAccessPolicy.first.mockImplementation(candidateDb.policy);
  models.EscalaBranchPolicyVersion.first.mockImplementation(candidateDb.approval);
  models.EscalaModuleSession.first.mockImplementation(candidateDb.moduleSession);
  models.EscalaHolidayWorkHours.first.mockImplementation(candidateDb.holidayWork);
  models.EscalaSolveOperation.first.mockImplementation(candidateDb.findOperation);
  models.EscalaSolveOperation.updateAndCount.mockImplementation(candidateDb.updateOperation);
  models.EscalaSolveOperation.create.mockImplementation(candidateDb.createOperation);
  models.EscalaSolveOperation.aggregate.mockImplementation(async query => ({ n: (await candidateDb.countOperation(query)) ?? 0 }));
}
vi.mock("@/lib/escalas/solver/solver-client", async original => ({
  ...(await original<typeof import("@/lib/escalas/solver/solver-client")>()),
  solveEscala: candidateDb.solver,
}));
vi.mock("@/lib/escalas/solver/solver-transport", async original => {
  const crypto = await import("node:crypto");
  return {
    ...(await original<typeof import("@/lib/escalas/solver/solver-transport")>()),
    solverCapability: () => "synthetic-route-cancel-token",
    candidateReferenceSignature: (payload: string) => crypto.createHmac("sha256", "route-synthetic-receipt-key").update(payload).digest("hex"),
  };
});

const mocks = vi.hoisted(() => ({
  session: null as AppSession | null,
  createScope: null as string[] | null,
  shiftScope: [] as string[] | null,
  list: vi.fn(),
  get: vi.fn(),
  read: vi.fn(),
  create: vi.fn(),
  upgrade: vi.fn(),
  save: vi.fn(),
  generate: vi.fn(),
  recheck: vi.fn(),
  remove: vi.fn(),
  addEmployee: vi.fn(),
  removeEmployee: vi.fn(),
  changeAbsence: vi.fn(),
  rate: vi.fn(),
  module: vi.fn(),
  startOperation: vi.fn(),
  runOperation: vi.fn(),
  cancelOperation: vi.fn(),
  operationStatus: vi.fn(),
}));
vi.mock("@/lib/escalas/access/access", async original => ({
  ...(await original<typeof import("@/lib/escalas/access/access")>()),
  allowedBranches: async (actor: { admin: boolean }, capability?: string) =>
    capability === "workspace.create"
      ? mocks.createScope
      : capability === "shift.manage"
        ? actor.admin
          ? null
          : mocks.shiftScope
        : actor.admin
          ? null
          : ["02"],
}));
vi.mock("@/lib/escalas/access/module-session", () => ({ getEscalaModuleSession: mocks.module }));
vi.mock("@/lib/escalas/access/operator-session-store", () => ({
  getEscalaScopedModuleSession: async () => {
    const value = await mocks.module();
    return value ? { sessionId: value.id, principal: { tenantId: value.tenantId } } : null;
  },
}));
vi.mock("@/lib/escalas/solver/solve-operations", () => ({
  solveOwner: () => "session-owner",
  startGenerationOperation: mocks.startOperation,
  runGenerationOperation: mocks.runOperation,
  cancelGenerationOperation: mocks.cancelOperation,
  generationOperationStatus: mocks.operationStatus,
}));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => mocks.session) }));
vi.mock("next/headers", async original => ({
  ...(await original<typeof import("next/headers")>()),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: mocks.rate }));
vi.mock("@/lib/escalas/workspace/service", () => ({
  listEscalas: mocks.list,
  getEscala: mocks.get,
  getEscalaForRead: mocks.read,
  createEscala: mocks.create,
  createEscalaApproved: mocks.create,
  createEscalaMonth: mocks.create,
  upgradeEscalaCalendar: mocks.upgrade,
  addEscalaEmployee: mocks.addEmployee,
  removeEscalaEmployee: mocks.removeEmployee,
  changeEscalaAbsence: mocks.changeAbsence,
  rebaseEscalaApproval: vi.fn(),
  validateEscalaOperational: vi.fn(),
  saveEscala: mocks.save,
  generateEscala: mocks.generate,
  recheckEscalaGeneration: mocks.recheck,
  deleteEscala: mocks.remove,
  parseEscalaInput: (value: unknown) => value,
}));

const standingRest = vi.hoisted(() => ({ set: vi.fn(), all: vi.fn() }));
vi.mock("@/lib/escalas/holidays/holiday-rest-standing.server", () => ({
  setStandingHolidayRest: standingRest.set,
  setStandingHolidayRestAll: standingRest.all,
}));

const input = { branchCode: "2", branchName: "Filial 2", startDate: "2026-10-26", endDate: "2026-11-01" };
const workspace = { id: "w1", revision: 1, status: "DRAFT", input, canEdit: true, canPublish: true };
const command = (body: unknown, headers: HeadersInit = { origin: "http://localhost", "content-type": "application/json" }) =>
  new Request("http://localhost/api/escalas", { method: "POST", headers, body: JSON.stringify(body) });
afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  routeCandidateDb();
  mocks.recheck.mockReset();
  mocks.addEmployee.mockReset();
  mocks.createScope = null;
  mocks.shiftScope = [];
  for (const operation of [mocks.startOperation, mocks.runOperation, mocks.cancelOperation, mocks.operationStatus]) operation.mockReset();
  mocks.session = { user: { id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" }, expires: "2099" };
  mocks.list.mockResolvedValue([workspace]);
  mocks.get.mockResolvedValue(workspace);
  mocks.read.mockResolvedValue(workspace);
  mocks.create.mockResolvedValue(workspace);
  mocks.save.mockResolvedValue({ ...workspace, revision: 2 });
  mocks.generate.mockResolvedValue({
    result: { status: "FEASIBLE" },
    proposalInput: input,
    validation: { valid: true },
    preparation: { adjustedEmployeeIds: [], excludedEmployeeIds: [], generatedCoverageSlots: 7, includedEmployees: 81, untimedEmployees: 12 },
  });
  mocks.rate.mockResolvedValue(null);
  mocks.module.mockResolvedValue(null);
  candidateDb.workforce.mockResolvedValue(null);
});

function queueOperator(capabilities: string[]) {
  candidateDb.policy.mockResolvedValueOnce({ tenantId: "t1", mode: "SCOPED", version: 1 });
  candidateDb.moduleSession.mockResolvedValueOnce({
    id: "operator-session",
    tenantId: "t1",
    operatorId: "operator",
    createdAt: new Date("2025-01-01"),
    expiresAt: new Date("2099-01-01"),
    revokedAt: null,
    permissionVersion: 1,
    accessPolicyVersion: 1,
    operator: {
      id: "operator",
      tenantId: "t1",
      active: true,
      permissionVersion: 1,
      branchGrants: [
        {
          tenantId: "t1",
          operatorId: "operator",
          branchCode: "02",
          active: true,
          capabilities,
        },
      ],
    },
  });
}

describe("/api/escalas", () => {
  it("libera e retira a folga permanente em feriado pela ação própria, devolvendo as datas não confirmadas", async () => {
    standingRest.set.mockResolvedValue({ workspace: { ...workspace, revision: 4 }, skippedDates: ["2026-12-25"] });
    const saved = await POST(command({ action: "SET_STANDING_HOLIDAY_REST", id: "w1", expectedRevision: 1, employeeId: "one", enabled: true }));
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toMatchObject({ workspace: { revision: 4 }, skippedDates: ["2026-12-25"] });
    expect(standingRest.set).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1", admin: true }), "w1", 1, { employeeId: "one", enabled: true });
    const invalid = await POST(command({ action: "SET_STANDING_HOLIDAY_REST", id: "w1", expectedRevision: 1, employeeId: "one" }));
    expect(invalid.status).toBe(400);
  });

  it("libera ou retira a folga em feriado de toda a equipe de uma vez e informa os dias contados", async () => {
    standingRest.all.mockResolvedValue({ workspace: { ...workspace, revision: 6 }, people: 12, confirmedDays: 24, skippedDays: 2 });
    const saved = await POST(command({ action: "SET_STANDING_HOLIDAY_REST_ALL", id: "w1", expectedRevision: 4, enabled: true }));
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toMatchObject({ workspace: { revision: 6 }, people: 12, confirmedDays: 24, skippedDays: 2 });
    expect(standingRest.all).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1", admin: true }), "w1", 4, true, undefined);
    const some = await POST(command({ action: "SET_STANDING_HOLIDAY_REST_ALL", id: "w1", expectedRevision: 4, enabled: false, employeeIds: ["one", "two"] }));
    expect(some.status, await some.clone().text()).toBe(200);
    expect(standingRest.all).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1", 4, false, ["one", "two"]);
    expect((await POST(command({ action: "SET_STANDING_HOLIDAY_REST_ALL", id: "w1", expectedRevision: 4, enabled: true, employeeIds: [] }))).status).toBe(400);
    const invalid = await POST(command({ action: "SET_STANDING_HOLIDAY_REST_ALL", id: "w1", expectedRevision: 4, employeeId: "one", enabled: true }));
    expect(invalid.status).toBe(400);
  });

  it("saves and audits only the authorized closed holiday of a single person", async () => {
    const real = await vi.importActual<typeof import("@/lib/escalas/workspace/service")>("@/lib/escalas/workspace/service");
    let value = newInput("18", "Filial sintética", "2026-12", 42);
    const date = "2026-12-25";
    value.policy = { ...value.policy, calendarMode: "MANUAL", holidayDates: [date], closedDates: [date], paidHolidayDates: [date] };
    value.employees = ["one", "two"].map((id, i) => ({
      ...newEmployee(42),
      id,
      name: `Pessoa ${i + 1}`,
      registration: String(i + 1),
      activeFrom: value.startDate,
    }));
    value.assignments = value.employees.map(person => ({ employeeId: person.id, date, kind: "HOLIDAY", locked: true }));
    value = real.parseEscalaInput(value);
    const now = new Date("2026-12-11");
    const current = {
      ...workspace,
      branchCode: value.branchCode,
      branchName: value.branchName,
      startDate: value.startDate,
      endDate: value.endDate,
      tenantId: "t1",
      input: value,
      updatedAt: now,
    };
    mocks.get.mockResolvedValue(current);
    mocks.save.mockImplementation(real.saveEscala);
    candidateDb.row.mockResolvedValue(current);
    candidateDb.peers.mockResolvedValue([]);
    candidateDb.revision.mockResolvedValue({ input: value, revision: 1, status: "DRAFT", createdAt: now, approvedPolicyVersionId: null });
    candidateDb.user.mockResolvedValue({ id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" });
    candidateDb.policy.mockResolvedValue({ tenantId: "t1", mode: "ADMIN_ONLY", version: 1 });
    candidateDb.updateWorkspace.mockResolvedValue(1);
    candidateDb.holidayWork.mockResolvedValue(null);
    const edit = { action: "SET_CLOSED_HOLIDAY_REST", id: current.id, expectedRevision: 1, employeeId: "one", date, approved: true };
    try {
      vi.stubEnv("ESCALAS_HOLIDAY_REST_WRITES", "0");
      const paused = await POST(command(edit));
      expect(paused.status, await paused.clone().text()).toBe(409);
      vi.stubEnv("ESCALAS_HOLIDAY_REST_WRITES", undefined);
      candidateDb.holidayWork.mockResolvedValueOnce({ removed: false });
      const activeWork = await POST(command(edit));
      expect(activeWork.status, await activeWork.clone().text()).toBe(409);
      expect(candidateDb.appendRevision).not.toHaveBeenCalled();
      const saved = await POST(command(edit));
      expect(saved.status, await saved.clone().text()).toBe(200);
      const expected = [{ ...value.assignments[0], holidayRestApproved: true }, value.assignments[1]];
      expect(await saved.json()).toMatchObject({ revision: 2, status: "DRAFT", input: { assignments: expected } });
      expect(candidateDb.appendRevision).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: "DRAFT",
          input: expect.objectContaining({ assignments: expected }),
        }),
      });
      expect(candidateDb.appendAudit).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ closedHolidayRest: { employeeId: "one", date, approved: true } }),
        }),
      });
      const forged = await POST(command({ action: "SAVE", id: current.id, expectedRevision: 1, input: { ...value, assignments: expected } }));
      expect(forged.status).toBe(403);
      mocks.session = { user: { id: "planner", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
      candidateDb.user.mockResolvedValue({ id: "planner", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" });
      expect((await POST(command(edit))).status).toBe(403);
      expect(candidateDb.appendRevision).toHaveBeenCalledOnce();
    } finally {
      mocks.save.mockReset();
    }
  });

  it("grava em uma revisão só as confirmações de feriado de várias pessoas e registra a quantidade", async () => {
    const real = await vi.importActual<typeof import("@/lib/escalas/workspace/service")>("@/lib/escalas/workspace/service");
    let value = newInput("18", "Filial sintética", "2026-12", 42);
    const date = "2026-12-25";
    value.policy = { ...value.policy, calendarMode: "MANUAL", holidayDates: [date], closedDates: [date], paidHolidayDates: [date] };
    value.employees = ["one", "two"].map((id, i) => ({
      ...newEmployee(42),
      id,
      name: `Pessoa ${i + 1}`,
      registration: String(i + 1),
      activeFrom: value.startDate,
    }));
    value.assignments = value.employees.map(person => ({ employeeId: person.id, date, kind: "HOLIDAY", locked: true }));
    value = real.parseEscalaInput(value);
    const now = new Date("2026-12-11");
    const current = {
      ...workspace,
      branchCode: value.branchCode,
      branchName: value.branchName,
      startDate: value.startDate,
      endDate: value.endDate,
      tenantId: "t1",
      input: value,
      updatedAt: now,
    };
    mocks.get.mockResolvedValue(current);
    candidateDb.row.mockResolvedValue(current);
    candidateDb.peers.mockResolvedValue([]);
    candidateDb.revision.mockResolvedValue({ input: value, revision: 1, status: "DRAFT", createdAt: now, approvedPolicyVersionId: null });
    candidateDb.user.mockResolvedValue({ id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" });
    candidateDb.policy.mockResolvedValue({ tenantId: "t1", mode: "ADMIN_ONLY", version: 1 });
    candidateDb.updateWorkspace.mockResolvedValue(1);
    candidateDb.holidayWork.mockResolvedValue(null);
    const actor = { userId: "u1", tenantId: "t1", admin: true };
    const commands = [
      { employeeId: "one", date, approved: true },
      { employeeId: "two", date, approved: true },
    ];
    const approved = value.assignments.map(day => ({ ...day, holidayRestApproved: true as const }));
    const forgedInput = { ...value, assignments: [approved[0], value.assignments[1]] };
    await expect(real.saveEscala(actor, current.id, 1, forgedInput, false, { holidayRest: commands })).rejects.toMatchObject({ status: 422 });
    expect(candidateDb.appendRevision).not.toHaveBeenCalled();
    const saved = await real.saveEscala(actor, current.id, 1, { ...value, assignments: approved }, false, { holidayRest: commands });
    expect(saved.revision).toBe(2);
    expect(candidateDb.appendRevision).toHaveBeenCalledOnce();
    expect(candidateDb.appendAudit).toHaveBeenCalledWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ closedHolidayRest: { bulk: 2, approved: 2 } }),
      }),
    });
  });

  it("persists admission, declared sex and the new employee's closed holiday without altering saved days", async () => {
    const real = await vi.importActual<typeof import("@/lib/escalas/workspace/service")>("@/lib/escalas/workspace/service");
    const value = newInput("02", "Filial sintética", "2026-12", 42);
    const seed = {
      ...newEmployee(42),
      id: "seed",
      registration: "0012",
      name: "Pessoa modelo",
      activeFrom: "2024-06-01",
      sex: "F" as const,
      role: "Caixa",
      sector: "Frente de Caixa",
      scheduleMode: "UNTIMED" as const,
    };
    value.employees = [seed];
    value.policy = { ...value.policy, holidayDates: ["2026-12-25"], closedDates: ["2026-12-25"], paidHolidayDates: ["2026-12-25"] };
    const protectedDay = { employeeId: seed.id, date: "2026-12-10", kind: "OFF" as const, locked: true };
    value.assignments = [protectedDay];
    const now = new Date("2026-12-01");
    const candidate = buildEscalaApprovedPolicy({
      input: value,
      version: 1,
      selectedSeedAssignments: [],
      provenance: { tenantId: "t1", approvedById: "u1", approvedAt: now.toISOString(), origin: null },
      regimeModelSelections: [{ id: "model", label: "Modelo caixa", employeeId: seed.id }],
    });
    if (!candidate.ok) throw new Error("Expected a valid approval fixture");
    const approval = { ...candidate.value, id: "approval", approvedAt: now, revokedAt: null };
    const current = {
      id: "w1",
      tenantId: "t1",
      branchCode: value.branchCode,
      branchName: value.branchName,
      startDate: value.startDate,
      endDate: value.endDate,
      revision: 1,
      status: "DRAFT",
      updatedAt: now,
      workforceState: null,
    };
    candidateDb.user.mockResolvedValue({ id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" });
    candidateDb.policy.mockResolvedValue({ tenantId: "t1", mode: "ADMIN_ONLY", version: 1 });
    candidateDb.row.mockResolvedValue(current);
    candidateDb.peers.mockResolvedValue([]);
    candidateDb.revision.mockResolvedValue({ input: value, revision: 1, status: "DRAFT", createdAt: now, approvedPolicyVersionId: approval.id });
    candidateDb.approval.mockResolvedValue(approval);
    candidateDb.updateWorkspace.mockResolvedValue(1);
    mocks.addEmployee.mockImplementation(real.addEscalaEmployee);

    const add = { action: "ADD_EMPLOYEE", id: current.id, expectedRevision: 1, regimeModelId: "model", name: "Nova pessoa", registration: "0034" };
    expect((await POST(command({ ...add, sex: "M" }))).status).toBe(400);
    expect(candidateDb.appendRevision).not.toHaveBeenCalled();
    const saved = await POST(command({ ...add, sex: "M", activeFrom: "2026-12-03" }));
    const person = { registration: "0034", sex: "M", activeFrom: "2026-12-03", weeklyHours: 42, role: "Caixa" };
    expect(saved.status).toBe(200);
    const result = await saved.json();
    const holiday = { employeeId: result.input.employees[1].id, date: "2026-12-25", kind: "HOLIDAY" };
    expect(result).toMatchObject({
      revision: 2,
      approvedPolicyVersionId: approval.id,
      input: {
        employees: [expect.objectContaining(seed), expect.objectContaining(person)],
        assignments: [protectedDay, holiday],
      },
    });
    expect(candidateDb.appendRevision).toHaveBeenCalledWith({
      data: expect.objectContaining({
        approvedPolicyVersionId: approval.id,
        input: expect.objectContaining({ employees: [expect.objectContaining(seed), expect.objectContaining(person)], assignments: [protectedDay, holiday] }),
      }),
    });
    expect(candidateDb.appendAudit.mock.calls.at(-1)?.[0].data.metadata).not.toHaveProperty("sex");
    expect(candidateDb.appendAudit.mock.calls.at(-1)?.[0].data.metadata).not.toHaveProperty("activeFrom");
  });

  it.each([
    { source: "imported", confirmed: false, protectedClock: false, manualClock: false },
    { source: "confirmed", confirmed: true, protectedClock: false, manualClock: false },
    { source: "confirmed plus protected days in Matriz", confirmed: true, protectedClock: true, manualClock: false },
    { source: "FPRE136 plus a saved manual choice in Matriz", confirmed: false, protectedClock: false, manualClock: true },
  ])("synchronizes the global team with an $source clock without rewriting a publication", async ({ confirmed, protectedClock, manualClock }) => {
    vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", "synthetic-workforce-sync-secret-for-route-tests");
    if (!mocks.session) throw new Error("Expected an administrator session");
    mocks.session = { ...mocks.session, escalaSessionId: "workforce-sync-test-session" };
    const real = await vi.importActual<typeof import("@/lib/escalas/workspace/service")>("@/lib/escalas/workspace/service");
    mocks.read.mockImplementation(real.getEscalaForRead);
    const branchCode = protectedClock || manualClock ? "01" : "02";
    let value = newInput(branchCode, "Filial sintética", "2026-12", 42);
    const worker = {
      ...newEmployee(42),
      id: "worker",
      registration: "0012",
      name: "Pessoa sintética",
      activeFrom: "2026-12-01",
      role: "Caixa",
      sector: "Frente de Caixa",
      scheduleMode: "UNTIMED" as const,
    };
    const savedClock = { id: "horario-salvo", name: "Horário salvo", segments: [{ start: 480, end: 720, kind: "WORK" as const }] };
    const markings = ["08:15", "12:15", "00:00", "00:00"] as const;
    const baseClock = manualCatalogShift({
      shiftId: confirmed ? branchWorkforceClockId(value.branchCode, markings) : "horario-novo",
      markings,
      catalogCode: 1501,
      effectiveFrom: value.startDate,
      effectiveUntil: value.endDate,
    });
    const timed = {
      ...worker,
      id: "timed",
      registration: "0013",
      shiftIds: [savedClock.id],
      fixedImportedShiftId: savedClock.id,
      scheduleMode: "TIMED" as const,
    };
    const manual = {
      shiftId: "horario-manual",
      markings: ["08:30", "12:30", "00:00", "00:00"] as const,
      catalogCode: null,
      effectiveFrom: "2026-12-07",
      effectiveUntil: "2026-12-09",
    };
    const work = { employeeId: timed.id, date: "2026-12-07", kind: "WORK" as const, shiftId: manualClock ? manual.shiftId : savedClock.id, locked: !confirmed };
    const preservedWork = { ...work, date: "2026-12-10", locked: true };
    const lockedRest = { employeeId: timed.id, date: "2026-12-09", kind: "OFF" as const, locked: true };
    value.employees = [worker, manualClock ? withManualShiftOverride(timed, manual) : timed];
    value.shifts = [savedClock];
    value.assignments = [...(protectedClock ? [preservedWork] : []), work, lockedRest];
    if (manualClock) value = materializeManualShiftOverrides(value);
    const first = { input: structuredClone(value), revision: 1, status: "DRAFT", createdAt: new Date("2026-12-01") };
    const revisions = new Map([[1, first]]);
    let latest = {
      id: "w1",
      tenantId: "t1",
      branchCode,
      branchName: value.branchName,
      startDate: value.startDate,
      endDate: value.endDate,
      status: "DRAFT",
      revision: 1,
      updatedAt: first.createdAt,
      workforceState: null as unknown,
    };
    candidateDb.user.mockImplementation(async ({ where }) => ({ id: where.id, tenantId: where.tenantId, status: "ACTIVE", role: "ADMIN" }));
    candidateDb.policy.mockResolvedValue({ tenantId: "t1", mode: "ADMIN_ONLY", version: 1 });
    candidateDb.row.mockImplementation(async ({ where }) =>
      where.id === latest.id &&
      where.tenantId === latest.tenantId &&
      (where.revision === undefined || where.revision === latest.revision) &&
      (where.status === undefined || where.status === latest.status)
        ? latest
        : null,
    );
    candidateDb.revision.mockImplementation(async ({ where }) => revisions.get(where.revision));
    candidateDb.peers.mockResolvedValue([]);
    const workforce = {
      revision: 5,
      snapshot: {
        version: 1,
        catalogs: [{ branchCode, shifts: [baseClock] }],
        absences: [{ registration: "0012", startDate: "2026-12-08", endDate: "2026-12-08", source: "FPHI105" }],
        people: [
          { branchCode, dismissedFrom: null, employee: { ...worker, id: "global", role: "Operador de caixa" } },
          {
            branchCode,
            dismissedFrom: null,
            employee: {
              ...timed,
              id: "global-timed",
              shiftIds: [baseClock.id],
              ...(confirmed ? { originalShiftIds: [baseClock.id] } : {}),
              fixedImportedShiftId: baseClock.id,
              ...(manualClock
                ? { sourceSchedule: { report: "FPRE136", code: "0018", description: "Horário importado", weekday: "08:15-12:15", saturday: "" } }
                : {}),
            },
          },
        ],
      },
    };
    candidateDb.workforce.mockResolvedValue(workforce);
    candidateDb.updateWorkspace.mockImplementation(async ({ where, data }) => {
      if (where.revision !== latest.revision || where.status !== latest.status) return 0;
      latest = { ...latest, ...data };
      return 1;
    });
    candidateDb.appendRevision.mockImplementation(async ({ data }) => {
      revisions.set(data.revision, { ...data, createdAt: first.createdAt });
    });
    const preview = (expectedRevision: number) => POST(command({ action: "PREVIEW_WORKFORCE_SYNC", id: "w1", expectedRevision }));
    const sync = (expectedRevision: number, previewProof: string) => POST(command({ action: "SYNC_WORKFORCE", id: "w1", expectedRevision, previewProof }));
    if (protectedClock) {
      const conflicts = [
        ...workforce.snapshot.absences,
        { registration: timed.registration, startDate: preservedWork.date, endDate: preservedWork.date, source: "FPHI105" },
      ];
      candidateDb.workforce.mockResolvedValue({ ...workforce, snapshot: { ...workforce.snapshot, absences: conflicts } });
      // The conflict names one person: that person stays as saved and is listed; the rest of the team is synchronized.
      const isolated = await preview(1);
      expect(isolated.status).toBe(200);
      expect((await isolated.json()).preview).toMatchObject({
        addedAbsences: 1,
        skippedPeople: [
          {
            registration: timed.registration,
            date: preservedWork.date,
            action: expect.stringContaining("Compare o afastamento"),
          },
        ],
      });
      expect(candidateDb.appendRevision).not.toHaveBeenCalled();
      candidateDb.workforce.mockResolvedValue(workforce);
    }
    const previewResponse = await preview(1);
    expect(previewResponse.status).toBe(200);
    const { preview: plan } = await previewResponse.json();
    expect(plan).toMatchObject({ proof: expect.any(String), addedAbsences: 1, removedAbsences: 0, addedEmployees: 0, removedEmployees: 0 });
    // A dismissal date before the period takes the person out on its own and the preview says so.
    candidateDb.workforce.mockResolvedValue({
      ...workforce,
      snapshot: {
        ...workforce.snapshot,
        people: workforce.snapshot.people.map(item => (item.employee.registration === timed.registration ? { ...item, dismissedFrom: value.startDate } : item)),
      },
    });
    expect((await (await preview(1)).json()).preview).toMatchObject({
      removedEmployees: 1,
      employmentChanges: [{ employeeId: "timed", registration: timed.registration, left: true }],
    });
    candidateDb.workforce.mockResolvedValue(workforce);
    expect(candidateDb.updateWorkspace).not.toHaveBeenCalled();
    expect(candidateDb.appendRevision).not.toHaveBeenCalled();

    candidateDb.workforce.mockResolvedValue({ ...workforce, revision: 6 });
    const stale = await sync(1, plan.proof);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "ESCALA_WORKFORCE_PREVIEW_STALE" } });
    expect(candidateDb.appendRevision).not.toHaveBeenCalled();
    candidateDb.workforce.mockResolvedValue(workforce);
    const response = await sync(1, plan.proof);
    expect(response.status).toBe(200);
    const expectedClockId = confirmed ? baseClock.id : savedClock.id;
    expect(await response.json()).toMatchObject({
      revision: 2,
      status: "DRAFT",
      workforce: { needsSync: false },
      input: {
        needsRegeneration: true,
        employees: [
          { id: "worker", registration: "0012", role: "Operador de caixa" },
          {
            id: "timed",
            registration: "0013",
            shiftIds: [expectedClockId, ...(protectedClock ? [savedClock.id] : [])],
            fixedImportedShiftId: expectedClockId,
            ...(confirmed ? { originalShiftIds: [expectedClockId] } : {}),
            ...(manualClock ? { manualShiftOverrides: [manual], manualShiftBaseIds: [savedClock.id] } : {}),
          },
        ],
        shifts: confirmed ? [savedClock, baseClock] : value.shifts,
        assignments: [
          ...(protectedClock ? [preservedWork] : []),
          expect.objectContaining({ ...work, shiftId: manualClock ? manual.shiftId : expectedClockId }),
          lockedRest,
          { employeeId: "worker", date: "2026-12-08", kind: "ABSENCE" },
        ],
      },
    });
    expect(candidateDb.updateWorkspace).toHaveBeenCalledWith({
      where: { id: "w1", tenantId: "t1", branchCode, revision: 1, status: "DRAFT" },
      data: { revision: 2, workforceState: { baseRevision: 5, managedAbsenceKeys: [["worker", "2026-12-08"]], managedEmploymentEnds: [] } },
    });
    expect(candidateDb.appendRevision).toHaveBeenCalledTimes(1);
    expect(first.input).toEqual(value);
    const repeatedPreview = await preview(2);
    expect(repeatedPreview.status).toBe(200);
    const repeated = await sync(2, (await repeatedPreview.json()).preview.proof);
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toMatchObject({ revision: 2 });
    expect(candidateDb.updateWorkspace).toHaveBeenCalledTimes(1);

    const updated = revisions.get(2);
    if (!updated) throw new Error("Expected synchronized draft");
    const published = { ...updated, status: "PUBLISHED", revision: 3 };
    latest = { ...latest, status: "PUBLISHED", revision: 3 };
    revisions.set(3, published);
    const denied = await preview(3);
    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({ error: { code: "ESCALA_REOPEN_REQUIRED" } });
    expect(candidateDb.appendRevision).toHaveBeenCalledTimes(1);
    expect(revisions.get(3)).toBe(published);
  });
  it("updates only the absences of an open draft and leaves people, clocks and the grid as saved", async () => {
    vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", "synthetic-workforce-sync-secret-for-route-tests");
    if (!mocks.session) throw new Error("Expected an administrator session");
    mocks.session = { ...mocks.session, escalaSessionId: "absences-sync-test-session" };
    const real = await vi.importActual<typeof import("@/lib/escalas/workspace/service")>("@/lib/escalas/workspace/service");
    mocks.read.mockImplementation(real.getEscalaForRead);
    const value = newInput("02", "Filial sintética", "2026-12", 42);
    const worker = {
      ...newEmployee(42),
      id: "worker",
      registration: "0012",
      name: "Pessoa sintética",
      activeFrom: "2026-12-01",
      role: "Caixa",
      sector: "Frente de Caixa",
      scheduleMode: "UNTIMED" as const,
    };
    value.employees = [worker];
    value.assignments = [];
    const first = { input: structuredClone(value), revision: 1, status: "DRAFT", createdAt: new Date("2026-12-01") };
    const revisions = new Map([[1, first]]);
    let latest = {
      id: "w1",
      tenantId: "t1",
      branchCode: "02",
      branchName: value.branchName,
      startDate: value.startDate,
      endDate: value.endDate,
      status: "DRAFT",
      revision: 1,
      updatedAt: first.createdAt,
      workforceState: null as unknown,
    };
    candidateDb.user.mockImplementation(async ({ where }) => ({ id: where.id, tenantId: where.tenantId, status: "ACTIVE", role: "ADMIN" }));
    candidateDb.policy.mockResolvedValue({ tenantId: "t1", mode: "ADMIN_ONLY", version: 1 });
    candidateDb.row.mockImplementation(async ({ where }) =>
      where.id === latest.id &&
      where.tenantId === latest.tenantId &&
      (where.revision === undefined || where.revision === latest.revision) &&
      (where.status === undefined || where.status === latest.status)
        ? latest
        : null,
    );
    candidateDb.revision.mockImplementation(async ({ where }) => revisions.get(where.revision));
    candidateDb.peers.mockResolvedValue([]);
    candidateDb.workforce.mockResolvedValue({
      revision: 5,
      snapshot: {
        version: 1,
        catalogs: [{ branchCode: "02", shifts: [] }],
        absences: [{ registration: "0012", startDate: "2026-12-08", endDate: "2026-12-08", source: "FPHI105" }],
        people: [
          { branchCode: "02", dismissedFrom: null, employee: { ...worker, id: "global", role: "Gerente", name: "Nome novo" } },
          { branchCode: "02", dismissedFrom: null, employee: { ...worker, id: "global-new", registration: "0099", name: "Pessoa nova" } },
        ],
      },
    });
    candidateDb.updateWorkspace.mockImplementation(async ({ where, data }) => {
      if (where.revision !== latest.revision || where.status !== latest.status) return 0;
      latest = { ...latest, ...data };
      return 1;
    });
    candidateDb.appendRevision.mockImplementation(async ({ data }) => {
      revisions.set(data.revision, { ...data, createdAt: first.createdAt });
    });
    const previewResponse = await POST(command({ action: "PREVIEW_WORKFORCE_SYNC", id: "w1", expectedRevision: 1, scope: "ABSENCES" }));
    expect(previewResponse.status).toBe(200);
    const { preview: plan } = await previewResponse.json();
    expect(plan).toMatchObject({ addedAbsences: 1, removedAbsences: 0, addedEmployees: 0, removedEmployees: 0, updatedEmployees: 0 });
    // A proof from the full update cannot be replayed as an absences-only update.
    const full = await POST(command({ action: "PREVIEW_WORKFORCE_SYNC", id: "w1", expectedRevision: 1 }));
    const wrongScope = await POST(
      command({ action: "SYNC_WORKFORCE", id: "w1", expectedRevision: 1, previewProof: (await full.json()).preview.proof, scope: "ABSENCES" }),
    );
    expect(wrongScope.status).toBe(409);
    expect(candidateDb.appendRevision).not.toHaveBeenCalled();
    const response = await POST(command({ action: "SYNC_WORKFORCE", id: "w1", expectedRevision: 1, previewProof: plan.proof, scope: "ABSENCES" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      revision: 2,
      status: "DRAFT",
      workforce: { needsSync: false },
      input: {
        employees: [{ id: "worker", registration: "0012", role: "Caixa", name: "Pessoa sintética" }],
        assignments: [{ employeeId: "worker", date: "2026-12-08", kind: "ABSENCE" }],
      },
    });
    expect(candidateDb.updateWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { revision: 2, workforceState: { baseRevision: 5, managedAbsenceKeys: [["worker", "2026-12-08"]], managedEmploymentEnds: [] } },
      }),
    );
    expect(candidateDb.appendAudit.mock.calls.at(-1)?.[0].data).toMatchObject({ action: "SYNC_WORKFORCE", metadata: { scope: "ABSENCES" } });
  });

  it("confirms that workforce conflict details are restricted on the HTTP response", async () => {
    mocks.session = { user: { id: "planner", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
    candidateDb.user.mockResolvedValue({ id: "planner", tenantId: "t1", status: "ACTIVE", role: "OPERATOR", securityVersion: 1 });
    candidateDb.policy.mockResolvedValue({ tenantId: "t1", mode: "SCOPED", version: 1 });
    candidateDb.grants.mockResolvedValue([{ tenantId: "t1", userId: "planner", branchCode: "02", role: "OPERATOR" }]);
    mocks.read.mockRejectedValueOnce(
      new WorkforceDraftConflict("Detalhe interno do conflito.", {
        reason: "PROTECTED_ABSENCE",
        registration: "0007",
        date: "2027-01-19",
      }),
    );
    const response = await POST(command({ action: "PREVIEW_WORKFORCE_SYNC", id: "w1", expectedRevision: 1 }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: {
        code: "ESCALA_WORKFORCE_DRAFT_CONFLICT",
        message: "A atualização encontrou uma diferença que afeta a escala preenchida. A revisão salva foi preservada.",
      },
    });
  });

  it("reopens the exact publication as a separately audited draft and rejects payload overrides", async () => {
    const publishedInput = newInput("02", "Filial sintética", "2026-12", 42);
    const snapshot = Object.freeze({ status: "PUBLISHED", input: publishedInput, approvedPolicyVersionId: null });
    mocks.get.mockResolvedValue({ ...workspace, input: publishedInput, status: "PUBLISHED", revision: 3, approvedPolicyVersionId: null });
    candidateDb.user.mockResolvedValue({ id: "u1", tenantId: "t1", status: "ACTIVE", role: "ADMIN", securityVersion: 1 });
    candidateDb.revision.mockResolvedValue(snapshot);
    candidateDb.updateWorkspace.mockResolvedValue(1);
    const data = { action: "REOPEN_PUBLICATION", id: "w1", expectedRevision: 3 };
    const denied = await POST(command({ ...data, input: { branchCode: "07" } }));
    expect(denied.status).toBe(400);
    expect(candidateDb.updateWorkspace).not.toHaveBeenCalled();
    const response = await POST(command(data));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "DRAFT", revision: 4, input: publishedInput });
    expect(candidateDb.revision).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: "t1", workspaceId: "w1", revision: 3 },
      }),
    );
    expect(candidateDb.updateWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "w1", tenantId: "t1", branchCode: "02", revision: 3, status: "PUBLISHED" },
      }),
    );
    expect(candidateDb.appendRevision).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ status: "DRAFT", revision: 4, input: publishedInput }),
    });
    expect(candidateDb.appendAudit).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        action: "REOPEN_PUBLICATION",
        metadata: expect.objectContaining({ previousRevision: 3, revision: 4 }),
      }),
    });
    expect(snapshot.status).toBe("PUBLISHED");
  });

  it("denies reopening to a same-branch operator without publication permission", async () => {
    mocks.session = { user: { id: "planner", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
    candidateDb.user.mockResolvedValue({ id: "planner", tenantId: "t1", status: "ACTIVE", role: "OPERATOR", securityVersion: 1 });
    candidateDb.policy.mockResolvedValue({ tenantId: "t1", mode: "SCOPED" });
    candidateDb.grants.mockResolvedValue([{ tenantId: "t1", userId: "planner", branchCode: "02", role: "OPERATOR" }]);
    mocks.get.mockResolvedValue({ ...workspace, input: { ...input, branchCode: "02" }, status: "PUBLISHED", revision: 3 });
    const response = await POST(command({ action: "REOPEN_PUBLICATION", id: "w1", expectedRevision: 3 }));
    expect(response.status).toBe(403);
    expect(candidateDb.updateWorkspace).not.toHaveBeenCalled();
    expect(candidateDb.appendRevision).not.toHaveBeenCalled();
  });
  it.each([false, true])("derives creation availability from the current capability scope=%s", async allowed => {
    mocks.session = { user: { id: "planner", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
    mocks.createScope = allowed ? ["02"] : [];
    const response = await GET(new Request("http://localhost/api/escalas"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ workspaces: [workspace], canCreate: allowed });
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
  it("preserves explicit Sunday upgrade and refuses a stale source without SAVE", async () => {
    const upgraded = {
      ...workspace,
      id: "sunday-draft",
      input: { ...input, planningWeekStartsOn: "SUNDAY", planningCalendarSource: { workspaceId: "w1", revision: 1 } },
    };
    mocks.upgrade.mockResolvedValue(upgraded);
    const response = await POST(command({ action: "UPGRADE_CALENDAR", id: "w1", expectedRevision: 1 }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(upgraded);
    expect(mocks.upgrade).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1", userId: "u1" }), "w1", 1);
    expect(mocks.save).not.toHaveBeenCalled();
    mocks.upgrade.mockRejectedValue(new EscalaError(409, "ESCALA_STALE_REVISION", "A versão mudou."));
    expect((await POST(command({ action: "UPGRADE_CALENDAR", id: "w1", expectedRevision: 1 }))).status).toBe(409);
  });
  it.each([
    { channel: "direct", source: "none" },
    { channel: "job", source: "none" },
    { channel: "job", source: "local" },
    { channel: "job", source: "synced-local" },
    { channel: "job", source: "global" },
  ] as const)("round-trips proof through $channel GENERATE, rejects tampering and checks clock source $source", async ({ channel, source }) => {
    vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", "synthetic-route-proposal-material-0000000");
    const value = newInput("02", "Synthetic", "2026-11", 42);
    value.startDate = "2026-11-02";
    value.endDate = "2026-11-08";
    delete value.visibleMonth;
    value.planningWeekStartsOn = "MONDAY";
    value.simulation = true;
    value.restRulesVersion = 2;
    value.policy.calendarMode = "MANUAL";
    value.shifts = [
      {
        id: "day",
        name: "Day",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1044, kind: "WORK" },
        ],
      },
    ];
    value.employees = [
      { ...newEmployee(42, "day"), id: "a", registration: "a", name: "Synthetic", sector: "Store", role: "Operator", activeFrom: "2020-01-01" },
    ];
    if (source !== "none") {
      value.policy.compensationAuthorized = true;
      value.employees[0].scheduleMode = "TIMED";
      value.employees[0].sourceSchedule = {
        report: "FPRE136",
        code: "0042",
        description: "FPRE136 42h",
        weekday: "08:00-12:00 / 13:00-17:24",
        saturday: "00:00-00:00 / 00:00-00:00",
      };
    }
    value.assignments = Array.from({ length: 7 }, (_, day) => ({
      employeeId: "a",
      date: `2026-11-0${day + 2}`,
      ...([3, 6].includes(day) ? { kind: "OFF" as const } : { kind: "WORK" as const, shiftId: "day" }),
    }));
    value.demands = [];
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" }, expires: "2099", escalaSessionId: "route-login" };
    candidateDb.user.mockImplementation(async ({ where }) => ({ id: where.id, tenantId: where.tenantId, status: "ACTIVE", role: "ADMIN", securityVersion: 1 }));
    candidateDb.policy.mockResolvedValue({ tenantId: "t1", mode: "ADMIN_ONLY", version: 1 });
    const synced = source === "synced-local" || source === "global";
    if (synced)
      candidateDb.workforce.mockResolvedValue({
        revision: 5,
        snapshot: {
          version: 1,
          catalogs: [{ branchCode: "02", shifts: value.shifts }],
          absences: [],
          people: [
            {
              branchCode: "02",
              dismissedFrom: null,
              employee: { ...value.employees[0], sourceSchedule: source === "global" ? value.employees[0].sourceSchedule : undefined },
            },
          ],
        },
      });
    candidateDb.row.mockResolvedValue({
      id: "w1",
      tenantId: "t1",
      branchCode: "02",
      branchName: "Synthetic",
      startDate: value.startDate,
      endDate: value.endDate,
      revision: 1,
      status: "DRAFT",
      updatedAt: new Date("2026-11-01"),
      workforceState: synced ? { baseRevision: 5, managedAbsenceKeys: [], managedEmploymentEnds: [] } : null,
    });
    candidateDb.revision.mockResolvedValue({ input: value, revision: 1, status: "DRAFT", createdAt: new Date("2026-11-01") });
    candidateDb.peers.mockResolvedValue([]);
    candidateDb.solver.mockImplementation(async context => ({
      status: "FEASIBLE",
      assignments: context.assignments,
      wallTimeSeconds: 1,
      message: "Synthetic processor",
    }));
    type Operation = { id: string; tenantId: string; ownerKey: string; state: string; expiresAt: Date; workspaceId: string; expectedRevision: number };
    const operations: Operation[] = [];
    const matches = (entry: Operation, where: Record<string, unknown>) =>
      Object.entries(where).every(([key, expected]) => {
        if (key === "expiresAt") return entry.expiresAt > (expected as { gt: Date }).gt;
        if (key === "state" && typeof expected === "object") return (expected as { in: string[] }).in.includes(entry.state);
        return entry[key as keyof Operation] === expected;
      });
    candidateDb.createOperation.mockImplementation(async ({ data }) => {
      const entry = { ...data, id: `4ea6210f-fb9a-449f-b6f4-${String(operations.length + 1).padStart(12, "0")}`, state: "CREATED" };
      operations.push(entry);
      return { ...entry };
    });
    candidateDb.findOperation.mockImplementation(async ({ where }) => {
      const entry = operations.find(item => matches(item, where));
      return entry ? { ...entry } : null;
    });
    candidateDb.updateOperation.mockImplementation(async ({ where, data }) => {
      const entries = operations.filter(item => matches(item, where));
      entries.forEach(item => {
        Object.assign(item, data);
      });
      return entries.length;
    });
    candidateDb.countOperation.mockImplementation(async ({ where }) => operations.filter(item => matches(item, where)).length);
    const real = await vi.importActual<typeof import("@/lib/escalas/workspace/service")>("@/lib/escalas/workspace/service");
    const jobs = await vi.importActual<typeof import("@/lib/escalas/solver/solve-operations")>("@/lib/escalas/solver/solve-operations");
    mocks.generate.mockImplementation(real.generateEscala);
    mocks.get.mockImplementation(real.getEscala);
    mocks.recheck.mockImplementation(real.recheckEscalaGeneration);
    mocks.startOperation.mockImplementation(jobs.startGenerationOperation);
    mocks.runOperation.mockImplementation(jobs.runGenerationOperation);
    const generate = async (comparisonReference?: unknown) => {
      let operationId: string | undefined;
      if (channel === "job") {
        const start = await POST(command({ action: "START_GENERATION", id: "w1", expectedRevision: 1 }));
        expect(start.status).toBe(201);
        operationId = (await start.json()).operationId;
      }
      return POST(
        command({
          action: "GENERATE",
          id: "w1",
          expectedRevision: 1,
          ...(operationId ? { operationId } : {}),
          ...(comparisonReference === undefined ? {} : { comparisonReference }),
        }),
      );
    };
    try {
      const first = await generate();
      expect(first.status, await first.clone().text()).toBe(200);
      const initial = await first.json();
      expect(initial.validation.valid).toBe(true);
      expect(initial.candidateReceipt.signature).toMatch(/^[a-f0-9]{64}$/);
      expect(initial.proposalProof).toEqual(expect.any(String));
      if (source === "global") expect(initial.proposalInput.employees[0].fixedImportedShiftId).toBe("day");
      const solverOptions = candidateDb.solver.mock.calls[0][1];
      expect(solverOptions.officialFpre136EmployeeIds ?? []).toEqual(source === "global" ? ["a"] : []);
      const second = await generate({ input: initial.proposalInput, receipt: initial.candidateReceipt });
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ comparison: { admission: "ADMITTED" }, validation: { valid: true }, proposalProof: expect.any(String) });
      const altered = structuredClone(initial.proposalInput);
      altered.shifts[0].segments[0].start++;
      candidateDb.solver.mockClear();
      const rejected = await generate({ input: altered, receipt: initial.candidateReceipt });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "ESCALA_COMPARISON_REFERENCE_INVALID" } });
      expect(candidateDb.solver).not.toHaveBeenCalled();
      expect(mocks.save).not.toHaveBeenCalled();
      expect(mocks.recheck).toHaveBeenCalledTimes(channel === "job" ? 2 : 0);
      if (channel === "job")
        expect(mocks.recheck).toHaveBeenNthCalledWith(2, expect.objectContaining({ tenantId: "t1", userId: "u1", accountSessionId: "route-login" }), "w1", 1);
      if (channel === "job") expect(JSON.stringify(operations)).not.toMatch(/candidateReceipt|comparisonReference|proposalProof|cancelToken/);
      if (source === "global") {
        value.generationMode = "HOURS_ONLY";
        const operationCount = operations.length;
        const blocked = await POST(command({ action: "START_GENERATION", id: "w1", expectedRevision: 1 }));
        expect(blocked.status).toBe(422);
        expect(await blocked.json()).toMatchObject({ error: { code: "ESCALA_IMPORTED_CLOCKS_ACTIVE" } });
        expect(operations).toHaveLength(operationCount);
        expect(candidateDb.solver).not.toHaveBeenCalled();
      }
      if (source === "local" || source === "synced-local") {
        value.generationMode = "HOURS_ONLY";
        const allowed = await generate();
        expect(allowed.status, await allowed.clone().text()).toBe(200);
        expect(await allowed.json()).toMatchObject({ validation: { valid: true }, proposalInput: { generationMode: "HOURS_ONLY" } });
        expect(candidateDb.solver).toHaveBeenCalledOnce();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["2026-12-24", "2026-12-26", "2026-12-31"])("moves a manual December rest to %s and appends a revision", async date => {
    const { saveEscala } = await vi.importActual<typeof import("@/lib/escalas/workspace/service")>("@/lib/escalas/workspace/service");
    const value = newInput("02", "Filial sintética", "2026-12", 42);
    value.employees = [
      {
        ...newEmployee(42),
        id: "employee",
        registration: "001",
        name: "Pessoa sintética",
        role: "Caixa",
        sector: "Frente de Caixa",
        activeFrom: "2026-12-01",
        scheduleMode: "UNTIMED",
      },
    ];
    value.assignments = [{ employeeId: "employee", date: "2026-12-23", kind: "OFF", locked: false }];
    const current = {
      id: "w1",
      tenantId: "t1",
      branchCode: "02",
      branchName: value.branchName,
      startDate: value.startDate,
      endDate: value.endDate,
      revision: 1,
      status: "DRAFT",
      updatedAt: new Date("2026-12-01"),
    };
    candidateDb.user.mockResolvedValue({ id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" });
    candidateDb.policy.mockResolvedValue({ tenantId: "t1", mode: "ADMIN_ONLY", version: 1 });
    candidateDb.row.mockResolvedValue(current);
    candidateDb.revision.mockResolvedValue({ input: value, revision: 1, status: "DRAFT", createdAt: current.updatedAt });
    candidateDb.updateWorkspace.mockResolvedValue(1);
    candidateDb.peers.mockResolvedValue([]);
    mocks.save.mockImplementation(saveEscala);

    const assignments = [{ ...value.assignments[0], date }];
    const saved = await POST(command({ action: "SAVE", id: "w1", expectedRevision: 1, input: { ...value, assignments } }));
    expect(saved.status, JSON.stringify(await saved.clone().json())).toBe(200);
    expect(await saved.json()).toMatchObject({ revision: 2, input: { assignments } });
    expect(candidateDb.appendRevision).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        revision: 2,
        input: expect.objectContaining({ assignments }),
        autosave: true,
      }),
    });
  });

  it("returns a saved REST_ONLY scenario and generates that persisted mode without hiding it in exports", async () => {
    const restInput = { ...input, generationMode: "REST_ONLY" };
    mocks.save.mockResolvedValue({ ...workspace, revision: 2, input: restInput });
    const saved = await POST(command({ action: "SAVE", id: "w1", expectedRevision: 1, input: restInput }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ revision: 2, input: restInput });
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1", 1, restInput);
    mocks.generate.mockResolvedValue({ result: { status: "FEASIBLE" }, proposalInput: restInput });
    const generated = await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 2 }));
    expect(generated.status).toBe(200);
    expect(await generated.json()).toMatchObject({ result: { status: "FEASIBLE" }, proposalInput: restInput });
    expect(mocks.generate).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "t1" }),
      "w1",
      2,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it("starts, solves, queries and cancels a session-owned operation through functional responses", async () => {
    const operationId = "4ea6210f-fb9a-449f-b6f4-413b3c79ec05";
    mocks.startOperation.mockResolvedValue({ operationId, state: "CREATED" });
    mocks.runOperation.mockResolvedValue({ result: { status: "FEASIBLE" }, proposalInput: input });
    mocks.cancelOperation.mockResolvedValue({ operationId, state: "CANCELLED" });
    mocks.operationStatus.mockResolvedValue({ operationId, state: "CANCELLED" });
    const start = await POST(command({ action: "START_GENERATION", id: "w1", expectedRevision: 1 }));
    expect(start.status).toBe(201);
    expect(await start.json()).toEqual({ operationId, state: "CREATED" });
    const generated = await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1, operationId }));
    expect(generated.status).toBe(200);
    expect(await generated.json()).toMatchObject({ result: { status: "FEASIBLE" } });
    expect(mocks.runOperation).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "t1" }),
      "session-owner",
      operationId,
      "w1",
      1,
      expect.any(AbortSignal),
    );
    const cancel = await POST(command({ action: "CANCEL_GENERATION", operationId }));
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({ operationId, state: "CANCELLED" });
    expect(mocks.rate).toHaveBeenLastCalledWith(
      expect.any(Request),
      expect.objectContaining({ keyPrefix: expect.stringMatching(/^escalas-control:[0-9a-f]{24}$/), limit: 90 }),
    );
    const status = await POST(command({ action: "GENERATION_STATUS", operationId }));
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ state: "CANCELLED" });
    expect(mocks.save).not.toHaveBeenCalled();
    mocks.cancelOperation.mockRejectedValue(new EscalaError(404, "ESCALA_OPERATION_NOT_FOUND", "Cálculo não disponível."));
    expect((await POST(command({ action: "CANCEL_GENERATION", operationId }))).status).toBe(404);
  });

  it("deletes the selected private revision and reports safe failures", async () => {
    const request = (body: unknown, origin = "http://localhost") =>
      new Request("http://localhost/api/escalas", { method: "DELETE", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    mocks.remove.mockResolvedValue({ deletedId: "w1" });
    const response = await DELETE(request({ workspaceId: "w1", expectedRevision: 1 }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ deletedId: "w1" });
    expect(mocks.remove).toHaveBeenCalledWith({ userId: "u1", tenantId: "t1", admin: true }, "w1", 1);
    expect((await DELETE(request({ workspaceId: "w1", expectedRevision: 0 }))).status).toBe(400);
    expect((await DELETE(request({ workspaceId: "w1", expectedRevision: 1 }, "https://foreign.test"))).status).toBe(403);
    mocks.remove.mockRejectedValue(new EscalaError(409, "ESCALA_DELETE_DEPENDENCY", "Outra proposta depende deste período."));
    expect((await DELETE(request({ workspaceId: "w1", expectedRevision: 1 }))).status).toBe(409);
    mocks.session = null;
    expect((await DELETE(request({ workspaceId: "w1", expectedRevision: 1 }))).status).toBe(401);
  });
  it("lists private tenant-scoped workspaces and gets an authorized workspace", async () => {
    const response = await GET(new Request("http://localhost/api/escalas"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ workspaces: [workspace], canCreate: true });
    expect(mocks.list).toHaveBeenCalledWith({ userId: "u1", tenantId: "t1", admin: true });
    expect((await GET(new Request("http://localhost/api/escalas?id=w1"))).status).toBe(200);
    expect(mocks.read).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1");
    expect(mocks.get).not.toHaveBeenCalled();
  });
  it.each(["br, gzip, deflate", "identity"])("returns a large private Icaraíma workspace as plain JSON at the framework boundary for %s", async accept => {
    const month = newInput("02", "Icaraíma", "2026-12", 42);
    const employees = Array.from({ length: 90 }, (_, index) => ({ ...newEmployee(42), id: `employee-${index}`, registration: String(index) }));
    const assignments = employees.flatMap(employee =>
      Array.from({ length: 31 }, (_, index) => ({
        employeeId: employee.id,
        date: `2026-12-${String(index + 1).padStart(2, "0")}`,
        kind: "WORK",
        shiftId: month.shifts[0].id,
        locked: false,
      })),
    );
    const snapshot = { ...workspace, revision: 42, input: { ...month, employees, assignments } };
    mocks.read.mockResolvedValueOnce(snapshot);
    const response = await GET(new Request("http://localhost/api/escalas?id=w1", { headers: { "Accept-Encoding": accept } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Vary")).toBe("Cookie");
    expect(response.headers.get("Content-Length")).toBeNull();
    expect(response.headers.get("Content-Encoding")).toBeNull();
    const json = await response.text();
    expect(Buffer.byteLength(json)).toBeGreaterThan(32 * 1024);
    expect(JSON.parse(json)).toEqual(snapshot);
    expect(mocks.read).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1");
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("uses consultation only for the nominal GET and keeps mutation loading strict", async () => {
    mocks.session = null;
    mocks.module.mockResolvedValue({ id: "module-1", tenantId: "company", expiresAt: new Date("2030-01-01") });
    const branchActor = { userId: null, tenantId: "company", admin: false, moduleSessionId: "module-1" };
    const draft = { ...workspace, canEdit: false, canPublish: false, approvedPolicyVersionId: null };
    mocks.read.mockResolvedValueOnce(draft).mockRejectedValueOnce(new EscalaError(403, "ESCALA_BRANCH_FORBIDDEN", "Filial não autorizada."));
    const response = await GET(new Request("http://localhost/api/escalas?id=w1&tenantId=foreign"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject(draft);
    expect(mocks.read).toHaveBeenNthCalledWith(1, branchActor, "w1");
    const denied = await GET(new Request("http://localhost/api/escalas?id=other-branch"));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "ESCALA_BRANCH_FORBIDDEN" } });
    expect(mocks.read).toHaveBeenNthCalledWith(2, branchActor, "other-branch");
    expect(mocks.get).not.toHaveBeenCalled();
    mocks.get.mockRejectedValueOnce(new EscalaError(409, "ESCALA_CONFIG_APPROVAL_REQUIRED", "Aprovação necessária."));
    expect((await POST(command({ action: "PUBLISH", id: "w1", expectedRevision: 1 }))).status).toBe(409);
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith(branchActor, "w1");
    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("creates, saves and publishes through versioned services", async () => {
    expect((await POST(command({ action: "CREATE", input }))).status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), input);
    expect((await POST(command({ action: "SAVE", id: "w1", expectedRevision: 1, input }))).status).toBe(200);
    expect(mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1", 1, input);
    expect((await POST(command({ action: "PUBLISH", id: "w1", expectedRevision: 1 }))).status).toBe(200);
    expect(mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1", 1, input, true);
  });
  it("returns the whole-branch generation preview and preparation summary without an implicit save", async () => {
    const generated = await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }));
    expect(generated.status).toBe(200);
    expect(await generated.json()).toMatchObject({
      result: { status: "FEASIBLE" },
      preparation: { includedEmployees: 81, untimedEmployees: 12, generatedCoverageSlots: 7 },
    });
    expect(mocks.generate).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "t1" }),
      "w1",
      1,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.rate).toHaveBeenCalledWith(expect.any(Request), {
      keyPrefix: expect.stringMatching(/^escalas-solver:[0-9a-f]{24}$/),
      limit: 6,
      windowMs: 120_000,
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it.each([true, false])("returns clock diagnostics only to administrators (admin=%s)", async admin => {
    if (!admin) {
      mocks.session = null;
      mocks.module.mockResolvedValueOnce({ id: "operator-session", tenantId: "t1" });
      queueOperator(["workspace.read", "schedule.generate"]);
    }
    const detail = { employeeId: "employee-1", registration: "00978", availableMinutes: [480], requiredMinutes: [504], fixedWeekend: true };
    mocks.generate.mockRejectedValueOnce(new RestOnlyClockRequired(detail));
    const response = await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }));
    expect(response.status).toBe(422);
    const result = await response.json();
    expect(result).toMatchObject({ error: { code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" } });
    if (admin) expect(result.error.details).toEqual({ restOnlyClock: detail });
    else {
      expect(result.error.details).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(detail.registration);
    }
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("returns the clock diagnostics to an operator who may change clocks, so the missing clock can be typed", async () => {
    mocks.session = null;
    mocks.module.mockResolvedValueOnce({ id: "operator-session", tenantId: "t1" });
    mocks.shiftScope = ["02"];
    queueOperator(["workspace.read", "schedule.generate", "shift.manage"]);
    const detail = {
      employeeId: "employee-1",
      registration: "00978",
      name: "Pessoa de teste",
      availableMinutes: [480],
      requiredMinutes: [504],
      fixedWeekend: false,
      others: [{ employeeId: "employee-2", registration: "00979", name: "Outra pessoa", availableMinutes: [], requiredMinutes: [504] }],
    };
    mocks.generate.mockRejectedValueOnce(new RestOnlyClockRequired(detail));
    const response = await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }));
    expect(response.status).toBe(422);
    expect((await response.json()).error.details).toEqual({ restOnlyClock: detail });
  });
  it("denies unauthenticated sessions, missing tenants and foreign origins", async () => {
    mocks.session = null;
    expect((await GET(new Request("http://localhost/api/escalas"))).status).toBe(401);
    mocks.session = { user: { id: "u1", role: "ADMIN", status: "ACTIVE" }, expires: "2099" };
    expect((await GET(new Request("http://localhost/api/escalas"))).status).toBe(403);
    expect((await POST(command({ action: "CREATE", input }, { origin: "https://foreign.test", "content-type": "application/json" }))).status).toBe(403);
    expect((await POST(command({ action: "CREATE", input }, { "content-type": "application/json" }))).status).toBe(403);
  });
  it("rejects malformed commands, unknown options and invalid IDs", async () => {
    expect((await POST(command({ action: "SUGGEST", id: "w1", expectedRevision: 1, employeeId: "e1", weekStart: "2026-10-26" }))).status).toBe(400);
    expect((await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1, employeeId: "e1" }))).status).toBe(400);
    expect((await POST(command({ action: "SAVE", id: "w1", expectedRevision: 0, input }))).status).toBe(400);
    expect((await POST(command({ action: "CREATE", tenantId: "foreign", input }))).status).toBe(400);
    expect((await GET(new Request("http://localhost/api/escalas?id="))).status).toBe(400);
    expect(
      (
        await POST(
          new Request("http://localhost/api/escalas", {
            method: "POST",
            headers: { origin: "http://localhost", "content-type": "application/json" },
            body: "{",
          }),
        )
      ).status,
    ).toBe(400);
  });
  it("preserves concurrency and solver availability errors with actionable status", async () => {
    mocks.save.mockRejectedValue(new EscalaError(409, "ESCALA_STALE_REVISION", "A versão mudou."));
    expect((await POST(command({ action: "SAVE", id: "w1", expectedRevision: 1, input }))).status).toBe(409);
    mocks.generate.mockRejectedValue(new EscalaSolverError("SOLVER_BUSY"));
    expect((await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }))).status).toBe(429);
    mocks.generate.mockRejectedValue(new EscalaSolverError("SOLVER_UNAVAILABLE"));
    expect((await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }))).status).toBe(503);
    mocks.generate.mockRejectedValue(new EscalaSolverError("SOLVER_INVALID_INPUT"));
    const invalid = await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "SOLVER_INVALID_INPUT" } });
    mocks.generate.mockRejectedValue(new EscalaSolverError("SOLVER_INTERNAL_ERROR"));
    expect((await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }))).status).toBe(500);
    mocks.generate.mockRejectedValue(new EscalaSolverError("SOLVER_INPUT_TOO_LARGE"));
    const oversized = await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }));
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ error: { code: "SOLVER_INPUT_TOO_LARGE" } });
    mocks.create.mockRejectedValue(uniqueViolation("EscalaWorkspace_tenantId_branchCode_startDate_endDate_key"));
    expect((await POST(command({ action: "CREATE", input }))).status).toBe(409);
  });
  it("honors limits and method contracts", async () => {
    mocks.rate.mockResolvedValue(Response.json({ error: "limit" }, { status: 429, headers: { "Retry-After": "73" } }));
    expect((await POST(command({ action: "CREATE", input }))).status).toBe(429);
    const generation = await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }));
    expect(generation.status).toBe(429);
    expect(generation.headers.get("Retry-After")).toBe("73");
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(PATCH().headers.get("allow")).toBe("GET, DELETE");
  });

  it("diz à aba aberta antes da atualização para recarregar, sem executar nada", async () => {
    const response = await outdatedPost();
    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "ESCALA_PAGE_OUTDATED", message: "O sistema foi atualizado. Recarregue a página para continuar." },
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });
});

it("uses a verified module company for successful query/create/save/generate, ignoring client scope attempts", async () => {
  mocks.session = null;
  mocks.module.mockResolvedValue({ id: "module-1", tenantId: "default-company", expiresAt: new Date("2030-01-01") });
  const actor = { userId: null, tenantId: "default-company", admin: false, moduleSessionId: "module-1" };
  const listing = await GET(new Request("http://localhost/api/escalas?tenantId=foreign"));
  expect(listing.status).toBe(200);
  expect(await listing.json()).toMatchObject({ canCreate: true });
  expect(mocks.list).toHaveBeenLastCalledWith(actor);
  expect((await POST(command({ action: "CREATE_APPROVED", approvedPolicyVersionId: "approval" }))).status).toBe(201);
  expect(mocks.create).toHaveBeenLastCalledWith(actor, "approval");
  expect((await POST(command({ action: "SAVE", id: "w1", expectedRevision: 1, input }))).status).toBe(200);
  expect(mocks.save).toHaveBeenLastCalledWith(actor, "w1", 1, input);
  expect((await POST(command({ action: "GENERATE", id: "w1", expectedRevision: 1 }))).status).toBe(200);
  expect(mocks.generate).toHaveBeenLastCalledWith(actor, "w1", 1, expect.objectContaining({ signal: expect.any(AbortSignal) }));
});

it("removes a collaborator through the scoped revision action and returns the saved workspace", async () => {
  mocks.session = null;
  mocks.module.mockResolvedValue({ id: "module-1", tenantId: "default-company", expiresAt: new Date("2030-01-01") });
  const saved = { ...workspace, revision: 2 };
  mocks.removeEmployee.mockResolvedValueOnce(saved);
  const data = { action: "REMOVE_EMPLOYEE", id: "w1", expectedRevision: 1, employeeId: "p1" };

  const result = await POST(command(data));
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual(saved);
  expect(mocks.removeEmployee).toHaveBeenCalledWith({ userId: null, tenantId: "default-company", admin: false, moduleSessionId: "module-1" }, "w1", 1, "p1");
  expect((await POST(command({ ...data, branchCode: "07" }))).status).toBe(400);
  expect(mocks.removeEmployee).toHaveBeenCalledTimes(1);
});

it("creates and reopens a month from a verified nominal session without accepting caller-supplied policy data", async () => {
  mocks.session = null;
  mocks.module.mockResolvedValue({ id: "module-1", tenantId: "default-company", expiresAt: new Date("2030-01-01") });
  const data = { action: "CREATE_MONTH", branchCode: "07", month: "2027-01" };
  const created = await POST(command(data));
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual(workspace);
  expect(mocks.create).toHaveBeenCalledWith({ userId: null, tenantId: "default-company", admin: false, moduleSessionId: "module-1" }, "07", "2027-01", {
    periodMode: undefined,
    branchName: undefined,
    approvedPolicyVersionId: undefined,
  });
  mocks.create.mockResolvedValueOnce({ ...workspace, openedExisting: true });
  expect((await POST(command(data))).status).toBe(200);
  expect((await POST(command({ ...data, policy: { id: "forged" } }))).status).toBe(400);
  expect(mocks.create).toHaveBeenCalledTimes(2);
});

it("creates a month with the chosen clock origin and rejects an unknown one", async () => {
  const data = { action: "CREATE_MONTH", branchCode: "07", month: "2027-01", clockOrigin: "PREVIOUS" };
  expect((await POST(command(data))).status).toBe(201);
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "07", "2027-01", {
    periodMode: undefined,
    branchName: undefined,
    approvedPolicyVersionId: undefined,
    clockOrigin: "PREVIOUS",
  });
  expect((await POST(command({ ...data, clockOrigin: "OTHER" }))).status).toBe(400);
  expect(mocks.create).toHaveBeenCalledTimes(1);
});

it("creates a payroll period using the requested closing month and scoped approval reference", async () => {
  const input = { branchCode: "07", branchName: "Filial sintética", startDate: "2027-01-21", endDate: "2027-02-20", periodMode: "PAYROLL_21_20" };
  mocks.create.mockResolvedValueOnce({ ...workspace, input });
  const data = { action: "CREATE_MONTH", branchCode: "07", month: "2027-02", periodMode: "PAYROLL_21_20", approvedPolicyVersionId: "payroll-approved" };
  const response = await POST(command(data));
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ input });
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "07", "2027-02", {
    periodMode: "PAYROLL_21_20",
    approvedPolicyVersionId: "payroll-approved",
    branchName: undefined,
  });
  expect((await POST(command({ ...data, startDate: "2027-01-19" }))).status).toBe(400);
});

describe("automatic completion of a new month with observed inheritance", () => {
  const data = { action: "CREATE_MONTH", branchCode: "07", month: "2027-01" };
  const inheritance = { sourceMonth: "2026-12", sourceStatus: "PUBLISHED" as const, clocks: 2, fixedRest: 1, restPreferences: 1 };
  const draft = { ...workspace, input: newInput("07", "Filial sintética", "2027-01", 42), status: "DRAFT", monthlyInheritance: inheritance };
  const proof = "server-signed-monthly-proposal";
  const validation = { valid: true, issues: [], summaries: [], minimumCoverageMargin: null, readyToPublish: false };

  function mockAdministrator(sourceStatus: "PUBLISHED" | "DRAFT" = "PUBLISHED") {
    candidateDb.user.mockResolvedValueOnce({ id: "u1", tenantId: "t1", status: "ACTIVE", role: "ADMIN" });
    candidateDb.policy.mockResolvedValueOnce({ tenantId: "t1", mode: "SCOPED", version: 1 });
    mocks.create.mockResolvedValueOnce({ ...draft, monthlyInheritance: { ...inheritance, sourceStatus } });
  }

  it("returns the existing draft with the actual retry delay when just the solve is throttled", async () => {
    mockAdministrator();
    mocks.rate.mockImplementation(async (_: Request, policy: { keyPrefix: string }) =>
      policy.keyPrefix.startsWith("escalas-solver") ? new Response(null, { status: 429, headers: { "Retry-After": "47" } }) : null,
    );
    try {
      const response = await POST(command(data));
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        id: "w1",
        revision: 1,
        monthlyInheritance: {
          status: "REVIEW",
          reviewReason: "RATE_LIMIT",
          retryAfterSeconds: 47,
        },
      });
      expect(mocks.create).toHaveBeenCalledOnce();
      expect(mocks.startOperation).not.toHaveBeenCalled();
      expect(mocks.save).not.toHaveBeenCalled();
    } finally {
      mocks.rate.mockReset();
    }
  });

  it("saves a verified inherited schedule in a second draft revision using the signed proposal", async () => {
    mockAdministrator();
    const proposalInput = { ...draft.input, needsRegeneration: false };
    mocks.startOperation.mockResolvedValueOnce({ operationId: "generation-1" });
    mocks.runOperation.mockResolvedValueOnce({ result: { status: "FEASIBLE" }, proposalInput, validation, proposalProof: proof });
    mocks.save.mockResolvedValueOnce({ ...draft, input: proposalInput, revision: 2, validation });
    const request = command(data);
    const response = await POST(request);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ revision: 2, status: "DRAFT", monthlyInheritance: { ...inheritance, status: "READY" } });
    expect(mocks.startOperation).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1" }), "session-owner", "w1", 1);
    expect(mocks.runOperation).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1" }), "session-owner", "generation-1", "w1", 1, request.signal);
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: "u1" }), "w1", 1, proposalInput, false, { proposalProof: proof });
    expect(mocks.rate).toHaveBeenLastCalledWith(request, { keyPrefix: "escalas-solver", limit: 6, windowMs: 120_000 });
  });

  it("returns the saved first revision for an unresolved solve and leaves it available for review", async () => {
    mockAdministrator();
    mocks.startOperation.mockResolvedValueOnce({ operationId: "generation-1" });
    mocks.runOperation.mockResolvedValueOnce({ result: { status: "UNKNOWN" } });
    const response = await POST(command(data));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      revision: 1,
      status: "DRAFT",
      monthlyInheritance: { ...inheritance, status: "REVIEW", reviewReason: "INCOMPLETE" },
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("returns named week conflicts with the draft when automatic generation proves it infeasible", async () => {
    mockAdministrator();
    const conflict = {
      code: "WEEKLY_CONTINUITY",
      target: "roster",
      employeeId: "p1",
      date: "2027-01-02",
      message: "Pessoa teste (matrícula 100) · Semana de 27/12/2026 a 02/01/2027.",
    };
    mocks.startOperation.mockResolvedValueOnce({ operationId: "generation-1" });
    mocks.runOperation.mockResolvedValueOnce({ result: { status: "INFEASIBLE", conflicts: [conflict, { code: "SOLVER_REST" }] } });
    const response = await POST(command(data));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ revision: 1, status: "DRAFT", monthlyInheritance: { status: "REVIEW", continuityConflicts: [conflict] } });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("returns inherited settings from an unpublished predecessor without generating or applying a grade", async () => {
    mockAdministrator("DRAFT");
    const response = await POST(command(data));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      revision: 1,
      status: "DRAFT",
      monthlyInheritance: { ...inheritance, sourceStatus: "DRAFT", status: "REVIEW", reviewReason: "UNPUBLISHED" },
    });
    expect(mocks.startOperation).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("keeps the inherited references without starting a solve when a nominal operator cannot apply", async () => {
    mocks.session = null;
    mocks.module.mockResolvedValueOnce({ id: "nominal", tenantId: "tenant-nominal" });
    mocks.create.mockResolvedValueOnce(draft);
    candidateDb.policy.mockResolvedValueOnce({ tenantId: "tenant-nominal", mode: "SCOPED", version: 1 });
    candidateDb.moduleSession.mockResolvedValueOnce({
      id: "nominal",
      tenantId: "tenant-nominal",
      operatorId: "planner",
      createdAt: new Date("2025-01-01"),
      expiresAt: new Date("2099-01-01"),
      revokedAt: null,
      permissionVersion: 2,
      accessPolicyVersion: 1,
      operator: {
        id: "planner",
        tenantId: "tenant-nominal",
        active: true,
        permissionVersion: 2,
        branchGrants: [
          {
            tenantId: "tenant-nominal",
            operatorId: "planner",
            branchCode: "07",
            active: true,
            capabilities: ["workspace.read", "workspace.create", "workspace.save", "schedule.generate"],
          },
        ],
      },
    });
    const response = await POST(command(data));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ revision: 1, monthlyInheritance: { ...inheritance, status: "REVIEW", reviewReason: "ACCESS" } });
    expect(mocks.startOperation).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });
});

it.each(["ADD_ABSENCE", "REMOVE_ABSENCE", "UPDATE_ABSENCE"] as const)("persists %s as a revisioned scoped absence action", async action => {
  mocks.session = null;
  mocks.module.mockResolvedValue({ id: "module-1", tenantId: "default-company", expiresAt: new Date("2030-01-01") });
  const dates = {
    employeeId: "p1",
    startDate: "2026-12-01",
    endDate: "2026-12-04",
    ...(action === "UPDATE_ABSENCE" ? { previousStartDate: "2026-12-02", previousEndDate: "2026-12-05" } : {}),
  };
  const saved = { ...workspace, revision: 2, input: { ...input, assignments: [], needsRegeneration: true } };
  mocks.changeAbsence.mockResolvedValueOnce(saved);
  const body = { action, id: "w1", expectedRevision: 1, ...dates };
  const response = await POST(command(body));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(saved);
  expect(mocks.changeAbsence).toHaveBeenCalledExactlyOnceWith(
    { userId: null, tenantId: "default-company", admin: false, moduleSessionId: "module-1" },
    "w1",
    1,
    { action, ...dates },
  );
  for (const invalid of [
    { ...body, endDate: "2026-12-32" },
    { ...body, tenantId: "other" },
    { ...body, absenceSource: "MANUAL" },
  ]) {
    expect((await POST(command(invalid))).status).toBe(400);
  }
  expect(mocks.changeAbsence).toHaveBeenCalledTimes(1);
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
