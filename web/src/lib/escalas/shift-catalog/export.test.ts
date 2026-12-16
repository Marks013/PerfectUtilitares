import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTurnoExportManifest, downloadTurnoExport } from "./export";
import { GET } from "../../../app/api/escalas/turnos/export/route";

import type { EscalaWorkspace } from "../types";
const state = vi.hoisted(() => ({
  payload: null as unknown,
  getEscala: vi.fn(),
  catalogFind: vi.fn(),
  fpre113: vi.fn(),
  validator: vi.fn(),
  store: vi.fn(),
  read: vi.fn(),
  sealed: vi.fn(), admit: vi.fn(),
  user: vi.fn(), policy: vi.fn(), workforce: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { globalShiftCatalogEntry: { findMany: state.catalogFind },
  escalaPayrollShiftReference: { findMany: state.validator },
  auditLog: { findFirst: state.fpre113 },
  user: { findFirst: state.user }, escalaModuleAccessPolicy: { findUnique: state.policy }, escalaWorkforce: { findUnique: state.workforce } } }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access.server", () => ({ requireEscalaAccess: async () => ({ ok: true, actor: { userId: "u1", tenantId: "t1", admin: true } }) }));
vi.mock("@/lib/api/security", async original => ({ ...await original<typeof import("@/lib/api/security")>(), enforcePersistentRateLimit: async () => null }));
vi.mock("../service", () => ({ getEscala: state.getEscala }));
vi.mock("./catalog", () => ({ storeTurnoManifest: state.store, readTurnoManifest: state.read,
  turnoCatalogStamp: async () => "catalog-stamp", turnoFileReferenceStamp: async () => "reference-stamp",
  isTurnoCatalogSealed: state.sealed, admitTurnoFile: state.admit }));

const actor = { userId: "u1", tenantId: "t1", admin: true };
function workspace(revision = 3): EscalaWorkspace {
  const employee = {
    id: "e1", registration: "0007", name: "Example", sector: "A", role: "R",
    weeklyHours: 40 as const, shiftIds: ["s1"], activeFrom: "2020-01-01", offMode: "VARIABLE" as const,
    fixedOffDays: [], offPattern: "ANY" as const, maxConsecutiveSundays: 1 as const,
    preferredOffDays: [], historyKnown: false, history: [],
  };
  return {
    id: "w1", revision, status: "DRAFT", canEdit: true, canPublish: false,
    updatedAt: "2026-12-01T00:00:00Z",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
    input: {
      schemaVersion: 1 as const, branchCode: "01", branchName: "Branch",
      startDate: "2026-11-30", endDate: "2027-01-03", visibleMonth: "2026-12",
      defaultWeeklyHours: 40 as const, timeZone: "America/Sao_Paulo" as const,
      policy: {} as never,
      employees: [employee, { ...employee, id: "e2", registration: "0008", planningEnabled: false }],
      shifts: [{ id: "s1", name: "local", segments: [{ start: 480, end: 720, kind: "WORK" as const }, { start: 720, end: 840, kind: "BREAK" as const }, { start: 840, end: 1104, kind: "WORK" as const }] }],
      assignments: [],
      demands: [],
    },
  };
}
const selections = [{ workspaceId: "w1", revision: 3, employees: [{ employeeId: "e1", localShiftId: "s1" }, { employeeId: "e2", localShiftId: "s1" }] }];
beforeEach(() => {
  vi.clearAllMocks();
  state.payload = null;
  state.fpre113.mockResolvedValue(null);
  state.sealed.mockResolvedValue(true);
  state.admit.mockResolvedValue(undefined);
  state.user.mockResolvedValue({ id: "u1", tenantId: "t1", status: "ACTIVE", role: "ADMIN", securityVersion: 0 });
  state.policy.mockResolvedValue({ mode: "ADMIN_ONLY" });
  state.workforce.mockResolvedValue(null);
  state.getEscala.mockImplementation(async (_actor, _id) => workspace());
  state.catalogFind.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 840, secondOut: 1104 }]);
  state.validator.mockResolvedValue([]);
  state.store.mockImplementation(async (_actor, payload) => { state.payload = payload; return "manifest-1"; });
  state.read.mockImplementation(async () => state.payload);
});
afterEach(() => vi.useRealTimers());

