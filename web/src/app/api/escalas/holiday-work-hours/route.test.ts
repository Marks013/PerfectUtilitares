import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { EscalaError } from "@/lib/escalas/errors";
import { readHolidayWorkReportHours } from "@/lib/escalas/holidays/holiday-work-hours.server";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { GET, POST } from "./route";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  guard: vi.fn(),
  load: vi.fn(),
  lock: vi.fn(),
  lockRow: vi.fn(),
  rate: vi.fn(),
  transaction: vi.fn(),
  upsert: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  audit: vi.fn(),
  workforce: vi.fn(),
  calendar: vi.fn(),
  denials: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: mocks.auth }));
vi.mock("@/lib/escalas/access/access", async original => ({
  ...(await original<typeof import("@/lib/escalas/access/access")>()),
  lockEscalaAccess: mocks.lock,
  requireEscalaCapability: mocks.guard,
}));
vi.mock("@/lib/escalas/service", () => ({ getEscala: mocks.load }));
vi.mock("@/lib/escalas/approved-policy-service", () => ({ loadEscalaApproval: vi.fn() }));
vi.mock("@/lib/escalas/holidays/municipal-holiday-projection.server", () => ({ requireCurrentMunicipalHolidays: mocks.calendar }));
vi.mock("@/lib/escalas/holidays/municipal-holiday-settings.server", () => ({ readHolidayWorkDenials: mocks.denials }));
vi.mock("@/lib/escalas/workforce/global-workforce-binding", async original => ({
  ...(await original<typeof import("@/lib/escalas/workforce/global-workforce-binding")>()),
  checkWorkforceWrite: mocks.workforce,
}));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: mocks.rate,
}));
const hours = vi.hoisted(() => ({
  get findMany() {
    return mocks.findMany;
  },
  get findFirst() {
    return mocks.findFirst;
  },
  get upsert() {
    return mocks.upsert;
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: mocks.transaction, escalaHolidayWorkHours: hours } }));

const url = "https://example.test/api/escalas/holiday-work-hours";
const day = "2027-01-01";
const employeeId = "enc-teste";
const id = "rascunho-teste";
const revision = 4;
const actor = { tenantId: "tenant-teste", admin: false, userId: null, moduleSessionId: "sessao-teste" };
const command = { id, revision, date: day, employeeId, expectedVersion: null, value: { mode: "TOTAL", total: "04:20" } };

function post(payload: unknown = command) {
  return POST(
    new Request(url, { method: "POST", headers: { origin: "https://example.test", "content-type": "application/json" }, body: JSON.stringify(payload) }),
  );
}
function workspaceFixture(): EscalaWorkspace {
  const input = newInput("07", "Filial sintética", "2027-01", 42);
  input.policy.holidayDates = [day, "2027-01-06"];
  input.policy.closedDates = [day, "2027-01-10"];
  const person = { ...newEmployee(42, input.shifts[0].id), activeFrom: day, name: "Encarregada sintética", sector: "Caixa", role: "ENC", shiftIds: [] };
  input.employees = [
    { ...person, id: employeeId, scheduleMode: "UNTIMED" },
    { ...person, id: "ausente", scheduleMode: "UNTIMED" },
    { ...person, id: "faltou-horario", scheduleMode: "MISSING" },
    { ...person, id: "turno", scheduleMode: "TIMED" },
  ];
  input.assignments = [
    { employeeId: "ausente", date: day, kind: "ABSENCE", locked: true },
    { employeeId, date: day, kind: "HOLIDAY" },
  ];
  return {
    input,
    id,
    revision,
    status: "DRAFT",
    canEdit: true,
    canPublish: false,
    updatedAt: day,
    validation: { valid: true, readyToPublish: true, issues: [], summaries: [], minimumCoverageMargin: 0 },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ ok: true, actor });
  mocks.load.mockImplementation(async () => workspaceFixture());
  mocks.lockRow.mockResolvedValue([{ branchCode: "07" }]);
  mocks.findMany.mockResolvedValue([]);
  mocks.denials.mockResolvedValue(new Set());
  mocks.transaction.mockImplementation(callback => callback({ $queryRaw: mocks.lockRow, escalaHolidayWorkHours: hours, auditLog: { create: mocks.audit } }));
});

