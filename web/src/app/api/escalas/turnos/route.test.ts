import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import type { AppSession } from "@/auth";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { EscalaError } from "@/lib/escalas/access/access";
import { escalaInputSchema } from "@/lib/escalas/schema";
import type { EscalaInput } from "@/lib/escalas/types";
import { DELETE, GET, PATCH, POST } from "./route";

const hoisted = vi.hoisted(() => ({
  session: null as AppSession | null,
  guard: vi.fn(),
  branches: vi.fn(),
  capability: vi.fn(),
  rate: vi.fn(),
  list: vi.fn(),
  sync: vi.fn(),
  create: vi.fn(),
  createClock: vi.fn(),
  archive: vi.fn(),
  preview: vi.fn(),
  apply: vi.fn(),
  current: vi.fn(),
  saveDraft: vi.fn(),
  activeClock: vi.fn(),
  previewMaintenance: vi.fn(),
  applyMaintenance: vi.fn(),
  seal: vi.fn(),
  registry: vi.fn(),
  deleteEntry: vi.fn(),
  updateEntry: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: hoisted.guard }));
vi.mock("@/lib/escalas/access/access", async original => ({
  ...(await original<typeof import("@/lib/escalas/access/access")>()),
  allowedBranches: hoisted.branches,
  requireEscalaCapability: hoisted.capability,
}));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: hoisted.rate }));
vi.mock("@/lib/escalas/shift-catalog/catalog", () => ({
  listTurnoCatalog: hoisted.list,
  syncTurnoCatalog: hoisted.sync,
  createTurnoCatalogEntry: hoisted.create,
  setTurnoCatalogArchived: hoisted.archive,
  getActiveTurnoCatalogEntry: hoisted.activeClock,
  findTurnoCatalogCode: async () => null,
  lockGlobalTurnoCatalog: async () => undefined,
}));
vi.mock("@/lib/escalas/workspace/service", () => ({
  getEscala: hoisted.current,
  parseEscalaInput: (input: EscalaInput) => escalaInputSchema.parse(input),
  saveEscala: hoisted.saveDraft,
}));
vi.mock("@/lib/escalas/shift-catalog/catalog-edit", () => ({
  listShiftRegistry: hoisted.registry,
  deleteTurnoCatalogEntry: hoisted.deleteEntry,
  updateTurnoCatalogEntry: hoisted.updateEntry,
}));
vi.mock("@/lib/escalas/shift-catalog/catalog-for-clock", () => ({ createTurnoCatalogEntryForClock: hoisted.createClock }));
vi.mock("@/lib/escalas/shift-catalog/swap", () => ({ previewTurnoSwap: hoisted.preview, applyTurnoSwap: hoisted.apply }));
vi.mock("@/lib/escalas/shift-catalog/catalog-maintenance", () => ({
  previewCatalogMaintenance: hoisted.previewMaintenance,
  applyCatalogMaintenance: hoisted.applyMaintenance,
  getTurnoCatalogSeal: hoisted.seal,
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
const models = dbFake.models;
const mocks = Object.assign(hoisted, {
  sourceCodes: models.CodigoJornada.all,
  ownCodes: models.EscalaPayrollShiftReference.all,
  normalCodes: models.GlobalShiftCatalogEntry.all,
  createPayroll: models.EscalaPayrollShiftReference.createAndCount,
  payrollAudit: models.AuditLog.create,
  latestPayrollAudit: models.AuditLog.first,
  lockTable: dbFake.execute,
});

const actor = { userId: "u1", tenantId: "t1", admin: true };
const post = (body: unknown, origin = "http://localhost") =>
  new Request("http://localhost/api/escalas/turnos", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  mocks.session = { user: { id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" }, expires: "2099" };
  mocks.guard.mockResolvedValue({ ok: true, actor });
  mocks.branches.mockResolvedValue(null);
  mocks.capability.mockResolvedValue(undefined);
  mocks.rate.mockResolvedValue(null);
  mocks.list.mockResolvedValue({
    entries: [{ code: 1500, markings: ["08:00", "12:00", "14:00", "18:24"], name: "08:00 12:00 14:00 18:24" }],
    nextCursor: null,
    pageSize: 30,
  });
  mocks.sync.mockResolvedValue({ entries: [], createdCount: 1, unchangedCount: 0 });
  mocks.preview.mockResolvedValue({
    previewId: "a".repeat(64),
    workspaceId: "w1",
    expectedRevision: 3,
    employeeId: "e1",
    registration: "0001",
    target: { code: 1500, markings: ["08:00", "12:00", "14:00", "18:24"], name: "08:00 12:00 14:00 18:24" },
    affected: [],
    preserved: [],
    validationIssues: [],
    validationLevel: "FULL_SCHEDULE",
    canApply: true,
  });
  mocks.apply.mockResolvedValue({ id: "w1", revision: 4, status: "DRAFT" });
  mocks.seal.mockResolvedValue(null);
  mocks.sourceCodes.mockResolvedValue([]);
  mocks.ownCodes.mockResolvedValue([]);
  mocks.normalCodes.mockResolvedValue([]);
  mocks.createPayroll.mockResolvedValue(2);
  mocks.latestPayrollAudit.mockResolvedValue(null);
});

describe("/api/escalas/turnos", () => {
  it("a administração pré-visualiza e copia referências sem editar a origem ou reaproveitar prévia vencida", async () => {
    mocks.sourceCodes.mockResolvedValue([{ codigo: "0993", horariosNormalizado: "07:00 13:00" }]);
    const supplements = [{ code: "0003", markings: "13:00 19:00" }];
    const before = await POST(post({ action: "PREVIEW_PAYROLL_REFERENCES", supplements }));
    expect(before.status).toBe(200);
    const preview = await before.json();
    expect(preview).toMatchObject({
      existing: 0,
      rejected: [],
      additions: [
        { code: 3, source: "ADMIN_CONFIRMED", markings: "13:00 19:00 00:00 00:00" },
        { code: 993, source: "VALIDATOR_COPY", markings: "07:00 13:00 00:00 00:00" },
      ],
    });
    expect(mocks.createPayroll).not.toHaveBeenCalled();
    const apply = { action: "APPLY_PAYROLL_REFERENCES", previewId: preview.previewId, confirm: true, supplements };
    const stale = await POST(post({ ...apply, supplements: [{ code: "0003", markings: "12:00 18:00" }] }));
    expect(stale.status).toBe(409);
    expect(mocks.createPayroll).not.toHaveBeenCalled();
    const result = await POST(post(apply));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ copied: 2, skipped: 0 });
    expect(mocks.createPayroll).toHaveBeenCalledExactlyOnceWith({ data: preview.additions });
    expect(mocks.payrollAudit).toHaveBeenCalledOnce();
  });

  it.each(["PREVIEW_PAYROLL_REFERENCES", "APPLY_PAYROLL_REFERENCES"])("impede operação nominal em %s antes da leitura da origem", async action => {
    mocks.guard.mockResolvedValueOnce({ ok: true, actor: { tenantId: "t1", userId: null, admin: false } });
    const response = await POST(post(action.startsWith("APPLY") ? { action, previewId: "a".repeat(64), confirm: true } : { action }));
    expect(response.status).toBe(403);
    expect(mocks.sourceCodes).not.toHaveBeenCalled();
  });

  it("aceita prévia e cadastro manual sem o Validador disponível", async () => {
    mocks.sourceCodes.mockRejectedValue(new Error("Validador indisponível"));
    mocks.createPayroll.mockResolvedValueOnce(1);
    const fields = { includeValidator: false, supplements: [{ code: "0003", markings: "13:00 19:00" }] };
    const first = await POST(post({ ...fields, action: "PREVIEW_PAYROLL_REFERENCES" }));
    expect(first.status).toBe(200);
    const preview = await first.json();
    const result = await POST(post({ ...fields, action: "APPLY_PAYROLL_REFERENCES", confirm: true, previewId: preview.previewId }));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ copied: 1, skipped: 0 });
    expect(mocks.sourceCodes).not.toHaveBeenCalled();
    expect(mocks.lockTable.mock.calls.map(([statement]) => statement.sql).join(" ")).not.toContain("CodigoJornada");
  });
  it("copia 1299, 1300 e 1499 do FPRE113 e confirma 1500 pelo horário exato", async () => {
    mocks.normalCodes.mockResolvedValue([
      { code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 },
      { code: 1501, firstIn: 420, firstOut: 780, secondIn: 0, secondOut: 0 },
    ]);
    mocks.createPayroll.mockResolvedValueOnce(3);
    const fpre113 = "FPRE113\r\nCódigo;Horários\r\n1299;06:00 12:00\r\n1300;13:00 19:00\r\n1499;07:00 13:00\r\n1500;08:00 12:00 13:00 17:00\r\n";
    const before = await POST(post({ action: "PREVIEW_PAYROLL_REFERENCES", fpre113 }));
    expect(before.status).toBe(200);
    const preview = await before.json();
    expect(preview).toMatchObject({
      rejected: [],
      confirmedEscalaCodes: [1500],
      additions: [
        { code: 1299, source: "FPRE113", linkOnly: false },
        { code: 1300, source: "FPRE113", linkOnly: false },
        { code: 1499, source: "FPRE113", linkOnly: true },
      ],
    });
    expect(mocks.createPayroll).not.toHaveBeenCalled();
    expect(mocks.sourceCodes).not.toHaveBeenCalled();
    const response = await POST(post({ action: "APPLY_PAYROLL_REFERENCES", fpre113, previewId: preview.previewId, confirm: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ copied: 3, skipped: 0, confirmed: 1 });
    expect(mocks.createPayroll).toHaveBeenCalledExactlyOnceWith({ data: preview.additions });
    expect(mocks.payrollAudit).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        entity: "EscalaFpre113Confirmation",
        metadata: expect.objectContaining({ tenantId: "t1", confirmedCodes: [1500], confirmedMarkings: { "1500": "08:00 12:00 13:00 17:00" } }),
      }),
    });
  });
  it("aproveita as linhas válidas do FPRE113 e deixa de fora as divergentes", async () => {
    mocks.normalCodes.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }]);
    mocks.createPayroll.mockResolvedValueOnce(1);
    const fpre113 = "Código;Entrada 1;Saída 1;Entrada 2;Saída 2\n1499;06:00;12:00;;\n1500;08:00;12:00;13:00;18:00\n1501;06:00;12:00;;";
    const before = await POST(post({ action: "PREVIEW_PAYROLL_REFERENCES", fpre113 }));
    expect(before.status).toBe(200);
    const preview = await before.json();
    expect(preview).toMatchObject({
      confirmedEscalaCodes: [],
      additions: [{ code: 1499, source: "FPRE113" }],
      rejected: [
        { code: "1500", reason: "CODE_CONFLICT" },
        { code: "1501", reason: "ESCALAS_CODE_UNKNOWN" },
      ],
    });
    const response = await POST(post({ action: "APPLY_PAYROLL_REFERENCES", fpre113, previewId: preview.previewId, confirm: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ copied: 1, skipped: 2, confirmed: 0 });
    expect(mocks.createPayroll).toHaveBeenCalledExactlyOnceWith({ data: preview.additions });
    expect(mocks.payrollAudit).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ tenantId: "t1", codes: [1499], skipped: 2, confirmedCodes: [] }),
      }),
    });
  });
  it("recusa o FPRE113 quando nenhuma linha pode ser aproveitada", async () => {
    mocks.normalCodes.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }]);
    const fpre113 = "Código;Entrada 1;Saída 1;Entrada 2;Saída 2\n1500;08:00;12:00;13:00;18:00\n1501;06:00;12:00;;";
    const before = await POST(post({ action: "PREVIEW_PAYROLL_REFERENCES", fpre113 }));
    const preview = await before.json();
    expect(preview).toMatchObject({ additions: [], confirmedEscalaCodes: [], rejected: expect.any(Array) });
    const response = await POST(post({ action: "APPLY_PAYROLL_REFERENCES", fpre113, previewId: preview.previewId, confirm: true }));
    expect(response.status).toBe(422);
    expect(mocks.createPayroll).not.toHaveBeenCalled();
    expect(mocks.payrollAudit).not.toHaveBeenCalled();
  });
  it("registra um FPRE113 completo mesmo com todos os códigos da folha já cadastrados", async () => {
    mocks.ownCodes.mockResolvedValue([{ code: 1499, source: "FPRE113", markings: "06:00 12:00 00:00 00:00", linkOnly: false }]);
    const fpre113 = "Horário;Descrição\n1499;06:00 12:00";
    const before = await POST(post({ action: "PREVIEW_PAYROLL_REFERENCES", fpre113 }));
    expect(before.status).toBe(200);
    const preview = await before.json();
    const response = await POST(post({ action: "APPLY_PAYROLL_REFERENCES", fpre113, previewId: preview.previewId, confirm: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ copied: 0, skipped: 0, confirmed: 0 });
    expect(mocks.createPayroll).not.toHaveBeenCalled();
    expect(mocks.payrollAudit).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ tenantId: "t1", confirmedCodes: [], confirmedMarkings: {} }),
      }),
    });
  });
  it("recusa uma prévia antiga se outro FPRE113 foi registrado antes de confirmar", async () => {
    mocks.ownCodes.mockResolvedValue([{ code: 1499, source: "FPRE113", markings: "06:00 12:00 00:00 00:00", linkOnly: false }]);
    mocks.normalCodes.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1020 }]);
    const newer = "Código;Horários\n1499;06:00 12:00";
    const older = `${newer}\n1500;08:00 12:00 13:00 17:00`;
    const previewA = await POST(post({ action: "PREVIEW_PAYROLL_REFERENCES", fpre113: older }));
    const previewB = await POST(post({ action: "PREVIEW_PAYROLL_REFERENCES", fpre113: newer }));
    expect(previewA.status).toBe(200);
    expect(previewB.status).toBe(200);
    const a = await previewA.json();
    const b = await previewB.json();
    expect(a.confirmedEscalaCodes).toEqual([1500]);
    expect(b.confirmedEscalaCodes).toEqual([]);
    const registeredB = await POST(post({ action: "APPLY_PAYROLL_REFERENCES", fpre113: newer, previewId: b.previewId, confirm: true }));
    expect(registeredB.status).toBe(200);
    expect(await registeredB.json()).toEqual({ copied: 0, skipped: 0, confirmed: 0 });
    const metadata = mocks.payrollAudit.mock.calls[0][0].data.metadata;
    mocks.latestPayrollAudit.mockResolvedValueOnce({ id: "newer", metadata });
    const response = await POST(post({ action: "APPLY_PAYROLL_REFERENCES", fpre113: older, previewId: a.previewId, confirm: true }));
    expect(response.status).toBe(409);
    expect(mocks.createPayroll).not.toHaveBeenCalled();
    expect(mocks.payrollAudit).toHaveBeenCalledOnce();
  });
  it("não interpreta como FPRE113 um arquivo sem cabeçalho inequívoco de jornadas", async () => {
    const response = await POST(post({ action: "PREVIEW_PAYROLL_REFERENCES", fpre113: "Matrícula;Código\n1499;1500" }));
    expect(response.status).toBe(422);
    expect(mocks.ownCodes).not.toHaveBeenCalled();
  });
  it("lists searchable global catalog entries for administration", async () => {
    const response = await GET(new Request("http://localhost/api/escalas/turnos?search=08%3A00&cursor=1499&limit=10"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ entries: [{ code: 1500 }], nextCursor: null, sealedAt: null });
    expect(mocks.list).toHaveBeenCalledWith(actor, "08:00", 1499, 10, false);
  });

  it("does not send the unrestricted catalog to a branch operator without the branch context", async () => {
    mocks.guard.mockResolvedValueOnce({ ok: true, actor: { tenantId: "t1", userId: null, admin: false, moduleSessionId: "op16" } });
    mocks.branches.mockResolvedValueOnce(["16"]);
    const response = await GET(new Request("http://localhost/api/escalas/turnos?search=08%3A00"));
    expect(response.status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("lists active global codes through an authorized operator branch", async () => {
    const operator = { tenantId: "t1", userId: null, admin: false, moduleSessionId: "op07" };
    mocks.guard.mockResolvedValueOnce({ ok: true, actor: operator });
    const response = await GET(new Request("http://localhost/api/escalas/turnos?branchCode=007&search=08%3A00&cursor=1499&limit=10"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const data = await response.json();
    expect(data).toMatchObject({ entries: [{ code: 1500, markings: ["08:00", "12:00", "14:00", "18:24"] }], nextCursor: null });
    expect(data).not.toHaveProperty("sealedAt");
    expect(mocks.seal).not.toHaveBeenCalled();
    expect(mocks.capability).toHaveBeenNthCalledWith(1, operator, "employee.manage", "07");
    expect(mocks.capability).toHaveBeenNthCalledWith(2, operator, "shift.manage", "07");
    expect(mocks.list).toHaveBeenCalledExactlyOnceWith(operator, "08:00", 1499, 10, true);
  });

  it.each([false, true])("does not query the catalog if the branch guard rejects the actor (admin=%s)", async admin => {
    const scoped = { ...actor, admin };
    mocks.guard.mockResolvedValueOnce({ ok: true, actor: scoped });
    mocks.capability.mockRejectedValueOnce(new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Acesso à filial negado."));
    const response = await GET(new Request("http://localhost/api/escalas/turnos?branchCode=08"));
    expect(response.status).toBe(403);
    expect(mocks.capability).toHaveBeenCalledExactlyOnceWith(scoped, "employee.manage", "08");
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("rejects the branch list without the shift capability or with an ambiguous branch", async () => {
    mocks.capability.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Horário protegido."));
    expect((await GET(new Request("http://localhost/api/escalas/turnos?branchCode=07"))).status).toBe(403);
    expect((await GET(new Request("http://localhost/api/escalas/turnos?branchCode=07&branchCode=08"))).status).toBe(400);
    expect((await GET(new Request("http://localhost/api/escalas/turnos?branchCode=%20"))).status).toBe(400);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("registers selected December references through the explicit transaction action", async () => {
    const response = await POST(post({ action: "SYNC", confirm: true, sources: [{ workspaceId: "w1", expectedRevision: 3, localShiftIds: ["s1"] }] }));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ createdCount: 1 });
    expect(mocks.sync).toHaveBeenCalledWith(actor, expect.objectContaining({ action: "SYNC", confirm: true }));
  });

  it("registers the clock typed for one person through the branch-scoped action", async () => {
    const markings = ["08:00", "12:00", "13:00", "17:24"];
    const entry = { code: 1589, markings, name: markings.join(" ") };
    mocks.createClock.mockResolvedValueOnce(entry);
    const body = { action: "CREATE_CLOCK", workspaceId: "w1", expectedRevision: 3, employeeId: "e1", effectiveFrom: "2026-12-01", markings };
    const created = await POST(post(body));
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(entry);
    expect(mocks.createClock).toHaveBeenCalledWith(actor, body);
    expect((await POST(post({ ...body, code: 1999 }))).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("creates a manual catalog entry with a server-owned code and archives it by confirmation", async () => {
    const markings = ["08:00", "12:00", "14:00", "18:24"];
    const entry = { code: 1500, markings, name: markings.join(" ") };
    mocks.create.mockResolvedValueOnce(entry);
    const created = await POST(post({ action: "CREATE_CATALOG", markings }));
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(entry);
    expect(mocks.create).toHaveBeenCalledWith(actor, markings);
    expect((await POST(post({ action: "CREATE_CATALOG", markings, code: 1999 }))).status).toBe(400);

    expect((await POST(post({ action: "SET_CATALOG_ARCHIVED", code: 1500, archived: true }))).status).toBe(400);
    expect(mocks.archive).not.toHaveBeenCalled();
    mocks.archive.mockResolvedValueOnce({ ...entry, archived: true });
    const archived = await POST(post({ action: "SET_CATALOG_ARCHIVED", code: 1500, archived: true, confirm: true }));
    expect(archived.status).toBe(200);
    expect(await archived.json()).toEqual({ ...entry, archived: true });
    expect(mocks.archive).toHaveBeenCalledWith(actor, 1500, true);
  });

  it("previews and applies a collaborator swap only after explicit confirmation", async () => {
    const base = { workspaceId: "w1", expectedRevision: 3, employeeId: "e1", catalogCode: 1500, effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-31" };
    const preview = await POST(post({ action: "PREVIEW_SWAP", ...base }));
    expect(preview.status).toBe(200);
    expect((await preview.json()).previewId).toBe("a".repeat(64));
    const applied = await POST(post({ action: "APPLY_SWAP", ...base, previewId: "a".repeat(64), confirm: true }));
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ revision: 4 });
    expect(mocks.apply).toHaveBeenCalledWith(actor, expect.objectContaining({ previewId: "a".repeat(64), confirm: true }));
  });

  it("confirms a dated clock through the real swap without returning earlier planning warnings", async () => {
    const swap = await vi.importActual<typeof import("@/lib/escalas/shift-catalog/swap")>("@/lib/escalas/shift-catalog/swap");
    mocks.preview.mockImplementationOnce(swap.previewTurnoSwap);
    mocks.apply.mockImplementationOnce(swap.applyTurnoSwap);
    const input = newInput("07", "Filial sintética", "2026-12", 42);
    const oldShift = input.shifts[0];
    input.employees = [
      {
        ...newEmployee(42, oldShift.id),
        id: "e1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-12-01",
      },
    ];
    input.assignments = [
      { employeeId: "e1", date: "2026-12-14", kind: "WORK", locked: false, shiftId: oldShift.id },
      { employeeId: "e1", date: "2026-12-15", kind: "OFF", locked: true },
    ];
    input.needsRegeneration = true;
    const workspace = { id: "w1", canEdit: true, revision: 3, input, status: "DRAFT" };
    mocks.current.mockResolvedValue(workspace);
    mocks.activeClock.mockResolvedValue({ code: 1500, name: "Novo horário", markings: ["06:36", "11:00", "13:00", "17:00"] });
    mocks.saveDraft.mockImplementationOnce(async (_actor, _id, _revision, next) => ({ ...workspace, revision: 4, input: next }));
    const base = { workspaceId: "w1", expectedRevision: 3, employeeId: "e1", catalogCode: 1500, effectiveFrom: "2026-12-14", effectiveUntil: "2026-12-15" };

    const response = await POST(post({ action: "PREVIEW_SWAP", ...base }));
    expect(response.status).toBe(200);
    const preview = await response.json();
    expect(preview).toMatchObject({
      canApply: true,
      affected: [{ date: "2026-12-14" }],
      preserved: [{ date: "2026-12-15", reason: "OFF" }],
      validationIssues: [],
    });
    expect(mocks.saveDraft).not.toHaveBeenCalled();
    const applied = await POST(post({ action: "APPLY_SWAP", ...base, previewId: preview.previewId, confirm: true }));
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({
      revision: 4,
      input: { assignments: [{ ...input.assignments[0], shiftId: "catalog-1500" }, input.assignments[1]] },
    });
    expect(mocks.saveDraft).toHaveBeenCalledTimes(1);
  });

  it("removes exactly one manual period through the real swap, without selecting a new code", async () => {
    const swap = await vi.importActual<typeof import("@/lib/escalas/shift-catalog/swap")>("@/lib/escalas/shift-catalog/swap");
    const { manualCatalogShift } = await import("@/lib/escalas/shift-catalog/manual-override");
    mocks.preview.mockImplementation(swap.previewTurnoSwap);
    mocks.apply.mockImplementation(swap.applyTurnoSwap);
    const input = newInput("07", "Filial sintética", "2026-12", 42);
    const baseShift = input.shifts[0];
    const override = {
      catalogCode: 1500,
      shiftId: "catalog-1500",
      markings: ["06:36", "11:00", "13:00", "17:00"] as const,
      effectiveFrom: "2026-12-14",
      effectiveUntil: "2026-12-16",
    };
    input.shifts.push(manualCatalogShift(override));
    input.employees = [
      {
        ...newEmployee(42, baseShift.id),
        id: "e1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-12-01",
        manualShiftBaseIds: [baseShift.id],
        manualShiftOverrides: [override],
        manualShiftByDate: { "2026-12-14": override.shiftId, "2026-12-15": override.shiftId, "2026-12-16": override.shiftId },
      },
    ];
    input.assignments = [
      { employeeId: "e1", date: "2026-12-14", kind: "WORK", locked: false, shiftId: override.shiftId },
      { employeeId: "e1", date: "2026-12-15", kind: "OFF", locked: true },
      { employeeId: "e1", date: "2026-12-16", kind: "ABSENCE", locked: true },
    ];
    const workspace = { id: "w1", canEdit: true, revision: 3, input, status: "DRAFT" };
    mocks.current.mockResolvedValue(workspace);
    mocks.saveDraft.mockImplementationOnce(async (_actor, _id, _revision, next) => ({ ...workspace, revision: 4, input: next }));
    const selection = {
      workspaceId: "w1",
      expectedRevision: 3,
      employeeId: "e1",
      restoreReference: true,
      effectiveFrom: override.effectiveFrom,
      effectiveUntil: override.effectiveUntil,
    };
    for (const invalid of [
      { ...selection, catalogCode: 1500 },
      { ...selection, effectiveUntil: undefined },
      { ...selection, branchShiftId: baseShift.id },
    ]) {
      expect((await POST(post({ action: "PREVIEW_SWAP", ...invalid }))).status).toBe(400);
    }
    expect((await POST(post({ action: "PREVIEW_SWAP", ...selection, effectiveFrom: "2026-12-15" }))).status).toBe(409);
    const response = await POST(post({ action: "PREVIEW_SWAP", ...selection }));
    expect(response.status, response.ok ? "" : await response.clone().text()).toBe(200);
    const preview = await response.json();
    expect(preview).toMatchObject({
      restoresReference: true,
      target: { code: null },
      canApply: true,
      affected: [{ date: "2026-12-14", nextShiftId: baseShift.id, nextCatalogCode: null }],
      preserved: [
        { date: "2026-12-15", reason: "OFF" },
        { date: "2026-12-16", reason: "ABSENCE" },
      ],
    });
    expect(mocks.activeClock).not.toHaveBeenCalled();
    expect(mocks.saveDraft).not.toHaveBeenCalled();
    const stale = await POST(post({ action: "APPLY_SWAP", ...selection, previewId: "b".repeat(64), confirm: true }));
    expect(stale.status).toBe(409);
    expect(mocks.saveDraft).not.toHaveBeenCalled();
    const applied = await POST(post({ action: "APPLY_SWAP", ...selection, previewId: preview.previewId, confirm: true }));
    expect(applied.status, applied.ok ? "" : await applied.clone().text()).toBe(200);
    const saved = await applied.json();
    expect(saved.revision).toBe(4);
    expect(saved.input.assignments).toEqual([{ ...input.assignments[0], shiftId: baseShift.id }, ...input.assignments.slice(1)]);
    expect(saved.input.employees[0].manualShiftOverrides).toBeUndefined();
    expect(saved.input.employees[0].manualShiftByDate).toBeUndefined();
    expect(saved.input.employees[0].shiftIds).toEqual([baseShift.id]);
    expect(mocks.saveDraft.mock.lastCall?.[5]).toEqual({ catalogIntent: true });
  });

  it.each(["KEEP_ORDER", "BY_TIME", "DELETE_UNUSED"])("previews and applies confirmed provisional maintenance: %s", async operation => {
    const previewId = "b".repeat(64);
    mocks.previewMaintenance.mockResolvedValueOnce({ operation, previewId, changes: [], protectedCount: 0, blockedReason: null });
    const preview = await POST(post({ action: "PREVIEW_CATALOG_MAINTENANCE", operation }));
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ previewId, operation });
    expect(mocks.previewMaintenance).toHaveBeenCalledWith(actor, operation);
    expect(mocks.applyMaintenance).not.toHaveBeenCalled();
    const apply = { action: "APPLY_CATALOG_MAINTENANCE", operation, previewId };
    expect((await POST(post(apply))).status).toBe(400);
    mocks.applyMaintenance.mockResolvedValueOnce({ changedCount: 1 });
    const applied = await POST(post({ ...apply, confirm: true }));
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ changedCount: 1 });
    expect(mocks.applyMaintenance).toHaveBeenCalledExactlyOnceWith(actor, operation, previewId);
  });

  it("does not send maintenance requests from operators and reports the seal to administrators", async () => {
    const preview = { action: "PREVIEW_CATALOG_MAINTENANCE", operation: "BY_TIME" };
    mocks.guard.mockResolvedValueOnce({ ok: true, actor: { ...actor, admin: false } });
    expect((await POST(post(preview))).status).toBe(403);
    expect(mocks.previewMaintenance).not.toHaveBeenCalled();
    const sealedAt = "2026-12-01T12:00:00.000Z";
    mocks.seal.mockResolvedValueOnce(sealedAt);
    expect(await (await GET(new Request("http://localhost/api/escalas/turnos"))).json()).toMatchObject({ sealedAt });
    mocks.previewMaintenance.mockRejectedValueOnce(new EscalaError(409, "TURNO_CATALOG_SEALED", "Catálogo fechado."));
    const response = await POST(post(preview));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "TURNO_CATALOG_SEALED" } });
  });

  it("accepts only a start date when previewing a continuing shift", async () => {
    const base = { workspaceId: "w1", expectedRevision: 3, employeeId: "e1", catalogCode: 1500, effectiveFrom: "2026-12-01" };
    const response = await POST(post({ action: "PREVIEW_SWAP", ...base }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ workspaceId: "w1", canApply: true });
    expect(mocks.preview).toHaveBeenCalledWith(actor, { action: "PREVIEW_SWAP", ...base });
  });
  it("rejects local or ambiguous shift selectors for new assignments", async () => {
    const base = { workspaceId: "w1", expectedRevision: 3, employeeId: "e1", branchShiftId: "branch:workforce-clock", effectiveFrom: "2026-12-01" };
    expect((await POST(post({ action: "PREVIEW_SWAP", ...base }))).status).toBe(400);
    expect((await POST(post({ action: "PREVIEW_SWAP", ...base, catalogCode: 1500 }))).status).toBe(400);
    expect((await POST(post({ action: "PREVIEW_SWAP", ...base, branchShiftId: undefined }))).status).toBe(400);
    expect((await POST(post({ action: "APPLY_SWAP", ...base, confirm: true, previewId: "a".repeat(64) }))).status).toBe(400);
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated, foreign-origin and malformed requests", async () => {
    mocks.guard.mockResolvedValueOnce({ ok: false, response: new Response(null, { status: 401 }) });
    expect((await GET(new Request("http://localhost/api/escalas/turnos"))).status).toBe(401);
    expect((await POST(post({ action: "SYNC" }, "https://foreign.test"))).status).toBe(403);
    expect((await POST(post({ action: "UNKNOWN" }))).status).toBe(400);
  });

  it.each([
    { name: "PATCH", handle: PATCH },
    { name: "DELETE", handle: DELETE },
  ])("rejects unsupported $name without invoking catalog operations", ({ handle }) => {
    const response = handle();
    expect(response.status).toBe(405);
    expect(
      response.headers
        .get("allow")
        ?.split(",")
        .map(method => method.trim()),
    ).toEqual(["GET", "POST"]);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });
});

describe("POST /api/escalas/turnos code corrections", () => {
  const marks = ["08:00", "12:00", "14:00", "18:24"];
  const update = { action: "UPDATE_CATALOG_ENTRY", code: 1500, nextCode: 1600, expectedMarkings: marks, markings: marks, confirm: true };

  it("lists the registry, applies an administrator's correction and deletes an unused code", async () => {
    mocks.registry.mockResolvedValue({ entries: [{ code: 1500, markings: marks, source: "CATALOG" }], total: 1, nextCursor: null });
    mocks.updateEntry.mockResolvedValue({ code: 1600, markings: marks, source: "CATALOG" });
    mocks.deleteEntry.mockResolvedValue({ code: 1600 });
    const listed = await GET(new Request("http://localhost/api/escalas/turnos?view=registry&filter=CATALOG&search=15&cursor=5"));
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toMatchObject({ total: 1, entries: [{ code: 1500 }] });
    expect(mocks.registry).toHaveBeenCalledWith(actor, "15", "CATALOG", 5);
    const saved = await POST(post(update));
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toMatchObject({ code: 1600 });
    expect(mocks.updateEntry).toHaveBeenCalledWith(actor, expect.objectContaining({ code: 1500, nextCode: 1600 }));
    const removed = await POST(post({ action: "DELETE_CATALOG_ENTRY", code: 1600, expectedMarkings: marks, confirm: true }));
    expect(removed.status).toBe(200);
    expect(mocks.deleteEntry).toHaveBeenCalledWith(actor, expect.objectContaining({ code: 1600 }));
  });

  it("rejects an unknown filter and a deletion without confirmation", async () => {
    expect((await GET(new Request("http://localhost/api/escalas/turnos?view=registry&filter=X"))).status).toBe(400);
    expect((await POST(post({ action: "DELETE_CATALOG_ENTRY", code: 1600, expectedMarkings: marks }))).status).toBe(400);
    expect(mocks.registry).not.toHaveBeenCalled();
    expect(mocks.deleteEntry).not.toHaveBeenCalled();
  });

  it("requires confirmation and forwards the administrator refusal", async () => {
    expect((await POST(post({ ...update, confirm: undefined }))).status).toBe(400);
    expect(mocks.updateEntry).not.toHaveBeenCalled();
    mocks.updateEntry.mockRejectedValue(new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administradores podem alterar códigos e horários."));
    expect((await POST(post(update))).status).toBe(403);
  });
});

describe("/api/escalas/turnos contract of each action", () => {
  const markings = ["08:00", "12:00", "14:00", "18:24"];
  const swapSelection = { workspaceId: "w1", expectedRevision: 3, employeeId: "e1", catalogCode: 1500, effectiveFrom: "2026-12-01" };
  const clockCreation = { workspaceId: "w1", expectedRevision: 3, employeeId: "e1", effectiveFrom: "2026-12-01", markings };
  const correction = { code: 1500, nextCode: 1600, expectedMarkings: markings, markings, confirm: true };
  const commands = [
    {
      body: { action: "SYNC", confirm: true, sources: [{ workspaceId: "w1", expectedRevision: 3, localShiftIds: ["s1"] }] },
      service: () => mocks.sync,
      args: (body: object) => [actor, body],
      status: 201,
    },
    { body: { action: "PREVIEW_SWAP", ...swapSelection }, service: () => mocks.preview, args: (body: object) => [actor, body], status: 200 },
    {
      body: { action: "APPLY_SWAP", ...swapSelection, previewId: "a".repeat(64), confirm: true },
      service: () => mocks.apply,
      args: (body: object) => [actor, body],
      status: 200,
    },
    { body: { action: "CREATE_CATALOG", markings }, service: () => mocks.create, args: () => [actor, markings], status: 201 },
    { body: { action: "CREATE_CLOCK", ...clockCreation }, service: () => mocks.createClock, args: (body: object) => [actor, body], status: 201 },
    {
      body: { action: "SET_CATALOG_ARCHIVED", code: 1500, archived: false, confirm: true },
      service: () => mocks.archive,
      args: () => [actor, 1500, false],
      status: 200,
    },
    {
      body: { action: "DELETE_CATALOG_ENTRY", code: 7, expectedMarkings: markings, confirm: true },
      service: () => mocks.deleteEntry,
      args: (body: object) => [actor, body],
      status: 200,
    },
    { body: { action: "UPDATE_CATALOG_ENTRY", ...correction }, service: () => mocks.updateEntry, args: (body: object) => [actor, body], status: 200 },
    {
      body: { action: "PREVIEW_CATALOG_MAINTENANCE", operation: "KEEP_ORDER" },
      service: () => mocks.previewMaintenance,
      args: () => [actor, "KEEP_ORDER"],
      status: 200,
    },
    {
      body: { action: "APPLY_CATALOG_MAINTENANCE", operation: "BY_TIME", previewId: "c".repeat(64), confirm: true },
      service: () => mocks.applyMaintenance,
      args: () => [actor, "BY_TIME", "c".repeat(64)],
      status: 200,
    },
  ];
  const writeQuota = { keyPrefix: "escalas-turnos-write", limit: 20, windowMs: 60_000 };
  const readQuota = { keyPrefix: "escalas-turnos-read", limit: 60, windowMs: 60_000 };

  it.each(commands)("delivers $body.action with its status, body, quota and service arguments", async ({ body, service, args, status }) => {
    const result = { delivered: body.action };
    service().mockResolvedValueOnce(result);
    const response = await POST(post(body));
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual(result);
    expect(service()).toHaveBeenCalledExactlyOnceWith(...args(body));
    expect(mocks.rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), writeQuota);
    for (const other of commands) if (other.body !== body) expect(other.service()).not.toHaveBeenCalled();
  });

  it.each(commands)("stops $body.action at the quota and translates the refusal of its service", async ({ body, service }) => {
    mocks.rate.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(post(body))).status).toBe(429);
    expect(service()).not.toHaveBeenCalled();
    service().mockRejectedValueOnce(new EscalaError(409, "ESCALA_STALE_REVISION", "A versão da proposta mudou."));
    const response = await POST(post(body));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_STALE_REVISION", message: expect.stringContaining("A versão da proposta mudou.") } });
  });

  it.each(["PREVIEW_PAYROLL_REFERENCES", "APPLY_PAYROLL_REFERENCES"])("charges the write quota before %s reads the codes", async action => {
    mocks.rate.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const response = await POST(post(action.startsWith("APPLY") ? { action, previewId: "a".repeat(64), confirm: true } : { action }));
    expect(response.status).toBe(429);
    expect(mocks.rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), writeQuota);
    expect(mocks.sourceCodes).not.toHaveBeenCalled();
    expect(mocks.ownCodes).not.toHaveBeenCalled();
  });

  it("charges the read quota once for each kind of read and stops at it", async () => {
    mocks.registry.mockResolvedValue({ entries: [], total: 0, nextCursor: null });
    const urls = [
      "http://localhost/api/escalas/turnos",
      "http://localhost/api/escalas/turnos?branchCode=07",
      "http://localhost/api/escalas/turnos?view=registry",
    ];
    for (const url of urls) {
      mocks.rate.mockClear();
      const response = await GET(new Request(url));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(mocks.rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), readQuota);
    }
    expect(mocks.registry).toHaveBeenCalledExactlyOnceWith(actor, "", "ALL", 0);
    expect(mocks.list).toHaveBeenNthCalledWith(1, actor, "", 0, 30, false);
    expect(mocks.list).toHaveBeenNthCalledWith(2, actor, "", 0, 30, true);
    mocks.rate.mockResolvedValue(new Response(null, { status: 429 }));
    for (const url of urls) expect((await GET(new Request(url))).status).toBe(429);
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.registry).toHaveBeenCalledOnce();
  });

  it("refuses oversized and non-JSON commands before reading them", async () => {
    const send = (headers: Record<string, string>) =>
      POST(new Request("http://localhost/api/escalas/turnos", { method: "POST", headers: { origin: "http://localhost", ...headers }, body: "{}" }));
    expect((await send({ "content-type": "text/plain" })).status).toBe(415);
    expect((await send({ "content-type": "application/json", "content-length": String(512 * 1024 + 1) })).status).toBe(413);
    expect(mocks.rate).not.toHaveBeenCalled();
  });
});