describe("turn TXT manifest", () => {
  it("omits an employee absent today but keeps the shared shift in both legacy formats", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T15:00:00Z"));
    const source = workspace();
    source.input.assignments = [
      { employeeId: "e1", date: "2026-12-01", kind: "ABSENCE", absenceSource: "MANUAL" },
      { employeeId: "e1", date: "2026-12-02", kind: "WORK", shiftId: "s1" },
    ];
    state.getEscala.mockResolvedValue(source);
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections });
    expect(manifest).toMatchObject({ rowCount: 1, omissions: [{ employeeId: "e1", reason: "ABSENT" }] });
    const vinculos = await downloadTurnoExport(actor, manifest.manifestId, "TXT1", true);
    const cadastro = await downloadTurnoExport(actor, manifest.manifestId, "TXT2", true);
    expect(new TextDecoder().decode(vinculos.bytes)).toBe("0008,08:00,12:00,14:00,18:24\r\n");
    expect(new TextDecoder().decode(cadastro.bytes)).toBe("1500,08:00 12:00 14:00 18:24,08:00,12:00,14:00,18:24\r\n");
    vi.setSystemTime(new Date("2026-12-02T15:00:00Z"));
    await expect(downloadTurnoExport(actor, manifest.manifestId, "TXT1", true)).rejects.toMatchObject({ code: "TURNO_MANIFEST_STALE" });
    const returned = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections });
    expect(returned).toMatchObject({ rowCount: 2, omissions: [] });
  });

  it("uses the full 21–20 competence in a legacy manifest and in the actual TXT download", async () => {
    const source = workspace();
    source.input = { ...source.input, visibleMonth: undefined, periodMode: "PAYROLL_21_20",
      startDate: "2026-11-21", endDate: "2026-12-20" };
    source.input.shifts.push({ id: "prior-clock", name: "Previous month", segments: [
      { start: 420, end: 660, kind: "WORK" },
      { start: 660, end: 720, kind: "BREAK" },
      { start: 720, end: 960, kind: "WORK" },
    ] });
    source.input.assignments.push({ employeeId: "e1", date: "2026-11-23", kind: "WORK", shiftId: "prior-clock" });
    state.getEscala.mockResolvedValue(source);
    state.catalogFind.mockResolvedValue([
      { code: 1500, firstIn: 480, firstOut: 720, secondIn: 840, secondOut: 1104 },
      { code: 1501, firstIn: 420, firstOut: 660, secondIn: 720, secondOut: 960 },
    ]);
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [{
      ...selections[0], employees: [{ employeeId: "e1", localShiftId: "prior-clock" }, selections[0].employees[1]],
    }] });
    expect(manifest).toMatchObject({ rowCount: 2, omissions: [] });
    const result = await downloadTurnoExport(actor, manifest.manifestId, "TXT1", false);
    expect(result.periodSuffix).toBe("-21-a-20");
    expect(new TextDecoder().decode(result.bytes)).toBe("0007,07:00,11:00,12:00,16:00\r\n0008,08:00,12:00,14:00,18:24\r\n");
  });
  it.each([
    { label: "05:50", firstOut: 600, secondIn: 615, secondOut: 785, markings: "07:00 10:00 10:15 13:05" },
    { label: "07:00", firstOut: 660, secondIn: 720, secondOut: 900, markings: "07:00 11:00 12:00 15:00" },
    { label: "09:00", firstOut: 660, secondIn: 720, secondOut: 1020, markings: "07:00 11:00 12:00 17:00" },
  ])("omits an already registered $label clock from older manifests and invalidates its download if eligibility changes", async ({ label, firstOut, secondIn, secondOut, markings }) => {
    const source = workspace();
    source.input.shifts.push({ id: "s2", name: label, segments: [
      { start: 420, end: firstOut, kind: "WORK" }, { start: firstOut, end: secondIn, kind: "BREAK" },
      { start: secondIn, end: secondOut, kind: "WORK" },
    ] });
    source.input.employees[0].shiftIds = ["s2"];
    const selected = [{ ...selections[0], employees: [{ ...selections[0].employees[0], localShiftId: "s2" }, selections[0].employees[1]] }];
    state.getEscala.mockResolvedValue(source);
    state.catalogFind.mockResolvedValue([
      { code: 1500, firstIn: 480, firstOut: 720, secondIn: 840, secondOut: 1104 },
      { code: 1501, firstIn: 420, firstOut, secondIn, secondOut },
    ]);
    state.validator.mockResolvedValue([{ markings, code: 1180 }]);
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: selected });
    expect(manifest).toMatchObject({ rowCount: 1, omissions: [{ employeeId: "e1", reason: "ALREADY_IN_JOURNEY_VALIDATOR" }] });
    const output = await downloadTurnoExport(actor, manifest.manifestId, "TXT2", true);
    expect(Buffer.from(output.bytes).toString()).toBe("1500,08:00 12:00 14:00 18:24,08:00,12:00,14:00,18:24\r\n");
    state.validator.mockResolvedValue([]);
    await expect(downloadTurnoExport(actor, manifest.manifestId, "TXT2", true)).rejects.toMatchObject({ code: "TURNO_MANIFEST_STALE" });
  });
  it("delivers and records only the unconfirmed catalog code in the legacy TXT2", async () => {
    const source = workspace();
    source.input.shifts.push({ id: "s2", name: "Outra jornada", segments: [
      { start: 420, end: 660, kind: "WORK" }, { start: 660, end: 720, kind: "BREAK" },
      { start: 720, end: 960, kind: "WORK" },
    ] });
    source.input.employees[0].shiftIds = ["s2"];
    state.getEscala.mockResolvedValue(source);
    state.catalogFind.mockResolvedValue([
      { code: 1500, firstIn: 480, firstOut: 720, secondIn: 840, secondOut: 1104 },
      { code: 1501, firstIn: 420, firstOut: 660, secondIn: 720, secondOut: 960 },
    ]);
    state.fpre113.mockResolvedValue({ id: "fpre113-1", metadata: {
      confirmedCodes: [1500], confirmedMarkings: { 1500: "08:00 12:00 14:00 18:24" },
    } });
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [{
      ...selections[0], employees: [{ ...selections[0].employees[0], localShiftId: "s2" }, selections[0].employees[1]],
    }] });
    const response = await GET(new Request(`http://localhost/api/escalas/turnos/export?manifestId=${manifest.manifestId}&format=TXT2`));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("1501,07:00 11:00 12:00 16:00,07:00,11:00,12:00,16:00\r\n");
    expect(state.admit).toHaveBeenCalledWith(expect.objectContaining(actor), true, expect.objectContaining({
      format: "CADASTRO", fpre113Id: "fpre113-1", lines: [expect.objectContaining({ subject: "1501" })],
    }));
  });

  it("refuses a download that starts before finalization without rebuilding rows", async () => {
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections });
    state.getEscala.mockClear();
    state.catalogFind.mockClear();
    state.sealed.mockResolvedValueOnce(false);
    await expect(downloadTurnoExport(actor, manifest.manifestId, "TXT1", false)).rejects.toMatchObject({ code: "TURNO_CATALOG_PREPARATION" });
    expect(state.getEscala).not.toHaveBeenCalled();
    expect(state.catalogFind).not.toHaveBeenCalled();
    expect(state.admit).not.toHaveBeenCalled();
  });
  it.each(["TXT1", "TXT2"] as const)("delivers real %s bytes through HTTP with current authorization", async format => {
    await createTurnoExportManifest(actor, { month: 12, year: 2026, selections });
    const response = await GET(new Request(`http://localhost/api/escalas/turnos/export?manifestId=manifest-1&format=${format}`));
    expect(response.status).toBe(200); expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).toBe(format === "TXT1"
      ? "0007,08:00,12:00,14:00,18:24\r\n0008,08:00,12:00,14:00,18:24\r\n"
      : "1500,08:00 12:00 14:00 18:24,08:00,12:00,14:00,18:24\r\n");
    expect(state.user).toHaveBeenCalledTimes(2);
  });
  it.each(["blocked", "demoted", "security-version"])("withholds real TXT after access becomes %s while rebuilding it", async change => {
    await createTurnoExportManifest(actor, { month: 12, year: 2026, selections });
    state.catalogFind.mockImplementationOnce(async () => {
      state.user.mockResolvedValue({ id: "u1", tenantId: "t1", status: change === "blocked" ? "BLOCKED" : "ACTIVE",
        role: change === "demoted" ? "OPERATOR" : "ADMIN", securityVersion: change === "security-version" ? 1 : 0 });
      return [{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 840, secondOut: 1104 }];
    });
    const response = await GET(new Request("http://localhost/api/escalas/turnos/export?manifestId=manifest-1&format=TXT1"));
    expect(response.status).toBe(403); expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_ACCESS_REQUIRED" } });
  });
  it.each([true, false])("uses UNTIMED for legacy four-zero omissions with an explicit selection: %s", async selected => {
    const value = workspace();
    value.input.employees[0].scheduleMode = "MISSING";
    value.input.employees[0].sourceSchedule = { report: "FPRE136", code: "0", description: "Synthetic", weekday: "00:00-00:00 / 00:00-00:00", saturday: "00:00-00:00" };
    const before = structuredClone(value);
    state.getEscala.mockResolvedValue(value);
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [{ ...selections[0], employees: selected ? selections[0].employees : [selections[0].employees[1]] }] });
    expect(manifest.rowCount).toBe(1);
    expect(manifest.omissions).toContainEqual(expect.objectContaining({ employeeId: "e1", reason: "UNTIMED" }));
    await expect(downloadTurnoExport(actor, manifest.manifestId, "TXT1", false)).rejects.toMatchObject({ code: "TURNO_EXPORT_OMISSIONS" });
    const downloaded = await downloadTurnoExport(actor, manifest.manifestId, "TXT1", true);
    expect(new TextDecoder().decode(downloaded.bytes)).toBe("0008,08:00,12:00,14:00,18:24\r\n");
    expect(value).toEqual(before);
  });
  it("keeps incomplete clocks MISSING and exports a real 07–11 single period exactly", async () => {
    const value = workspace(); value.input.employees[0].scheduleMode = "MISSING";
    value.input.employees[0].sourceSchedule = { report: "FPRE136", code: "0", description: "Synthetic", weekday: "07:00-00:00 / 00:00-00:00", saturday: "00:00-00:00" };
    value.input.employees[1].scheduleMode = "TIMED"; value.input.employees[1].shiftIds = ["single"];
    value.input.shifts.push({ id: "single", name: "Single", segments: [{ start: 420, end: 660, kind: "WORK" }] });
    state.getEscala.mockResolvedValue(value); state.catalogFind.mockResolvedValue([{ code: 1501, firstIn: 420, firstOut: 660, secondIn: 0, secondOut: 0 }]);
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [{ ...selections[0], employees: [selections[0].employees[0], { employeeId: "e2", localShiftId: "single" }] }] });
    expect(manifest.omissions).toContainEqual(expect.objectContaining({ employeeId: "e1", reason: "MISSING" }));
    const downloaded = await downloadTurnoExport(actor, manifest.manifestId, "TXT1", true);
    expect(new TextDecoder().decode(downloaded.bytes)).toBe("0008,07:00,11:00,00:00,00:00\r\n");
  });
  it("accepts an explicitly selected dated manual reference outside shiftIds", async () => {
    const value = workspace() as EscalaWorkspace;
    value.input.shifts.push({ id: "manual", name: "Manual", segments: [{ start: 420, end: 660, kind: "WORK" }, { start: 660, end: 720, kind: "BREAK" }, { start: 720, end: 960, kind: "WORK" }] });
    value.input.employees[0].manualShiftOverrides = [{ catalogCode: 1501, shiftId: "manual", markings: ["07:00", "11:00", "12:00", "16:00"], effectiveFrom: "2026-12-03", effectiveUntil: "2026-12-10" }];
    state.getEscala.mockResolvedValue(value);
    state.catalogFind.mockResolvedValue([{ code: 1501, firstIn: 420, firstOut: 660, secondIn: 720, secondOut: 960 }]);
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [{ workspaceId: "w1", revision: 3, employees: [{ employeeId: "e1", localShiftId: "manual" }] }] });
    expect(manifest.rowCount).toBe(1);
    expect(value.input.employees[0].shiftIds).not.toContain("manual"); expect(value.input.assignments).toEqual([]);
    expect(state.getEscala).toHaveBeenCalledWith(actor, "w1");
    expect(state.catalogFind.mock.calls[0]?.[0].where).toEqual({ OR: [{ firstIn: 420, firstOut: 660, secondIn: 720, secondOut: 960 }] });
    expect(manifest.omissions).toContainEqual(expect.objectContaining({ employeeId: "e2", reason: "NO_REFERENCE" }));
    await expect(downloadTurnoExport(actor, manifest.manifestId, "TXT1", false)).rejects.toMatchObject({ status: 409, code: "TURNO_EXPORT_OMISSIONS" });
    const result = await downloadTurnoExport(actor, manifest.manifestId, "TXT1", true);
    expect(new TextDecoder().decode(result.bytes)).toBe("0007,07:00,11:00,12:00,16:00\r\n");
  });
  it("rejects a superseded base and keeps paid-break omissions explicit", async () => {
    const value = workspace() as EscalaWorkspace;
    value.input.shifts.push({ id: "manual", name: "Manual", segments: [{ start: 420, end: 660, kind: "WORK" }] });
    value.input.employees[0].manualShiftOverrides = [{ catalogCode: 1501, shiftId: "manual", markings: ["07:00", "11:00", "00:00", "00:00"], effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-31" }];
    state.getEscala.mockResolvedValue(value);
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [selections[0]] });
    expect(manifest.omissions).toContainEqual(expect.objectContaining({ employeeId: "e1", reason: "NO_REFERENCE" }));
    value.input.employees[0].manualShiftOverrides = undefined;
    value.input.shifts[0].segments = [{ start: 480, end: 720, kind: "WORK" }, { start: 720, end: 750, kind: "PAID_BREAK" }, { start: 750, end: 990, kind: "WORK" }];
    const paid = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [selections[0]] });
    expect(paid.rowCount).toBe(0); expect(paid.omissions.every(item => item.reason === "PAID_BREAK")).toBe(true);
  });
  it("includes generation-excluded employees when explicitly selected and preserves registration text", async () => {
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections });
    expect(manifest.rowCount).toBe(2);
    expect(manifest.omissions).toEqual([]);
    expect(state.store).toHaveBeenCalledWith(actor, expect.objectContaining({ month: 12, year: 2026, rowsHash: expect.any(String) }), expect.any(Date), "catalog-stamp");
  });

  it("ignores AFASTADOS even from old explicit selections and neither lists nor exports their clocks", async () => {
    const value = workspace();
    value.input.employees[0].sector = " Afástados ";
    value.input.employees[0].shiftIds = ["admin-clock"];
    value.input.shifts.push({ id: "admin-clock", name: "Private", segments: [{ start: 420, end: 600, kind: "WORK" }] });
    value.input.assignments.push({ employeeId: "e1", date: "2026-12-01", kind: "WORK", shiftId: "admin-clock", locked: true });
    const before = structuredClone(value);
    state.getEscala.mockResolvedValue(value);
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [{ ...selections[0],
      employees: [{ employeeId: "e1", localShiftId: "admin-clock" }, selections[0].employees[1]] }] });
    expect(manifest.rowCount).toBe(1);
    expect(manifest.omissions).toEqual([]);
    expect(state.payload).toMatchObject({ selections: [{ employees: [selections[0].employees[1]] }] });
    const txt1 = await downloadTurnoExport(actor, manifest.manifestId, "TXT1", false);
    const txt2 = await downloadTurnoExport(actor, manifest.manifestId, "TXT2", false);
    expect(new TextDecoder().decode(txt1.bytes)).toBe("0008,08:00,12:00,14:00,18:24\r\n");
    expect(new TextDecoder().decode(txt2.bytes)).toBe("1500,08:00 12:00 14:00 18:24,08:00,12:00,14:00,18:24\r\n");
    expect(value).toEqual(before);
  });

  it("reports every unselected collaborator instead of silently inventing or flattening a reference", async () => {
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [{ ...selections[0], employees: [] }] });
    expect(manifest.rowCount).toBe(0);
    expect(manifest.omissions.map(item => [item.registration, item.reason])).toEqual([["0007", "NO_REFERENCE"], ["0008", "NO_REFERENCE"]]);
  });

  it("rejects employee ids outside the selected workspace", async () => {
    await expect(createTurnoExportManifest(actor, {
      month: 12, year: 2026,
      selections: [{ ...selections[0], employees: [{ employeeId: "other-tenant-person", localShiftId: "s1" }] }],
    })).rejects.toMatchObject({ code: "TURNO_EMPLOYEE_NOT_FOUND" });
  });

  it("uses the closing competence and both months for a legacy payroll selection", async () => {
    const source = workspace();
    delete source.input.visibleMonth;
    source.input.periodMode = "PAYROLL_21_20";
    source.input.startDate = "2027-01-21";
    source.input.endDate = "2027-02-20";
    source.input.employees[0].activeUntil = "2027-01-31";
    state.getEscala.mockResolvedValue(source);

    const manifest = await createTurnoExportManifest(actor, { month: 2, year: 2027, selections });
    expect(manifest.rowCount).toBe(2);
    const file = await downloadTurnoExport(actor, manifest.manifestId, "TXT1", false);
    expect(file.periodSuffix).toBe("-21-a-20");
    expect(new TextDecoder().decode(file.bytes)).toContain("0007,08:00,12:00,14:00,18:24\r\n");
  });

  it("blocks a repeated selected registration across legacy branch sources before storing a manifest", async () => {
    const second = workspace();
    second.id = "w2";
    second.input.branchCode = "02";
    state.getEscala.mockImplementation(async (_actor, id) => id === "w2" ? second : workspace());
    const request = { month: 12, year: 2026, selections: [
      selections[0],
      { workspaceId: "w2", revision: 3, employees: [{ employeeId: "e1", localShiftId: "s1" }] },
    ] };

    await expect(createTurnoExportManifest(actor, request)).rejects.toMatchObject({ status: 409, code: "TURNO_EXPORT_BLOCKED" });
    expect(state.store).not.toHaveBeenCalled();
  });

  it("refuses a stored legacy selection with a repeated registration even when omissions are accepted", async () => {
    const second = workspace();
    second.id = "w2";
    second.input.branchCode = "02";
    state.getEscala.mockImplementation(async (_actor, id) => id === "w2" ? second : workspace());
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections });
    const payload = state.payload as { selections: typeof selections };
    payload.selections.push({ workspaceId: "w2", revision: 3, employees: [{ employeeId: "e1", localShiftId: "s1" }] });

    const response = await GET(new Request(`http://localhost/api/escalas/turnos/export?manifestId=${manifest.manifestId}&format=TXT1&acceptOmissions=true`));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "TURNO_EXPORT_BLOCKED" } });
    expect(state.admit).not.toHaveBeenCalled();
  });

  it("uses one frozen selection for both byte-exact TXT outputs", async () => {
    const manifest = await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [selections[0]] });
    const txt1 = await downloadTurnoExport(actor, manifest.manifestId, "TXT1", false);
    const txt2 = await downloadTurnoExport(actor, manifest.manifestId, "TXT2", false);
    expect(new TextDecoder().decode(txt1.bytes)).toBe("0007,08:00,12:00,14:00,18:24\r\n0008,08:00,12:00,14:00,18:24\r\n");
    expect(new TextDecoder().decode(txt2.bytes)).toBe("1500,08:00 12:00 14:00 18:24,08:00,12:00,14:00,18:24\r\n");
    expect(txt1.bytes.slice(0, 3)).not.toEqual([0xef, 0xbb, 0xbf]);
    expect(state.getEscala).toHaveBeenCalledTimes(3);
  });

  it("rejects unsafe registration delimiters without rewriting the source value", async () => {
    state.getEscala.mockImplementationOnce(async () => {
      const current = workspace();
      current.input.employees[0].registration = "00,07";
      return current;
    });
    await expect(createTurnoExportManifest(actor, { month: 12, year: 2026, selections }))
      .rejects.toMatchObject({ code: "TURNO_REGISTRATION_UNSUPPORTED" });
  });

  it("requires current revision and explicit acceptance of omissions at download", async () => {
    await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [{ ...selections[0], employees: [] }] });
    await expect(downloadTurnoExport(actor, "manifest-1", "TXT1", false)).rejects.toMatchObject({ code: "TURNO_EXPORT_EMPTY" });

    state.getEscala.mockResolvedValueOnce(workspace(4));
    await expect(downloadTurnoExport(actor, "manifest-1", "TXT1", true)).rejects.toMatchObject({ code: "TURNO_REVISION_CONFLICT" });
  });

  it("requires omission confirmation before producing partial files", async () => {
    await createTurnoExportManifest(actor, { month: 12, year: 2026, selections: [{ ...selections[0], employees: [{ employeeId: "e1", localShiftId: "s1" }] }] });
    await expect(downloadTurnoExport(actor, "manifest-1", "TXT1", false)).rejects.toMatchObject({ code: "TURNO_EXPORT_OMISSIONS" });
    await expect(downloadTurnoExport(actor, "manifest-1", "TXT1", true)).resolves.toMatchObject({ month: 12, year: 2026 });
  });
});