describe("lançamento de feriado na grade", () => {
  it("saves hours for a scoped operator and exposes only the scoped candidate and duration", async () => {
    mocks.findMany.mockResolvedValue([{ date: day, employeeId, category: "ENC", workedMinutes: 260, punches: [], version: 1 }]);
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      canEdit: true,
      days: [{ date: day, entryAllowed: true, employees: expect.arrayContaining([{ id: employeeId, name: "Encarregada sintética", category: "ENC" }]) }],
      entries: [{ date: day, employeeId, category: "ENC", workedMinutes: 260, punches: null, version: 1 }],
    });
    expect(mocks.guard).toHaveBeenCalledWith(actor, "schedule.apply", "07", expect.anything());
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: {
          tenantId: actor.tenantId,
          workspaceId: id,
          revision,
          employeeId,
          date: day,
          version: 1,
          category: "ENC",
          workedMinutes: 260,
          punches: [],
          removed: false,
        },
      }),
    );
    expect(mocks.audit).toHaveBeenCalledOnce();
    const listed = await GET(new Request(`${url}?id=${id}&revision=${revision}`));
    expect(listed.status).toBe(200);
    expect((await listed.json()).entries).toHaveLength(1);
  });

  it("subtracts the real break, and rejects zero, unordered punches and inconsistent payloads", async () => {
    const punches = ["08:00", "12:00", "13:00", "16:20"];
    expect((await post({ ...command, value: { mode: "PUNCHES", punches } })).status).toBe(200);
    expect(mocks.upsert.mock.calls[0][0].update).toEqual({ version: 1, category: "ENC", workedMinutes: 440, punches, removed: false });
    for (const value of [
      { mode: "TOTAL", total: "00:00" },
      { mode: "PUNCHES", punches: ["22:00", "23:00", "00:00", "06:00"] },
    ])
      expect((await post({ ...command, value })).status).toBe(422);
    expect((await post({ ...command, value: { mode: "TOTAL", total: "01:00", punches } })).status).toBe(400);
    expect(mocks.upsert).toHaveBeenCalledOnce();
  });

  it("logs the ordinary worker separately and rejects absences, open holidays, template closures and stale or published schedules", async () => {
    const worker = { ...command, employeeId: "turno", value: { mode: "MARKED" } };
    mocks.findMany.mockResolvedValue([{ date: day, employeeId: "turno", category: "EMPLOYEE", workedMinutes: null, punches: [], version: 1, removed: false }]);
    const marked = await post(worker);
    expect(marked.status).toBe(200);
    expect(await marked.json()).toMatchObject({ entries: [{ employeeId: "turno", category: "EMPLOYEE", workedMinutes: null, version: 1 }] });
    expect(mocks.upsert.mock.calls[0][0].create).toMatchObject({ category: "EMPLOYEE", workedMinutes: null, removed: false, punches: [] });
    expect((await post({ ...command, employeeId: "turno" })).status).toBe(422);
    expect((await post({ ...worker, employeeId })).status).toBe(422);
    for (const target of [{ employeeId: "ausente" }, { date: "2027-01-06" }, { date: "2027-01-10" }])
      expect((await post({ ...command, ...target })).status).toBe(422);
    expect((await post({ ...command, revision: 3 })).status).toBe(409);
    mocks.load.mockResolvedValue({ ...workspaceFixture(), status: "PUBLISHED" });
    expect((await post()).status).toBe(409);
    mocks.load.mockRejectedValue(new EscalaError(403, "ESCALA_BRANCH_FORBIDDEN", "Outra filial"));
    expect((await post()).status).toBe(403);
    expect(mocks.upsert).toHaveBeenCalledOnce();
  });

  it("distinguishes a presence-only version from a removal in the report and under concurrent edits", async () => {
    const worker = { ...command, employeeId: "turno", value: { mode: "MARKED" } };
    const row = { date: day, employeeId: "turno", category: "EMPLOYEE", workedMinutes: null, punches: [], version: 2, removed: false };
    mocks.findFirst.mockResolvedValue(row);
    mocks.findMany.mockResolvedValue([row]);
    expect(await readHolidayWorkReportHours(actor.tenantId, [{ workspace: workspaceFixture(), dates: [day] }])).toEqual([
      { workspaceId: id, date: day, employeeId: "turno", category: "EMPLOYEE", workedMinutes: null },
    ]);
    expect((await post(worker)).status).toBe(409);
    mocks.findMany.mockResolvedValue([{ ...row, version: 3, removed: true }]);
    const removed = await post({ ...worker, expectedVersion: 2, value: null });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ entries: [] });
    expect(mocks.upsert.mock.calls[0][0].create).toMatchObject({ removed: true, version: 3, workedMinutes: null });
  });

  it("defaults to allowed and respects an explicit ban without hiding or rewriting prior hours", async () => {
    mocks.denials.mockResolvedValue(new Set([day]));
    mocks.findMany.mockResolvedValue([{ date: day, employeeId, category: "ENC", workedMinutes: 260, punches: [], version: 1 }]);
    const listed = await GET(new Request(`${url}?id=${id}&revision=${revision}`));
    expect(await listed.json()).toMatchObject({ days: [{ date: day, entryAllowed: false }], entries: [{ employeeId, workedMinutes: 260 }] });
    expect((await post({ ...command, expectedVersion: 1 })).status).toBe(409);
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.denials).toHaveBeenCalledWith(actor.tenantId, "UMUARAMA", expect.anything());
  });

  it("refuses stale edits, uses a tombstone on removal and never leaks other reporting dates", async () => {
    mocks.findFirst.mockResolvedValue({ workedMinutes: 260, category: "ENC", version: 3 });
    expect((await post()).status).toBe(409);
    expect((await post({ ...command, expectedVersion: 3, value: null })).status).toBe(200);
    expect(mocks.upsert.mock.calls[0][0].create).toMatchObject({ workedMinutes: null, version: 4, removed: true });
    const workspace = workspaceFixture();
    mocks.findMany.mockResolvedValue([
      { date: day, employeeId, category: "ENC", workedMinutes: 260, punches: [], version: 3 },
      { date: day, employeeId: "ausente", category: "EMPLOYEE", workedMinutes: 10, punches: [], version: 1 },
    ]);
    const planned = await readHolidayWorkReportHours(actor.tenantId, [{ workspace, dates: [day] }]);
    expect(planned).toEqual([{ workspaceId: id, date: day, employeeId, category: "ENC", workedMinutes: 260 }]);
    expect(await readHolidayWorkReportHours(actor.tenantId, [{ workspace, dates: ["2027-01-02"] }])).toEqual([]);
    expect(mocks.findMany.mock.lastCall?.[0].where).toMatchObject({ tenantId: actor.tenantId, workspaceId: id, revision: { lte: revision } });
  });
});
