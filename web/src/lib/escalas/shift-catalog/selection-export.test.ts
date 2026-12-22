import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dateRange } from "../dates";
import type { EscalaInput } from "../types";
import type { TurnoEmployeeExportLine, TurnoSelectionManifestRequest } from "./flow-contracts";
import { createTurnoSelectionManifest, downloadTurnoSelection } from "./selection-export";
import { POST } from "../../../app/api/escalas/turnos/export/manifest/route";
import { GET } from "../../../app/api/escalas/turnos/export/route";
import { confirmManifest } from "../../../components/escalas/shift-catalog/flow-model";

const state = vi.hoisted(() => ({ sources: new Map<string, { input: unknown; revision: number; tenantId?: string }>(), manifests: new Map<string, unknown>(),
  actor: { userId: "admin", tenantId: "t", admin: true }, renumbered: vi.fn(async (): Promise<{ metadata: unknown }[]> => []), user: vi.fn(), grants: vi.fn(), policy: vi.fn(), catalog: vi.fn(), validator: vi.fn(), count: vi.fn(), create: vi.fn(), read: vi.fn(),
  lifecycle: { sealedAt: null as Date | null, firstIssuedAt: null as Date | null },
  checkpoints: new Map<string, { subject: string; signature: string; batchId: string; emittedAt: Date }>(),
  fpre113: vi.fn(), workspace: vi.fn(), revision: vi.fn(), workforce: vi.fn(), limit: vi.fn(), queryRaw: vi.fn(), audit: vi.fn(),
  onCatalogLock: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access.server", () => ({ requireEscalaAccess: async () => ({ ok: true, actor: state.actor }) }));
vi.mock("@/lib/api/security", async original => ({ ...await original<typeof import("@/lib/api/security")>(), enforcePersistentRateLimit: state.limit }));
vi.mock("@/lib/prisma", () => {
  const tx = {
  $queryRaw: state.queryRaw,
  $executeRaw: async (query: { values?: unknown[] } | TemplateStringsArray, ...values: unknown[]) => {
    if (!("values" in query) || !Array.isArray(query.values)) {
      if (values.includes("escalas-shift-catalog:global")) state.onCatalogLock();
      return 0;
    }
    for (let index = 0; index < query.values.length; index += 6) {
      const [tenant, format, subject, signature, batchId, emittedAt] = query.values.slice(index, index + 6) as [string, string, string, string, string, Date];
      const key = JSON.stringify([tenant, format, subject]);
      if (state.checkpoints.get(key)?.signature !== signature) {
        state.checkpoints.set(key, { subject, signature, batchId, emittedAt });
      }
    }
    return query.values.length / 6;
  },
  user: { findFirst: state.user }, escalaModuleAccessPolicy: { findUnique: state.policy },
  escalaBranchAccess: { findMany: state.grants },
  escalaWorkspace: { findFirst: state.workspace, findMany: async ({ where }: { where: { tenantId: string; id: { in: string[] } } }) =>
    [...state.sources].filter(([id, value]) => where.id.in.includes(id) && (value.tenantId ?? "t") === where.tenantId)
      .map(([id, value]) => ({ id, revision: value.revision })) },
  escalaRevision: { findUnique: state.revision },
  escalaWorkforce: { findUnique: state.workforce },
  globalShiftCatalogEntry: { findMany: state.catalog, count: state.count }, turnoExportManifest: { create: state.create, findFirst: state.read },
  escalaPayrollShiftReference: { findMany: state.validator },
  globalShiftCatalogSequence: { findUnique: async () => ({ ...state.lifecycle }),
    updateMany: async ({ where, data }: { where: Partial<typeof state.lifecycle>; data: Partial<typeof state.lifecycle> }) => {
      if ("sealedAt" in where && where.sealedAt !== state.lifecycle.sealedAt
        || "firstIssuedAt" in where && where.firstIssuedAt !== state.lifecycle.firstIssuedAt) return { count: 0 };
      Object.assign(state.lifecycle, data);
      return { count: 1 };
    } },
  escalaTurnoExportCheckpoint: { findMany: async ({ where }: { where: { tenantId: string; format: string; subject: { in: string[] } } }) =>
    where.subject.in.flatMap(subject => {
      const row = state.checkpoints.get(JSON.stringify([where.tenantId, where.format, subject]));
      return row ? [row] : [];
    }) },
  auditLog: { create: state.audit, findFirst: state.fpre113, findMany: state.renumbered },
  };
  return { prisma: { ...tx, $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) } };
});
const rows: { code: number; firstIn: number; firstOut: number; secondIn: number; secondOut: number; archivedAt: Date | null }[] = [
  { code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020, archivedAt: null },
  { code: 1501, firstIn: 420, firstOut: 660, secondIn: 0, secondOut: 0, archivedAt: null },
  { code: 1502, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1080, archivedAt: null },
];
function mockCatalogRows(available = rows) {
  state.catalog.mockImplementation(async ({ where } = {}) => available.filter(row =>
    (where?.archivedAt !== null || row.archivedAt === null)
    && (!where?.OR || where.OR.some((condition: Record<string, number>) =>
      Object.entries(condition).every(([field, value]) => row[field as keyof typeof row] === value)))));
  state.count.mockImplementation(async ({ where }) => available.filter(row =>
    (where.archivedAt !== null || row.archivedAt === null) && (!where.code || where.code.in.includes(row.code))).length);
}
function input(branchCode = "01"): EscalaInput {
  return { schemaVersion: 1, branchCode, branchName: "Filial sintética", startDate: "2026-11-30", endDate: "2027-01-03", visibleMonth: "2026-12",
    defaultWeeklyHours: 40, timeZone: "America/Sao_Paulo",
    policy: { source: "Fonte sintética", validFrom: "2026-01-01", validUntil: "2027-12-31", reviewed: true, reviewedBy: "Responsável",
      weeklyLimit: 44, dailyLimitMinutes: 600, compensationAuthorized: true, minInterShiftMinutes: 660, minWeeklyRestMinutes: 2100,
      minMealMinutes: 60, maxConsecutiveWorkDays: 5, limitContinuousWorkBlocks: false, closedDates: [], holidayDates: [],
      authorizedHolidayDates: [], holidayRestAllowed: true, nightWorkReviewed: false },
    employees: ["Ana", "Bruno", "Carla"].map((name, index) => ({ id: `e${index + 1}`, registration: index === 0 ? "0007" : index === 1 ? "7" : "AB07",
      name, sector: index === 1 ? "B" : "A", role: "Atendente", weeklyHours: 40, shiftIds: ["s1"], activeFrom: "", scheduleMode: "TIMED",
      sourceSchedule: { report: "FPRE136", code: "0026", description: "Referência anterior sintética",
        weekday: "07:30-11:30 / 12:30-16:30", saturday: "07:30-11:30 / 12:30-16:30" },
      offMode: "VARIABLE", fixedOffDays: [], offPattern: "ANY", maxConsecutiveSundays: 1, preferredOffDays: [], historyKnown: false, history: [] })),
    shifts: [{ id: "s1", name: "Dia", segments: [{ start: 480, end: 720, kind: "WORK" }, { start: 720, end: 780, kind: "BREAK" }, { start: 780, end: 1020, kind: "WORK" }] },
      { id: "s2", name: "Manhã", segments: [{ start: 420, end: 660, kind: "WORK" }] }], assignments: [], demands: [] };
}
const filters = () => ({ branchCodes: [], employeeKeys: [], sectors: [], catalogCodes: [], registrations: [] });
function request(): Extract<TurnoSelectionManifestRequest, { mode: "EMPLOYEES" }> {
  return { selectionVersion: 2, mode: "EMPLOYEES", year: 2026, month: 12, sources: [{ workspaceId: "w1", revision: 1 }], filters: filters(),
    members: [{ workspaceId: "w1", employeeId: "e1", localShiftId: "s1" }, { workspaceId: "w1", employeeId: "e2", localShiftId: "s1" }] };
}
const http = (value: unknown) => new Request("http://localhost/api/escalas/turnos/export/manifest", { method: "POST",
  headers: { origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify(value) });
async function download(manifestId: string, format = "TXT1", accept = false) {
  return GET(new Request(`http://localhost/api/escalas/turnos/export?manifestId=${manifestId}&format=${format}&acceptOmissions=${accept}`));
}
beforeEach(() => {
  vi.resetAllMocks(); state.sources.clear(); state.manifests.clear(); state.checkpoints.clear();
  state.fpre113.mockResolvedValue(null);
  state.actor = { userId: "admin", tenantId: "t", admin: true };
  state.lifecycle = { sealedAt: new Date("2026-12-01"), firstIssuedAt: new Date("2026-12-01") };
  state.sources.set("w1", { input: input(), revision: 1 });
  state.user.mockImplementation(async ({ where }) => ({ id: where.id, tenantId: where.tenantId, status: "ACTIVE", role: "ADMIN", securityVersion: 0 }));
  state.policy.mockResolvedValue({ tenantId: "t", mode: "SCOPED", version: 1 }); state.limit.mockResolvedValue(null);
  state.grants.mockResolvedValue([]);
  state.queryRaw.mockResolvedValue([]);
  state.workforce.mockResolvedValue(null);
  state.workspace.mockImplementation(async ({ where }) => {
    const row = state.sources.get(where.id);
    return row && (row.tenantId ?? "t") === where.tenantId ? { id: where.id, tenantId: where.tenantId, branchCode: (row.input as EscalaInput).branchCode, branchName: "Filial", startDate: "2026-11-30",
      endDate: "2027-01-03", revision: row.revision, status: "DRAFT", updatedAt: new Date("2026-12-01") } : null;
  });
  state.revision.mockImplementation(async ({ where }) => {
    const scope = where.tenantId_workspaceId_revision, row = state.sources.get(scope.workspaceId);
    return row && (row.tenantId ?? "t") === scope.tenantId && row.revision === scope.revision
      ? { input: row.input, status: "DRAFT", revision: row.revision, createdAt: new Date("2026-12-01"), approvedPolicyVersionId: null } : null;
  });
  mockCatalogRows();
  state.validator.mockResolvedValue([]);
  state.create.mockImplementation(async ({ data }) => { const id = `manifest-${state.manifests.size + 1}`; state.manifests.set(id, data); return { id }; });
  state.read.mockImplementation(async ({ where }) => { const data = state.manifests.get(where.id) as Record<string, unknown> | undefined;
    return data && Object.entries(where).every(([field, value]) => field === "id" || data[field] === value) ? data : null; });
});

it("registra os dois formatos separadamente e identifica a mudança desde a última emissão", async () => {
  const first = await createTurnoSelectionManifest(state.actor, request());
  expect(first.rows).toHaveLength(2);
  expect(first.rows.every(row => !row.lastIssue)).toBe(true);
  expect(state.checkpoints.size).toBe(0);

  expect((await download(first.manifestId, "CADASTRO")).status).toBe(200);
  expect(state.checkpoints.size).toBe(1);
  const links = await download(first.manifestId, "VINCULOS");
  expect(links.status).toBe(200);
  expect(await links.text()).toBe("0007;1500\r\n7;1500\r\n");
  expect(state.checkpoints.size).toBe(3);

  const identical = await createTurnoSelectionManifest(state.actor, request());
  expect(identical.rows.map(row => row.lastIssue?.status)).toEqual(["SAME", "SAME"]);
  expect(identical.selectionDigest).toBe(first.selectionDigest);
  const recorded = [...state.checkpoints.values()];
  expect((await download(identical.manifestId, "VINCULOS")).status).toBe(200);
  expect([...state.checkpoints.values()]).toEqual(recorded);

  const next = input();
  const marks = ["09:00", "13:00", "14:00", "18:00"] as const;
  next.shifts.push({ id: "later", name: "Novo horário", segments: [
    { start: 540, end: 780, kind: "WORK" }, { start: 780, end: 840, kind: "BREAK" }, { start: 840, end: 1080, kind: "WORK" },
  ] });
  next.employees[0].shiftIds = ["later"];
  state.sources.set("w1", { input: next, revision: 2 });
  const change = { ...request(), sources: [{ workspaceId: "w1", revision: 2 }],
    members: [{ workspaceId: "w1", employeeId: "e1", localShiftId: "later" }, request().members[1]] };
  const latest = await createTurnoSelectionManifest(state.actor, change);
  expect(latest.rows).toMatchObject([{ code: 1502, lastIssue: { status: "CHANGED" } }, { code: 1500, lastIssue: { status: "SAME" } }]);
  next.employees[0].sourceSchedule = { report: "FPRE136", code: "1502", description: "Atualizado na folha",
    weekday: `${marks[0]}-${marks[1]} / ${marks[2]}-${marks[3]}`, saturday: "00:00-00:00 / 00:00-00:00" };
  const reconciled = await createTurnoSelectionManifest(state.actor, change);
  expect(reconciled).toMatchObject({ unchanged: [{ registration: "0007", lastIssue: { status: "CHANGED" } }] });
});

it("dispensa cadastro confirmado no FPRE113 e mantém o mesmo código nos vínculos", async () => {
  const before = await createTurnoSelectionManifest(state.actor, request());
  state.fpre113.mockResolvedValue({ id: "first-fpre113", metadata: { confirmedCodes: [1500], confirmedMarkings: { 1500: "08:00 12:00 13:00 17:00" } } });
  expect((await download(before.manifestId, "CADASTRO")).status).toBe(409);
  const confirmed = await createTurnoSelectionManifest(state.actor, request());
  expect(confirmed).toMatchObject({ rows: [{ code: 1500, catalogConfirmed: true }, { code: 1500, catalogConfirmed: true }],
    counts: { includedEmployees: 2, txt2Lines: 0 } });
  expect((await download(confirmed.manifestId, "CADASTRO")).status).toBe(409);
  const output = await download(confirmed.manifestId, "VINCULOS");
  expect(output.status).toBe(200);
  expect(await output.text()).toBe("0007;1500\r\n7;1500\r\n");
  expect(state.checkpoints.size).toBe(2);
});

it.each(["arquivamento", "novo código legado", "revisão da Base Global"])(
  "rejeita o TXT sem registrar emissão se houver %s entre o cálculo e a admissão", async change => {
    const response = await POST(http({
      selectionVersion: 2, mode: "CATALOG", scope: "ALL", year: 2026, month: 12,
      sources: [], filters: filters(), codes: [1500],
    }));
    expect(response.status).toBe(201);
    const { manifestId } = await response.json();
    state.onCatalogLock.mockImplementationOnce(() => {
      if (change === "arquivamento") mockCatalogRows(rows.map(row => row.code === 1500 ? { ...row, archivedAt: new Date() } : row));
      else if (change === "novo código legado") state.validator.mockResolvedValue([{ code: 1499, markings: "08:00 12:00 13:00 17:00", linkOnly: true }]);
      else state.workforce.mockResolvedValue({ revision: 2 });
    });
    const file = await download(manifestId, "CADASTRO");
    expect(file.status).toBe(409);
    expect(await file.json()).toMatchObject({ error: { code: "TURNO_MANIFEST_STALE" } });
    expect(state.checkpoints.size).toBe(0);
  });
afterEach(() => vi.useRealTimers());

describe("exact shift selections and HTTP files", () => {
  it("lists an unchanged payroll link separately, ignoring OFF, FE and WORK outside the employee's validity", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[0].shiftIds = ["s2"];
    source.employees[0].activeFrom = "2026-12-14";
    source.employees[0].sourceSchedule = { report: "FPRE136", code: "305", description: "Horário atual",
      weekday: "07:00-11:00", saturday: "12:00-16:00" };
    source.assignments = [
      { employeeId: "e1", date: "2026-12-12", kind: "WORK", shiftId: "s2" },
      { employeeId: "e1", date: "2026-12-14", kind: "WORK", shiftId: "s2" },
      { employeeId: "e1", date: "2026-12-19", kind: "OFF" },
      { employeeId: "e1", date: "2026-12-25", kind: "HOLIDAY" },
    ];
    state.validator.mockResolvedValue([{ markings: "07:00 11:00 00:00 00:00", code: 305 }]);
    const command = request();
    command.members[0].localShiftId = "s2";
    const response = await POST(http(command));
    expect(response.status).toBe(201);
    const manifest = confirmManifest(await response.json(), command);
    expect(manifest).toMatchObject({ unchanged: [{ employeeId: "e1", registration: "0007", code: "0305" }],
      omissions: [], rows: [{ employeeId: "e2", code: 1500, previous: { code: "0026" } }] });
    expect(await (await download(manifest.manifestId, "VINCULOS")).text()).toBe("7;1500\r\n");
  });

  it("does not assume that an unknown reference or conflicting marks under the same code are changes", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[0].sourceSchedule = undefined;
    if (source.employees[1].sourceSchedule) source.employees[1].sourceSchedule.code = "1500";
    const manifest = await createTurnoSelectionManifest(state.actor, request());
    expect(manifest).toMatchObject({ rows: [], unchanged: [], omissions: [
      { employeeId: "e1", reason: "PAYROLL_BASELINE_UNAVAILABLE" },
      { employeeId: "e2", reason: "PAYROLL_BASELINE_CONFLICT" },
    ] });
    expect((await download(manifest.manifestId, "VINCULOS", true)).status).toBe(409);
  });

  it("asks for a fresh preview if the payroll baseline changed even when the proposed link did not", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    const manifest = await createTurnoSelectionManifest(state.actor, request());
    if (source.employees[0].sourceSchedule) source.employees[0].sourceSchedule.code = "0027";
    const response = await download(manifest.manifestId, "VINCULOS");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "TURNO_MANIFEST_STALE" } });
  });

  it("uses a newer official payroll import rather than resending the older draft's transition", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    const command = request();
    const first = await createTurnoSelectionManifest(state.actor, command);
    state.workforce.mockResolvedValue({ revision: 2, snapshot: { version: 1, catalogs: [{ branchCode: "01", shifts: source.shifts }], absences: [],
      people: [{ branchCode: "01", dismissedFrom: null, employee: { ...source.employees[0], sourceSchedule: {
        report: "FPRE136", code: "1500", description: "Nova importação da folha",
        weekday: "08:00-12:00 / 13:00-17:00", saturday: "00:00-00:00",
      } } }],
    } });
    expect((await download(first.manifestId, "VINCULOS")).status).toBe(409);
    const updated = await createTurnoSelectionManifest(state.actor, command);
    expect(updated).toMatchObject({ unchanged: [{ employeeId: "e1", code: "1500" }], rows: [{ employeeId: "e2" }], omissions: [] });
  });

  it("includes a changed partial code only in links, a new 08:24 in both files, and no unchanged link", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.shifts[1].segments = [{ start: 780, end: 1140, kind: "WORK" }];
    source.shifts.push({ id: "s3", name: "08:24", segments: [
      { start: 420, end: 660, kind: "WORK" }, { start: 660, end: 780, kind: "BREAK" }, { start: 780, end: 1044, kind: "WORK" },
    ] });
    source.employees[0].shiftIds = ["s2"];
    source.employees[0].sourceSchedule = { report: "FPRE136", code: "0993", description: "Parcial anterior",
      weekday: "07:00-13:00", saturday: "00:00-00:00" };
    source.employees[0].manualShiftOverrides = [{ shiftId: "s2", catalogCode: 3, markings: ["13:00", "19:00", "00:00", "00:00"],
      effectiveFrom: "2026-12-14", effectiveUntil: "2026-12-31" }];
    source.employees[1].shiftIds = ["s3"];
    source.employees[2].sourceSchedule = { report: "FPRE136", code: "1500", description: "Sem troca",
      weekday: "08:00-12:00 / 13:00-17:00", saturday: "00:00-00:00" };
    source.assignments = [
      { employeeId: "e1", date: "2026-12-14", kind: "WORK", shiftId: "s2" },
      { employeeId: "e2", date: "2026-12-14", kind: "WORK", shiftId: "s3" },
      { employeeId: "e3", date: "2026-12-14", kind: "WORK", shiftId: "s1" },
    ];
    mockCatalogRows([...rows, { code: 1503, firstIn: 420, firstOut: 660, secondIn: 780, secondOut: 1044, archivedAt: null }]);
    state.validator.mockResolvedValue([{ markings: "13:00 19:00 00:00 00:00", code: 3 }]);
    const command = request();
    command.members[0].localShiftId = "s2";
    command.members[1].localShiftId = "s3";
    command.members.push({ workspaceId: "w1", employeeId: "e3", localShiftId: "s1" });
    const manifest = confirmManifest(await (await POST(http(command))).json(), command);
    expect(manifest).toMatchObject({ unchanged: [{ employeeId: "e3" }], omissions: [] });
    expect(await (await download(manifest.manifestId, "VINCULOS")).text()).toBe("0007;0003\r\n7;1503\r\n");
    expect(await (await download(manifest.manifestId, "CADASTRO")).text())
      .toBe("1503;07:00 11:00 13:00 17:24;07:00;11:00;13:00;17:24\r\n");
  });
  it.each([null, "2026-12-13"])("blocks a current official absence ending %s and keeps the returned employee's shared code", async endDate => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T16:00:00Z"));
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[2].shiftIds = ["s2"];
    source.assignments = [
      { employeeId: "e1", date: "2026-12-20", kind: "WORK", shiftId: "s1" },
      ...dateRange("2026-12-01", "2026-12-31").map(date => ({ employeeId: "e3", date, kind: "ABSENCE" as const })),
    ];
    const command = request();
    command.members.push({ workspaceId: "w1", employeeId: "e3", localShiftId: "s2" });
    const initial = await POST(http(command));
    expect(initial.status).toBe(201);
    const beforeOfficialAbsence = await initial.json();
    expect(beforeOfficialAbsence.rows.map((row: TurnoEmployeeExportLine) => row.employeeId)).toEqual(["e1", "e2"]);

    state.workforce.mockResolvedValue({ revision: 2, snapshot: { version: 1,
      people: source.employees.map(employee => ({ employee, branchCode: "01", dismissedFrom: null })),
      catalogs: [{ branchCode: "01", shifts: source.shifts }],
      absences: [
        { registration: "0007", startDate: "2026-12-13", endDate, source: "FPHI105" },
        { registration: "7", startDate: "2026-12-09", endDate: "2026-12-12", source: "MANUAL" },
      ],
    } });
    const stale = await download(beforeOfficialAbsence.manifestId, "VINCULOS", true);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "TURNO_MANIFEST_STALE" } });

    state.lifecycle = { sealedAt: null, firstIssuedAt: null };
    const response = await POST(http(command));
    expect(response.status).toBe(201);
    const manifest = confirmManifest(await response.json(), command);
    expect(manifest).toMatchObject({ rows: [{ employeeId: "e2", code: 1500 }],
      omissions: [{ employeeId: "e1", reason: "ABSENT", name: "Ana", role: "Atendente", branchCode: "01" },
        { employeeId: "e3", reason: "ABSENT", name: "Carla", role: "Atendente", branchCode: "01" }], blockers: [], catalogPreparation: true });
    const finalize = (acceptOmissions: boolean) => POST(http({ action: "FINALIZE_CODES", manifestId: manifest.manifestId, acceptOmissions, confirm: true }));
    const refused = await finalize(false);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "TURNO_EXPORT_OMISSIONS" } });
    const finalized = await finalize(true);
    expect(finalized.status).toBe(201);
    const reviewed = confirmManifest(await finalized.json(), command);
    expect(reviewed.selectionDigest).toBe(manifest.selectionDigest);
    expect((await download(reviewed.manifestId, "VINCULOS")).status).toBe(409);
    expect(await (await download(reviewed.manifestId, "VINCULOS", true)).text()).toBe("7;1500\r\n");
    expect(await (await download(reviewed.manifestId, "CADASTRO", true)).text()).toBe("1500;08:00 12:00 13:00 17:00;08:00;12:00;13:00;17:00\r\n");

    const used = { selectionVersion: 2, mode: "CATALOG", scope: "USED", year: 2026, month: 12, filters: filters(), sources: command.sources };
    const usedResponse = await POST(http({ ...used, codes: [1500] }));
    expect(usedResponse.status).toBe(201);
    expect(await usedResponse.json()).toMatchObject({ rows: [{ code: 1500 }], counts: { found: 1 } });
    expect((await POST(http({ ...used, codes: [1501] }))).status).toBe(400);
  });
  it("omits a payroll clock that is not the employee's confirmed reference and emits the other rows", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[0].shiftIds = ["s2"];
    const command = request();
    command.members[0].localShiftId = "s2";
    state.validator.mockResolvedValue([{ markings: "07:00 11:00 00:00 00:00", code: 1198 }]);
    const response = await POST(http(command));
    expect(response.status).toBe(201);
    const manifest = await response.json();
    expect(state.validator).toHaveBeenCalledWith(expect.objectContaining({
      where: { markings: { in: expect.arrayContaining(["07:00 11:00 00:00 00:00"]) } },
    }));
    expect(confirmManifest(manifest, command).omissions).toMatchObject([{ employeeId: "e1", reason: "ALREADY_IN_JOURNEY_VALIDATOR" }]);
    expect(await (await download(manifest.manifestId, "TXT1", true)).text()).toBe("7,08:00,12:00,13:00,17:00\r\n");
    state.validator.mockResolvedValue([]);
    expect((await download(manifest.manifestId, "TXT1", true)).status).toBe(409);
    const newManifest = await createTurnoSelectionManifest(state.actor, command);
    expect(newManifest.rows).toMatchObject([{ code: 1501 }, { code: 1500 }]);
  });
  it.each([
    { minutes: 240, horario: "07:00 11:00", shiftId: "s2", codeText: "1198" },
    { minutes: 360, horario: "07:00 13:00", shiftId: "s2", codeText: "0993", start: 420 },
    { minutes: 360, horario: "13:00 19:00 00:00 00:00", shiftId: "s2", codeText: "0003", start: 780 },
    { minutes: 420, horario: "07:00 11:00 12:00 15:00", shiftId: "s2", codeText: "0414" },
    { minutes: 440, horario: "07:00 11:00 12:00 15:20", shiftId: "s2", codeText: "1198" },
    { minutes: 480, horario: "07:00 11:00 12:00 16:00", shiftId: "s2", codeText: "1198" },
    { minutes: 504, horario: "07:00 11:00 12:00 16:24", shiftId: "s2", codeText: "0855" },
    { minutes: 540, horario: "07:00 11:00 12:00 17:00", shiftId: "s2", codeText: "0703" },
  ])("usa $codeText de $minutes minutos só no VÍNCULOS e reconfere antes de emitir", async ({ minutes, horario, shiftId, codeText, start }) => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    if (start !== undefined) source.shifts[1].segments = [{ start, end: start + minutes, kind: "WORK" }];
    else if (minutes > 240) source.shifts[1].segments.push({ start: 660, end: 720, kind: "BREAK" }, { start: 720, end: 720 + minutes - 240, kind: "WORK" });
    source.employees[0].shiftIds = [shiftId];
    const [a, b, c = "00:00", d = "00:00"] = horario.split(" ");
    source.employees[0].sourceSchedule = { report: "FPRE136", code: "1", description: "Origem sintética",
      weekday: `${a}-${b} / ${c}-${d}`, saturday: "00:00-00:00 / 00:00-00:00" };
    const command = request();
    command.members[0].localShiftId = shiftId;
    const normalized = [a, b, c, d].join(" ");
    mockCatalogRows(minutes === 504
      ? [...rows, { code: 1503, firstIn: 420, firstOut: 660, secondIn: 720, secondOut: 984, archivedAt: null }] : rows);
    if (minutes === 504) {
      source.employees[0].manualShiftOverrides = [{ shiftId, catalogCode: 1503, markings: [a, b, c, d],
        effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-31" }];
    }
    state.validator.mockResolvedValue([{ markings: normalized, code: Number(codeText) }]);
    const response = await POST(http(command));
    expect(response.status).toBe(201);
    const preview = confirmManifest(await response.json(), command);
    expect(preview).toMatchObject({
      rows: [{ registration: "0007", code: Number(codeText), fromValidator: true }, { registration: "7", code: 1500 }],
      omissions: [], counts: { includedEmployees: 2, includedCodes: 2, txt1Lines: 1, txt2Lines: 1 },
    });
    expect(await (await download(preview.manifestId, "VINCULOS")).text()).toBe(`0007;${codeText}\r\n7;1500\r\n`);
    expect(await (await download(preview.manifestId, "TXT1")).text()).toBe("7,08:00,12:00,13:00,17:00\r\n");
    for (const format of ["CADASTRO", "TXT2"]) {
      const result = await download(preview.manifestId, format);
      expect(result.status).toBe(200);
      expect(await result.text()).not.toContain(`${codeText}${format === "CADASTRO" ? ";" : ","}`);
    }
    if (minutes === 504) {
      expect(await (await download(preview.manifestId, "CADASTRO")).text()).not.toContain("1503;");
      expect(source.employees[0].manualShiftOverrides?.[0].catalogCode).toBe(1503);
    }
    state.validator.mockResolvedValue([{ markings: normalized, code: 1197 }]);
    expect((await download(preview.manifestId, "VINCULOS")).status).toBe(409);
  });
  it.each([
    { scope: "sem trabalho salvo", dates: [], weekday: "08:00-12:00", canLink: false },
    { scope: "em dia útil", dates: ["2026-12-14"], weekday: "08:00-12:00", canLink: false },
    { scope: "só no sábado", dates: ["2026-12-19"], weekday: "08:00-12:00", canLink: true },
    { scope: "em dia útil e no sábado", dates: ["2026-12-14", "2026-12-19"], weekday: "08:00-12:00", canLink: false },
    { scope: "quando ambos foram importados com a mesma marcação", dates: ["2026-12-14", "2026-12-19"], weekday: "07:00-11:00", canLink: true },
  ])("confere a origem do código da folha $scope", async ({ dates, weekday, canLink }) => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[0].shiftIds = ["s2"];
    source.employees[0].sourceSchedule = { report: "FPRE136", code: "1", description: "Origem sintética",
      weekday, saturday: "07:00-11:00 / 00:00-00:00" };
    source.assignments = dates.map(date => ({ employeeId: "e1", date, kind: "WORK", shiftId: "s2" }));
    const command = request();
    command.members[0].localShiftId = "s2";
    state.validator.mockResolvedValue([{ markings: "07:00 11:00 00:00 00:00", code: 993 }]);

    const manifest = await createTurnoSelectionManifest(state.actor, command);
    if (canLink) {
      expect(manifest.omissions).toEqual([]);
      expect(await (await download(manifest.manifestId, "VINCULOS")).text()).toBe("0007;0993\r\n7;1500\r\n");
    } else {
      expect(manifest.omissions).toMatchObject([{ employeeId: "e1", reason: "ALREADY_IN_JOURNEY_VALIDATOR" }]);
      expect((await download(manifest.manifestId, "VINCULOS")).status).toBe(409);
      expect(await (await download(manifest.manifestId, "VINCULOS", true)).text()).toBe("7;1500\r\n");
    }
  });
  it("emits a validator-only link without sealing or recording a first local catalog export", async () => {
    state.lifecycle = { sealedAt: null, firstIssuedAt: null };
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[0].shiftIds = ["s2"];
    source.employees[0].sourceSchedule = { report: "FPRE136", code: "1", description: "Origem sintética",
      weekday: "07:00-11:00", saturday: "00:00-00:00" };
    const command = request();
    command.members = [{ ...command.members[0], localShiftId: "s2" }];
    state.validator.mockResolvedValue([{ markings: "07:00 11:00 00:00 00:00", code: 1198 }]);
    const manifest = await createTurnoSelectionManifest(state.actor, command);
    expect(manifest).not.toHaveProperty("catalogPreparation");
    expect(await (await download(manifest.manifestId, "VINCULOS")).text()).toBe("0007;1198\r\n");
    expect((await download(manifest.manifestId, "CADASTRO")).status).toBe(409);
    const finalize = await POST(http({ action: "FINALIZE_CODES", manifestId: manifest.manifestId, confirm: true, acceptOmissions: false }));
    expect(await finalize.json()).toMatchObject({ error: { code: "TURNO_CATALOG_NOT_USED" } });
    expect(state.lifecycle).toEqual({ sealedAt: null, firstIssuedAt: null });
  });
  it("exports a confirmed partial swap by its validator code even with different imported marks", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    const person = source.employees[0];
    const marks = ["07:00", "11:00", "00:00", "00:00"] as const;
    person.shiftIds = ["s2"];
    person.sourceSchedule = { report: "FPRE136", code: "1", description: "Jornada de 4h",
      weekday: "08:00-12:00", saturday: "00:00-00:00" };
    source.assignments = [{ employeeId: "e1", date: "2026-12-14", kind: "WORK", shiftId: "s2" }];
    const command = request();
    command.members = [{ ...command.members[0], localShiftId: "s2" }];
    state.validator.mockResolvedValue([{ markings: "07:00 11:00 00:00 00:00", code: 1198 }]);
    const notLinked = await createTurnoSelectionManifest(state.actor, command);
    expect(notLinked.rows).toEqual([]);

    person.manualShiftOverrides = [{ shiftId: "s2", catalogCode: 1198, markings: marks, effectiveFrom: "2026-12-14", effectiveUntil: "2026-12-31" }];
    const linked = confirmManifest(await (await POST(http(command))).json(), command);
    expect(linked.rows).toMatchObject([{ code: 1198, fromValidator: true }]);
    expect(await (await download(linked.manifestId, "VINCULOS")).text()).toBe("0007;1198\r\n");
    state.validator.mockResolvedValue([{ markings: "07:00 11:00 00:00 00:00", code: 1197 }]);
    expect((await download(linked.manifestId, "VINCULOS")).status).toBe(409);
    const stale = await createTurnoSelectionManifest(state.actor, command);
    expect(stale.omissions).toMatchObject([{ reason: "VALIDATOR_CODE_CONFLICT" }]);
  });
  it.each(["USED", "ALL"] as const)("omits registered reduced catalog clocks in %s while preserving selected normal clocks", async scope => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[0].shiftIds = ["s2"];
    state.validator.mockResolvedValue([{ markings: "07:00 11:00 00:00 00:00", code: 1198 }]);
    const command: TurnoSelectionManifestRequest = { selectionVersion: 2, mode: "CATALOG", scope, year: 2026, month: 12,
      sources: scope === "USED" ? [{ workspaceId: "w1", revision: 1 }] : [], filters: filters(), codes: [1500, 1501] };
    const manifest = await createTurnoSelectionManifest(state.actor, command);
    expect(confirmManifest(manifest, command)).toMatchObject({
      rows: [{ code: 1500 }], omittedCatalogCodes: [1501], counts: { selected: 2, omitted: 1, includedCodes: 1 },
    });
    expect(await (await download(manifest.manifestId, "CADASTRO")).text()).toBe("1500;08:00 12:00 13:00 17:00;08:00;12:00;13:00;17:00\r\n");
    state.validator.mockResolvedValue([]);
    expect((await download(manifest.manifestId, "CADASTRO")).status).toBe(409);
  });
  it("seals only a checked used selection and emits no full catalog before the first real TXT", async () => {
    state.lifecycle = { sealedAt: null, firstIssuedAt: null };
    const allRequest = { selectionVersion: 2, mode: "CATALOG", scope: "ALL", year: 2026, month: 12, sources: [], filters: filters(), codes: [1500, 1501] };
    const fullResponse = await POST(http(allRequest));
    expect(fullResponse.status).toBe(201);
    const full = await fullResponse.json();
    expect(full.catalogPreparation).toBe(true);
    const finalize = (manifestId: string) => POST(http({ action: "FINALIZE_CODES", manifestId, acceptOmissions: false, confirm: true }));
    expect((await download(full.manifestId, "CADASTRO")).status).toBe(409);
    expect((await finalize(full.manifestId)).status).toBe(422);
    expect(state.lifecycle).toEqual({ sealedAt: null, firstIssuedAt: null });

    const preview = await (await POST(http(request()))).json();
    state.actor = { userId: "another-admin", tenantId: "other-company", admin: true };
    expect((await finalize(preview.manifestId)).status).toBe(404);
    state.actor = { userId: "admin", tenantId: "t", admin: true };
    const official = await finalize(preview.manifestId);
    expect(official.status).toBe(201);
    const authorized = await official.json();
    expect(authorized.selectionDigest).toBe(preview.selectionDigest);
    expect(authorized).not.toHaveProperty("catalogPreparation");
    expect(state.lifecycle.sealedAt).toBeInstanceOf(Date);
    expect(state.lifecycle.firstIssuedAt).toBeNull();
    const fullBeforeFirst = await download(full.manifestId, "CADASTRO");
    expect(fullBeforeFirst.status).toBe(409);
    expect(await fullBeforeFirst.json()).toMatchObject({ error: { code: "TURNO_INITIAL_USED_ONLY" } });
    const used = await download(authorized.manifestId, "CADASTRO");
    expect(used.status).toBe(200);
    expect(await used.text()).toBe("1500;08:00 12:00 13:00 17:00;08:00;12:00;13:00;17:00\r\n");
    expect(state.lifecycle.firstIssuedAt).toBeInstanceOf(Date);
    expect((await download(full.manifestId, "CADASTRO")).status).toBe(200);
  });

  it("does not fix the catalog if a temporary code changed since the reviewed preview", async () => {
    state.lifecycle = { sealedAt: null, firstIssuedAt: null };
    const preview = await (await POST(http(request()))).json();
    mockCatalogRows(rows.map(row => row.code === 1500 ? { ...row, code: 1600 } : row));
    const result = await POST(http({ action: "FINALIZE_CODES", manifestId: preview.manifestId, acceptOmissions: false, confirm: true }));
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ error: { code: "TURNO_MANIFEST_STALE" } });
    expect(state.lifecycle).toEqual({ sealedAt: null, firstIssuedAt: null });
    expect(state.manifests.size).toBe(1);
  });

  it("keeps the legacy v1 HTTP success DTO and omissions with real service and authorization", async () => {
    const response = await POST(http({ month: 12, year: 2026, selections: [{ workspaceId: "w1", revision: 1,
      employees: [{ employeeId: "e1", localShiftId: "s1" }] }] }));
    expect(response.status).toBe(201); expect(response.headers.get("cache-control")).toBe("private, no-store");
    const manifest = await response.json();
    expect(manifest).toEqual({ manifestId: "manifest-1", expiresAt: expect.any(String), month: 12, year: 2026, rowCount: 1,
      omissions: [{ workspaceId: "w1", employeeId: "e2", registration: "7", reason: "NO_REFERENCE" },
        { workspaceId: "w1", employeeId: "e3", registration: "AB07", reason: "NO_REFERENCE" }], formats: ["TXT1", "TXT2"] });
    expect(state.create).toHaveBeenCalledTimes(1); expect(state.manifests.size).toBe(1);
    expect((state.manifests.get(manifest.manifestId) as { payload: { version: number } }).payload.version).toBe(1);
  });
  it.each(["BLOCKED", "OPERATOR"] as const)("withholds a legacy v1 preview after account becomes %s during persistence without claiming rollback", async change => {
    const original = state.create.getMockImplementation();
    state.create.mockImplementationOnce(async args => {
      const result = await original?.(args);
      state.user.mockResolvedValue({ id: "admin", tenantId: "t", status: change === "BLOCKED" ? "BLOCKED" : "ACTIVE",
        role: change === "OPERATOR" ? "OPERATOR" : "ADMIN", securityVersion: 0 });
      return result;
    });
    const response = await POST(http({ month: 12, year: 2026, selections: [{ workspaceId: "w1", revision: 1,
      employees: [{ employeeId: "e1", localShiftId: "s1" }] }] }));
    expect(state.create).toHaveBeenCalledTimes(1); expect(state.manifests.size).toBe(1);
    expect((state.manifests.get("manifest-1") as { payload: { version: number } }).payload.version).toBe(1);
    expect(response.status).toBe(403); expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toBeNull();
    const body = await response.json(); expect(body).toMatchObject({ error: { code: "ESCALA_ACCESS_REQUIRED" } });
    expect(body).not.toHaveProperty("manifestId"); expect(body).not.toHaveProperty("omissions");
  });
  it("previews and downloads the same exact employee set, preserving registrations and unique TXT2 counts", async () => {
    const response = await POST(http(request())); expect(response.status).toBe(201);
    const manifest = await response.json();
    expect(manifest.counts).toMatchObject({ found: 3, selected: 2, includedEmployees: 2, includedCodes: 1, txt1Lines: 2, txt2Lines: 1, omitted: 0 });
    expect(manifest.omissions).toEqual([]); expect(manifest.rows.map((row: { registration: string }) => row.registration)).toEqual(["0007", "7"]);
    const txt1 = await download(manifest.manifestId); expect(txt1.status).toBe(200);
    expect(await txt1.text()).toBe("0007,08:00,12:00,13:00,17:00\r\n7,08:00,12:00,13:00,17:00\r\n");
    const txt2 = await download(manifest.manifestId, "TXT2"); expect(txt2.status).toBe(200);
    expect(await txt2.text()).toBe("1500,08:00 12:00 13:00 17:00,08:00,12:00,13:00,17:00\r\n");
    expect(txt2.headers.get("cache-control")).toBe("private, no-store");
    expect(state.create).toHaveBeenCalledTimes(1);
  });
  it("downloads both import files from the same confirmed selection across branches", async () => {
    const second = input("02");
    second.employees[0].registration = "003";
    second.employees[0].shiftIds = ["s2"];
    state.sources.set("w2", { input: second, revision: 1 });
    const value = request();
    value.sources.push({ workspaceId: "w2", revision: 1 });
    value.members.unshift({ workspaceId: "w2", employeeId: "e1", localShiftId: "s2" });
    const response = await POST(http(value));
    expect(response.status).toBe(201);
    const manifest = await response.json();
    expect(manifest.formats).toEqual(["TXT1", "TXT2", "CADASTRO", "VINCULOS"]);
    expect(manifest.rows.map((row: TurnoEmployeeExportLine) => [row.branchCode, row.registration])).toEqual([
      ["01", "0007"], ["01", "7"], ["02", "003"],
    ]);
    const first = await download(manifest.manifestId, "TXT1");
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("0007,08:00,12:00,13:00,17:00\r\n7,08:00,12:00,13:00,17:00\r\n003,07:00,11:00,00:00,00:00\r\n");
    const definitions = await download(manifest.manifestId, "CADASTRO");
    expect(definitions.status).toBe(200);
    expect(definitions.headers.get("content-disposition")).toContain("-CADASTRO.txt");
    expect(await definitions.text()).toBe("1500;08:00 12:00 13:00 17:00;08:00;12:00;13:00;17:00\r\n1501;07:00 11:00 00:00 00:00;07:00;11:00;00:00;00:00\r\n");
    const links = await download(manifest.manifestId, "VINCULOS");
    expect(links.status).toBe(200);
    expect(links.headers.get("content-disposition")).toContain("-VINCULOS.txt");
    expect(await links.text()).toBe("0007;1500\r\n7;1500\r\n003;1501\r\n");
    expect(state.create).toHaveBeenCalledTimes(1);
    state.user.mockResolvedValue({ id: "admin", tenantId: "t", status: "ACTIVE", role: "OPERATOR", securityVersion: 0 });
    for (const format of ["CADASTRO", "VINCULOS"]) {
      const denied = await download(manifest.manifestId, format);
      expect(denied.status).toBe(403);
      expect(denied.headers.get("content-disposition")).toBeNull();
    }
  });
  it("exports an individual clock from the previous-month half of a payroll cycle", async () => {
    const payroll = input();
    Object.assign(payroll, { startDate: "2027-01-21", endDate: "2027-02-20", visibleMonth: undefined, periodMode: "PAYROLL_21_20",
      scheduleWorkbookDates: ["2027-01-21", "2027-02-20"] });
    payroll.employees[0].activeUntil = "2027-01-21";
    payroll.employees[0].shiftIds = ["s1", "s2"];
    payroll.assignments = [{ employeeId: "e1", date: "2027-01-21", kind: "WORK", shiftId: "s2" }];
    state.sources.set("w1", { input: payroll, revision: 1 });
    const value = { ...request(), year: 2027, month: 2 };
    value.members = [{ workspaceId: "w1", employeeId: "e1", localShiftId: "s2" }];
    const preview = await POST(http(value));
    expect(preview.status).toBe(201);
    const manifest = await preview.json();
    expect(manifest.periodSuffix).toBe("-21-a-20");
    const response = await download(manifest.manifestId, "VINCULOS");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("turnos-2027-02-21-a-20-VINCULOS.txt");
    expect(await response.text()).toBe("0007;1501\r\n");
    expect((await POST(http({ ...value, month: 1 }))).status).toBe(409);
  });
  it("uses one permanent code for independent company origins without sharing plans or manifests", async () => {
    const second = input("02");
    second.employees[0].registration = "008";
    state.sources.set("w-company-b", { input: second, revision: 1, tenantId: "company-b" });
    const firstRequest = request();
    firstRequest.members = [firstRequest.members[0]];
    const firstResponse = await POST(http(firstRequest));
    expect(firstResponse.status).toBe(201);
    const first = await firstResponse.json();
    expect(first.rows).toMatchObject([{ workspaceId: "w1", registration: "0007", code: 1500 }]);
    expect(await (await download(first.manifestId, "VINCULOS")).text()).toBe("0007;1500\r\n");

    const foreignRequest = { ...firstRequest, sources: [{ workspaceId: "w-company-b", revision: 1 }],
      members: [{ workspaceId: "w-company-b", employeeId: "e1", localShiftId: "s1" }] };
    expect((await POST(http(foreignRequest))).status).toBe(404);
    expect(state.manifests.size).toBe(1);

    state.actor = { userId: "admin-b", tenantId: "company-b", admin: true };
    expect((await download(first.manifestId)).status).toBe(404);
    expect((await POST(http(firstRequest))).status).toBe(404);
    const secondResponse = await POST(http(foreignRequest));
    expect(secondResponse.status).toBe(201);
    const secondManifest = await secondResponse.json();
    expect(secondManifest.rows).toMatchObject([{ workspaceId: "w-company-b", registration: "008", code: 1500 }]);
    expect(await (await download(secondManifest.manifestId, "VINCULOS")).text()).toBe("008;1500\r\n");
    expect(state.catalog.mock.calls.every(([args]) => !args?.where || !("tenantId" in args.where))).toBe(true);
  });
  it("does not list archived codes as active, but keeps an already-linked archived code and rejects a mismatched one", async () => {
    mockCatalogRows([{ ...rows[0], archivedAt: new Date("2026-12-01") }, ...rows.slice(1)]);
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[0].manualShiftOverrides = [{ catalogCode: 1500, shiftId: "s1", markings: ["08:00", "12:00", "13:00", "17:00"],
      effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-31" }];
    const all = { selectionVersion: 2, mode: "CATALOG", scope: "ALL", year: 2026, month: 12, sources: [], filters: filters(), codes: [1500] };
    expect((await POST(http(all))).status).toBe(400);
    const visible = await POST(http({ ...all, codes: [1501] }));
    expect(visible.status).toBe(201);
    expect((await visible.json()).counts.found).toBe(2);
    const value = request();
    const linked = await createTurnoSelectionManifest(state.actor, value);
    expect(linked.rows).toMatchObject([{ code: 1500 }, { code: 1500 }]);
    state.renumbered.mockResolvedValueOnce([{ metadata: { previousCode: 1400 + 99, code: 1500,
      previousMarkings: ["08:00", "12:00", "13:00", "17:00"], markings: ["08:00", "12:00", "13:00", "17:00"] } }]);
    source.employees[0].manualShiftOverrides[0].catalogCode = 1499;
    state.validator.mockResolvedValue([]);
    expect((await createTurnoSelectionManifest(state.actor, value)).rows).toMatchObject([{ code: 1500 }, { code: 1500 }]);
    source.employees[0].manualShiftOverrides[0].catalogCode = 1502;
    const mismatched = await createTurnoSelectionManifest(state.actor, value);
    expect(mismatched.omissions).toMatchObject([{ employeeId: "e1", reason: "STALE_REFERENCE" }]);
    expect(mismatched.rows).toMatchObject([{ employeeId: "e2", code: 1500 }]);
  });
  it("blocks a delimiter in a registration only for the new link file", async () => {
    const source = state.sources.get("w1");
    if (!source) throw new Error("Missing synthetic workspace w1");
    const input = source.input as EscalaInput;
    input.employees[0].registration = "00;07";
    const response = await POST(http(request()));
    expect(response.status).toBe(201);
    const { manifestId } = await response.json();
    const result = await download(manifestId, "VINCULOS");
    expect(result.status).toBe(422);
    expect(await result.json()).toMatchObject({ error: { code: "TURNO_REGISTRATION_UNSUPPORTED" } });
    expect((await download(manifestId, "TXT1")).status).toBe(200);
  });
  it("omits Afastados from v2 preview, saved selection and both TXT downloads", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[1].sector = " Afástados ";
    source.employees[1].shiftIds = ["s2"];
    const value = request();
    value.members[1].localShiftId = "s2";
    value.filters.employeeKeys = value.members.map(({ workspaceId, employeeId }) => ({ workspaceId, employeeId }));
    value.filters.sectors = [{ workspaceId: "w1", value: "A" }, { workspaceId: "w1", value: "Afastados" }];
    const response = await POST(http(value));
    expect(response.status).toBe(201);
    const manifest = await response.json();
    expect(manifest.counts).toMatchObject({ found: 1, selected: 1, includedEmployees: 1, includedCodes: 1, omitted: 0 });
    expect(manifest.rows.map((row: { employeeId: string }) => row.employeeId)).toEqual(["e1"]);
    expect(manifest.context.members).toEqual([value.members[0]]);
    expect(manifest.context.filters.employeeKeys).toEqual([value.filters.employeeKeys[0]]);
    expect(manifest.context.filters.sectors).toEqual([value.filters.sectors[0]]);
    expect(state.manifests.get(manifest.manifestId)).toMatchObject({
      payload: { version: 2, request: manifest.context, selectionDigest: manifest.selectionDigest },
    });
    const txt1 = await download(manifest.manifestId);
    expect(txt1.status).toBe(200);
    expect(await txt1.text()).toBe("0007,08:00,12:00,13:00,17:00\r\n");
    const txt2 = await download(manifest.manifestId, "TXT2");
    expect(txt2.status).toBe(200);
    expect(await txt2.text()).toBe("1500,08:00 12:00 13:00 17:00,08:00,12:00,13:00,17:00\r\n");
  });
  it("checks explicit member IDs before removing administrative selections and blocks empty filters", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[1].sector = "Afastados";
    const value = request();
    const [worker, administrative] = value.members;
    const unknown = { ...worker, employeeId: "foreign" };
    await expect(createTurnoSelectionManifest(state.actor, { ...value, members: [administrative, unknown] }))
      .rejects.toMatchObject({ code: "TURNO_SELECTION_OUTSIDE_FILTER" });
    await expect(createTurnoSelectionManifest(state.actor, { ...value, members: [worker, administrative, administrative] }))
      .rejects.toMatchObject({ code: "TURNO_INVALID_SELECTION" });
    await expect(createTurnoSelectionManifest(state.actor, { ...value, members: [administrative] }))
      .rejects.toMatchObject({ code: "TURNO_EXPORT_EMPTY" });
    await expect(createTurnoSelectionManifest(state.actor, { ...value, filters: { ...value.filters,
      employeeKeys: [{ workspaceId: administrative.workspaceId, employeeId: administrative.employeeId }] } }))
      .rejects.toMatchObject({ code: "TURNO_SELECTION_OUTSIDE_FILTER" });
    await expect(createTurnoSelectionManifest(state.actor, { ...value, filters: { ...value.filters,
      sectors: [{ workspaceId: "w1", value: "Afastados" }] } }))
      .rejects.toMatchObject({ code: "TURNO_SELECTION_OUTSIDE_FILTER" });
    source.employees[1].id = worker.employeeId;
    const duplicateSource = await POST(http(value));
    expect(duplicateSource.status).toBe(400);
    expect(await duplicateSource.json()).toMatchObject({ error: { code: "ESCALA_INVALID_INPUT" } });
    expect(state.create).not.toHaveBeenCalled();
  });
  it("rejects downloads from a v2 manifest that included someone later excluded as Afastados", async () => {
    const manifest = await createTurnoSelectionManifest(state.actor, request());
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[1].sector = "Afastados";
    const response = await download(manifest.manifestId);
    expect(response.status).toBe(409);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: "TURNO_MANIFEST_STALE" } });
  });
  it("exports standalone catalog definitions without people and rejects TXT1", async () => {
    state.sources.clear();
    const response = await POST(http({ selectionVersion: 2, mode: "CATALOG", scope: "ALL", year: 2026, month: 12, sources: [], filters: filters(), codes: [1502, 1500] }));
    expect(response.status).toBe(201); const manifest = await response.json();
    expect(manifest.formats).toEqual(["TXT2", "CADASTRO"]); expect(manifest.counts).toMatchObject({ selected: 2, includedEmployees: 0, txt1Lines: 0, txt2Lines: 2 });
    expect((await download(manifest.manifestId)).status).toBe(400);
    expect((await download(manifest.manifestId, "VINCULOS")).status).toBe(400);
    const result = await download(manifest.manifestId, "TXT2"); expect(result.status).toBe(200);
    expect(await result.text()).toBe("1500,08:00 12:00 13:00 17:00,08:00,12:00,13:00,17:00\r\n1502,09:00 13:00 14:00 18:00,09:00,13:00,14:00,18:00\r\n");
    state.count.mockResolvedValue(4);
    expect((await download(manifest.manifestId, "TXT2")).status).toBe(200);
  });
  it("requires actual usage for USED and never substitutes the full catalog or unrelated employee", async () => {
    const value: Extract<TurnoSelectionManifestRequest, { mode: "CATALOG" }> = { selectionVersion: 2, mode: "CATALOG", scope: "USED", year: 2026, month: 12,
      sources: [{ workspaceId: "w1", revision: 1 }], filters: filters(), codes: [1502] };
    await expect(createTurnoSelectionManifest(state.actor, value)).rejects.toMatchObject({ code: "TURNO_SELECTION_OUTSIDE_FILTER" });
    value.codes = [1500];
    value.filters = { ...filters(), employeeKeys: [{ workspaceId: "w1", employeeId: "e1" }] };
    expect((await createTurnoSelectionManifest(state.actor, value)).rows).toHaveLength(1);
    expect((await POST(http({ ...value, codes: [] }))).status).toBe(400);
  });
  it("does not count a shift referenced only by Afastados as USED", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[1].sector = "Afastados";
    source.employees[1].shiftIds = ["s2"];
    const value: Extract<TurnoSelectionManifestRequest, { mode: "CATALOG" }> = { selectionVersion: 2, mode: "CATALOG", scope: "USED",
      year: 2026, month: 12, sources: [{ workspaceId: "w1", revision: 1 }], filters: filters(), codes: [1501] };
    await expect(createTurnoSelectionManifest(state.actor, value)).rejects.toMatchObject({ code: "TURNO_SELECTION_OUTSIDE_FILTER" });
    const manifest = await createTurnoSelectionManifest(state.actor, { ...value, codes: [1500] });
    expect(manifest.counts).toMatchObject({ found: 1, selected: 1, txt2Lines: 1 });
    expect(manifest.rows).toMatchObject([{ code: 1500 }]);
  });
  it("previews the imported dates without evaluating a historic clock or a former employee", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.scheduleWorkbookDates = ["2026-12-13", "2026-12-14"];
    source.employees[0].manualShiftOverrides = [{
      catalogCode: 1502, shiftId: "s1", markings: ["08:00", "12:00", "13:00", "17:00"],
      effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-12",
    }];
    source.employees[1].activeUntil = "2026-12-12";
    source.employees[2].activeFrom = "2026-12-15";
    source.assignments = [{ employeeId: "e1", date: "2026-12-13", kind: "WORK", shiftId: "s1" }];
    const command = request();
    command.members = [command.members[0]];
    const response = await POST(http(command));
    expect(response.status).toBe(201);
    const manifest = await response.json();
    expect(manifest.rows).toMatchObject([{ employeeId: "e1", code: 1500 }]);
    expect(manifest.omissions).toEqual([]);
  });

  it("uses the inferred civil month of an older source that starts in November", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    delete source.visibleMonth;

    const response = await POST(http(request()));
    expect(response.status).toBe(201);
    const manifest = await response.json();
    expect(manifest.rows).toHaveLength(2);
    expect((await download(manifest.manifestId, "VINCULOS")).status).toBe(200);
  });

  it("keeps only the chosen month's days in a weekly source that crosses into January", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    delete source.visibleMonth;
    source.startDate = "2026-12-28";
    source.employees[0].shiftIds = ["s1", "s2"];
    source.assignments = [
      { employeeId: "e1", date: "2026-12-29", kind: "WORK", shiftId: "s1" },
      { employeeId: "e1", date: "2027-01-02", kind: "WORK", shiftId: "s2" },
    ];
    const value = request();
    value.members = [value.members[0]];

    const response = await POST(http(value));
    expect(response.status).toBe(201);
    const manifest = await response.json();
    expect(manifest.rows).toMatchObject([{ employeeId: "e1", code: 1500 }]);
    expect(await (await download(manifest.manifestId, "VINCULOS")).text()).toBe("0007;1500\r\n");
    value.members[0].localShiftId = "s2";
    expect((await POST(http(value))).status).toBe(400);
  });
  it("keeps registration filters textual, diagnoses missing code, and invalidates the accepted omission after SYNC", async () => {
    const value = request(); value.members = [value.members[0]]; value.filters.registrations = ["7"];
    await expect(createTurnoSelectionManifest(state.actor, value)).rejects.toMatchObject({ status: 400 });
    value.filters.registrations = ["0007"]; state.catalog.mockResolvedValue([]);
    const manifest = await createTurnoSelectionManifest(state.actor, value);
    expect(manifest.omissions).toMatchObject([{ employeeId: "e1", reason: "CATALOG_REQUIRED" }]);
    state.catalog.mockResolvedValue([rows[0]]);
    expect((await download(manifest.manifestId, "TXT1", true)).status).toBe(409);
  });
  it("requires one explicitly chosen variant belonging to the same catalog filter", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput; source.employees[0].shiftIds.push("s2");
    const value = request(); value.members = [{ workspaceId: "w1", employeeId: "e1", localShiftId: "s2" }]; value.filters.catalogCodes = [1500];
    await expect(createTurnoSelectionManifest(state.actor, value)).rejects.toMatchObject({ status: 400 });
    value.filters.catalogCodes = [1501];
    const manifest = await createTurnoSelectionManifest(state.actor, value); expect(manifest.rows).toMatchObject([{ code: 1501, localShiftId: "s2" }]);
    expect(await (await download(manifest.manifestId)).text()).toBe("0007,07:00,11:00,00:00,00:00\r\n");
  });
  it("intersects all five filters on the same relationship in both modes, preserving sector identity", async () => {
    state.sources.set("w2", { input: input("02"), revision: 1 });
    const base = request(); base.sources.push({ workspaceId: "w2", revision: 1 }); base.members = [base.members[0]];
    base.filters = { branchCodes: ["001"], employeeKeys: [{ workspaceId: "w1", employeeId: "e1" }], sectors: [{ workspaceId: "w1", value: "A" }, { workspaceId: "w1", value: "B" }], catalogCodes: [1500], registrations: ["0007"] };
    expect((await createTurnoSelectionManifest(state.actor, base)).counts.found).toBe(1);
    const used: Extract<TurnoSelectionManifestRequest, { mode: "CATALOG" }> = { selectionVersion: 2, year: base.year, month: base.month,
      sources: base.sources, filters: base.filters, mode: "CATALOG", scope: "USED", codes: [1500] };
    expect((await createTurnoSelectionManifest(state.actor, used)).counts.txt2Lines).toBe(1);
    base.filters.sectors = [{ workspaceId: "w1", value: "B" }]; used.filters = base.filters;
    await expect(createTurnoSelectionManifest(state.actor, base)).rejects.toMatchObject({ code: "TURNO_SELECTION_OUTSIDE_FILTER" });
    await expect(createTurnoSelectionManifest(state.actor, used)).rejects.toMatchObject({ code: "TURNO_SELECTION_OUTSIDE_FILTER" });
    base.filters.sectors = [{ workspaceId: "w2", value: "A" }];
    await expect(createTurnoSelectionManifest(state.actor, base)).rejects.toMatchObject({ status: 400 });
  });
  it("blocks all formats when a duplicate registration spans changed and unchanged rows", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.employees[0].sourceSchedule = { report: "FPRE136", code: "1500", description: "Sem troca",
      weekday: "08:00-12:00 / 13:00-17:00", saturday: "00:00-00:00" };
    state.sources.set("w2", { input: input("02"), revision: 1 });
    const value = request(); value.sources.push({ workspaceId: "w2", revision: 1 });
    value.members.push({ workspaceId: "w2", employeeId: "e1", localShiftId: "s1" });
    const manifest = await createTurnoSelectionManifest(state.actor, value);
    expect(confirmManifest(manifest, value)).toMatchObject({ rows: [{ workspaceId: "w1", employeeId: "e2" }], unchanged: [],
      blockers: [{ reason: "DUPLICATE_REGISTRATION", members: [
        { workspaceId: "w1", employeeId: "e1" }, { workspaceId: "w2", employeeId: "e1" },
      ] }], omissions: [
        { workspaceId: "w1", employeeId: "e1", reason: "DUPLICATE_REGISTRATION" },
        { workspaceId: "w2", employeeId: "e1", reason: "DUPLICATE_REGISTRATION" },
      ] });
    for (const format of ["CADASTRO", "VINCULOS", "TXT1", "TXT2"]) {
      const response = await download(manifest.manifestId, format, true);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "TURNO_EXPORT_BLOCKED" } });
    }
  });
  it("requires explicit variants, preserves excluded TIMED people, and never omits unselected people", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput; source.employees[0].shiftIds.push("s2"); source.employees[1].planningEnabled = false;
    const value = request(); value.members[0].localShiftId = null;
    const manifest = await createTurnoSelectionManifest(state.actor, value);
    expect(manifest.omissions).toMatchObject([{ employeeId: "e1", reason: "AMBIGUOUS_REFERENCE" }]);
    expect(manifest.counts).toMatchObject({ selected: 2, includedEmployees: 1, omitted: 1 });
    expect((await download(manifest.manifestId)).status).toBe(409);
    const accepted = await download(manifest.manifestId, "TXT1", true); expect(accepted.status).toBe(200); expect(await accepted.text()).toBe("7,08:00,12:00,13:00,17:00\r\n");
  });
  it("does not export one clock as if it covered two different worked clocks", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.assignments = [
      { employeeId: "e1", date: "2026-12-14", kind: "WORK", shiftId: "s1" },
      { employeeId: "e1", date: "2026-12-15", kind: "WORK", shiftId: "s2" },
    ];
    const command = request();
    const response = await POST(http(command));
    expect(response.status).toBe(201);
    const manifest = confirmManifest(await response.json(), command);
    expect(manifest.omissions).toMatchObject([{ employeeId: "e1", reason: "DIVERGENT_WORK_CLOCKS" }]);
    expect(manifest.rows).toMatchObject([{ registration: "7", code: 1500 }]);
    expect((await download(manifest.manifestId, "VINCULOS")).status).toBe(409);
    const partial = await download(manifest.manifestId, "VINCULOS", true);
    expect(partial.status).toBe(200);
    expect(await partial.text()).toBe("7;1500\r\n");
  });
  it("allows two local references with identical worked markings and reuses the single code", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.shifts.push({ ...source.shifts[0], id: "alias", name: "Mesmo relógio" });
    source.assignments = [
      { employeeId: "e1", date: "2026-12-14", kind: "WORK", shiftId: "s1" },
      { employeeId: "e1", date: "2026-12-15", kind: "WORK", shiftId: "alias" },
    ];
    const manifest = await createTurnoSelectionManifest(state.actor, request());
    expect(manifest.omissions).toEqual([]);
    expect(manifest.rows).toMatchObject([{ registration: "0007", code: 1500 }, { registration: "7", code: 1500 }]);
  });
  it("routes an exact FPRE136 six-hour reference to partial-journey review, not shift creation", async () => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    source.shifts[0].segments = [{ start: 480, end: 840, kind: "WORK" }];
    source.employees[0].sourceSchedule = { report: "FPRE136", code: "1", description: "Jornada parcial",
      weekday: "08:00-14:00 / 00:00-00:00", saturday: "00:00-00:00 / 00:00-00:00" };
    const command = request();
    command.members = [command.members[0]];
    const manifest = confirmManifest(await (await POST(http(command))).json(), command);
    expect(manifest.rows).toEqual([]);
    expect(manifest.omissions).toMatchObject([{ employeeId: "e1", reason: "REDUCED_CLOCK_REVIEW" }]);
    state.validator.mockResolvedValue([{ markings: "08:00 14:00 00:00 00:00", code: 1198 }]);
    const registered = await createTurnoSelectionManifest(state.actor, command);
    expect(registered.rows).toMatchObject([{ employeeId: "e1", code: 1198, fromValidator: true }]);
  });
  it("rejects stale sources, foreign members, references outside filters and empty selections", async () => {
    for (const value of [{ ...request(), sources: [{ workspaceId: "w1", revision: 2 }] }, { ...request(), members: [{ workspaceId: "foreign", employeeId: "e1", localShiftId: "s1" }] },
      { ...request(), members: [] }, { ...request(), members: [{ workspaceId: "w1", employeeId: "e1", localShiftId: "s2" }] }]) {
      expect((await POST(http(value))).status).toBeGreaterThanOrEqual(400);
    }
    expect(state.create).not.toHaveBeenCalled();
  });
  it("revalidates revision, complete preview, expiry and ownership at download", async () => {
    const manifest = await createTurnoSelectionManifest(state.actor, request());
    const source = state.sources.get("w1"); if (!source) throw new Error("fixture"); source.revision = 2;
    expect((await download(manifest.manifestId)).status).toBe(409); source.revision = 1;
    (source.input as EscalaInput).employees[0].shiftIds.push("s2"); expect((await download(manifest.manifestId)).status).toBe(409);
    (source.input as EscalaInput).employees[0].shiftIds.pop();
    const stored = state.manifests.get(manifest.manifestId) as { expiresAt: Date }; stored.expiresAt = new Date(0);
    expect((await download(manifest.manifestId)).status).toBe(404); stored.expiresAt = new Date(Date.now() + 10000);
    state.actor = { userId: "other", tenantId: "t", admin: true }; expect((await download(manifest.manifestId)).status).toBe(404);
  });
  it("withholds a rebuilt file after late revocation", async () => {
    const manifest = await createTurnoSelectionManifest(state.actor, request());
    const original = state.catalog.getMockImplementation();
    state.catalog.mockImplementationOnce(async args => { state.user.mockResolvedValue({ id: "admin", tenantId: "t", status: "BLOCKED", role: "ADMIN", securityVersion: 1 }); return original?.(args); });
    const response = await download(manifest.manifestId); expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toContain("json"); expect(response.headers.get("content-disposition")).toBeNull();
  });
  it("rejects an operational account before loading sources or catalog", async () => {
    state.actor = { userId: "operator", tenantId: "t", admin: false };
    state.user.mockResolvedValue({ id: "operator", tenantId: "t", status: "ACTIVE", role: "OPERATOR", securityVersion: 0 });
    const response = await POST(http(request())); expect(response.status).toBe(403);
    expect(state.workspace).not.toHaveBeenCalled(); expect(state.catalog).not.toHaveBeenCalled(); expect(state.create).not.toHaveBeenCalled();
  });
  it("withholds a manifest after late revocation while persisting its frozen payload", async () => {
    const original = state.create.getMockImplementation();
    state.create.mockImplementationOnce(async args => { const result = await original?.(args);
      state.user.mockResolvedValue({ id: "admin", tenantId: "t", status: "BLOCKED", role: "ADMIN", securityVersion: 1 }); return result; });
    const response = await POST(http(request())); expect(response.status).toBe(403);
    expect(response.headers.get("content-disposition")).toBeNull();
  });
  it.each(["OVERNIGHT", "PAID_BREAK", "TOO_MANY_PERIODS"])("does not flatten %s references", async reason => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    if (reason === "OVERNIGHT") source.shifts[0].segments = [{ start: 1320, end: 1560, kind: "WORK" }];
    else if (reason === "PAID_BREAK") source.shifts[0].segments[1].kind = "PAID_BREAK";
    else if (reason === "TOO_MANY_PERIODS") {
      source.shifts[0].segments = [
        { start: 420, end: 480, kind: "WORK" },
        { start: 480, end: 540, kind: "BREAK" },
        { start: 540, end: 600, kind: "WORK" },
        { start: 600, end: 660, kind: "BREAK" },
        { start: 660, end: 720, kind: "WORK" },
      ];
    }
    const value = request(); value.members = [value.members[0]];
    const manifest = await createTurnoSelectionManifest(state.actor, value);
    expect(manifest.omissions[0].reason).toBe(reason); expect(manifest.rows).toEqual([]);
    expect((await download(manifest.manifestId, "TXT1", true)).status).toBe(409);
  });
  it.each(["REGISTRATION_MISSING", "PARTIAL", "STALE_REFERENCE"])("fails closed on a source rejected by the canonical schema: %s", async reason => {
    const source = state.sources.get("w1")?.input as EscalaInput;
    if (reason === "REGISTRATION_MISSING") source.employees[0].registration = "";
    else if (reason === "PARTIAL") source.shifts[0].segments = [{ start: 480, end: 720, kind: "BREAK" }];
    else source.shifts = source.shifts.filter(shift => shift.id !== "s1");
    const response = await POST(http(request())); expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_INVALID_INPUT" } });
    expect(state.create).not.toHaveBeenCalled();
  });
  it("checks a supplied digest and does not treat it as permission", async () => {
    await expect(downloadTurnoSelection(state.actor, { version: 2, request: request(), selectionDigest: "0".repeat(64) }, "TXT1", true)).rejects.toMatchObject({ code: "TURNO_MANIFEST_STALE" });
  });
});
