import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaActor } from "../access/access";
import { buildEscalaApprovedPolicy } from "../approved-policy";
import { newInput } from "@/components/escalas/workspace/workspace-model";
import { assertApprovedWorkforceClocks } from "./global-workforce-clock-protection";
import { type EscalaWorkforceSnapshot, projectEscalaWorkforceDraft } from "./global-workforce-domain";
import { editEscalaWorkforce, importEscalaWorkforce, readEscalaWorkforceBranch } from "./global-workforce-service";
import { branchWorkforceClockId } from "./global-workforce-shift-rules";
import type { EscalaCapability } from "../access/permissions";

const db = vi.hoisted(() => ({
  execute: vi.fn(),
  query: vi.fn(),
  policy: vi.fn(),
  session: vi.fn(),
  user: vi.fn(),
  find: vi.fn(),
  update: vi.fn(),
  audit: vi.fn(),
  catalogFind: vi.fn(),
  catalogList: vi.fn(),
  catalogCreate: vi.fn(),
  trainingPeers: vi.fn(),
  revisions: vi.fn(),
  auditFind: vi.fn(),
  sequenceRead: vi.fn(),
  sequenceInit: vi.fn(),
  sequenceUpdate: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const tx = {
    $executeRaw: db.execute,
    $queryRaw: db.query,
    escalaModuleAccessPolicy: { findUnique: db.policy },
    escalaModuleSession: { findFirst: db.session },
    user: { findFirst: db.user },
    escalaWorkforce: { findUnique: db.find, updateMany: db.update },
    escalaWorkspace: { findMany: db.trainingPeers },
    escalaRevision: { findMany: db.revisions },
    globalShiftCatalogEntry: { findUnique: db.catalogFind, findMany: db.catalogList, create: db.catalogCreate },
    escalaPayrollShiftReference: { findFirst: async () => null, findMany: async () => [] },
    globalShiftCatalogSequence: { findUnique: db.sequenceRead, upsert: db.sequenceInit, update: db.sequenceUpdate },
    auditLog: { create: db.audit, findFirst: db.auditFind },
  };
  return { prisma: { $transaction: async <T>(work: (transaction: typeof tx) => Promise<T>) => work(tx) } };
});

const operator: EscalaActor = { tenantId: "empresa", userId: null, admin: false, moduleSessionId: "sessao" };
const admin: EscalaActor = { tenantId: "empresa", userId: "admin", admin: true };
const target = { branchCode: "002", registration: "0007", expectedRevision: 3 };
const startDate = "2026-12-09";
const addClock = {
  action: "ADD_BRANCH_SHIFT",
  branchCode: "02",
  expectedRevision: 3,
  catalogCode: 1510,
  expectedMarkings: ["09:00", "13:00", "14:00", "18:00"],
  confirm: true,
};
const createClock = { action: "CREATE_BRANCH_SHIFT", branchCode: "02", expectedRevision: 3, markings: ["09:00", "13:00", "14:00", "18:00"], confirm: true };
const clockRow = { code: 1510, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1080, archivedAt: null };
const permanentMarks = ["09:00", "13:00", "14:00", "18:00"] as const;
const assignClock = { ...target, action: "SET_PERSON_SHIFT", catalogCode: 1510, expectedMarkings: permanentMarks };

function fixture(): EscalaWorkforceSnapshot {
  const employee: EscalaWorkforceSnapshot["people"][number]["employee"] = {
    id: "pessoa-a",
    registration: "0007",
    name: "Pessoa A",
    role: "Atendente",
    sector: "Caixa",
    weeklyHours: 40,
    shiftIds: [],
    activeFrom: "2026-12-01",
    offMode: "VARIABLE",
    fixedOffDays: [],
    offPattern: "ANY",
    maxConsecutiveSundays: 1,
    preferredOffDays: [],
    historyKnown: false,
    history: [],
  };
  return {
    version: 1,
    sourceCompanyCode: "1",
    people: [
      { branchCode: "02", employee, dismissedFrom: null },
      { branchCode: "03", employee: { ...employee, registration: "0008", id: "pessoa-b", name: "Pessoa B" }, dismissedFrom: null },
    ],
    catalogs: [
      { branchCode: "02", shifts: [] },
      { branchCode: "03", shifts: [] },
    ],
    absences: [
      { registration: "0007", startDate, endDate: null, source: "FPHI105" },
      { registration: "0008", startDate, endDate: null, source: "MANUAL" },
    ],
  };
}

function session(capabilities: EscalaCapability[] = ["employee.manage"]) {
  return {
    id: "sessao",
    tenantId: "empresa",
    operatorId: "operador",
    permissionVersion: 1,
    accessPolicyVersion: 1,
    createdAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 60_000),
    revokedAt: null,
    operator: {
      id: "operador",
      tenantId: "empresa",
      active: true,
      permissionVersion: 1,
      branchGrants: [{ tenantId: "empresa", operatorId: "operador", branchCode: "02", active: true, capabilities }],
    },
  };
}

function shiftFixture() {
  const value = fixture();
  value.absences = value.absences.filter(absence => absence.registration !== "0007");
  const shift = (id: string, entry: number, first: number, meal: number, last: number) => ({
    id,
    name: id,
    segments: [
      { kind: "WORK" as const, start: entry, end: entry + first },
      { kind: "BREAK" as const, start: entry + first, end: entry + first + meal },
      { kind: "WORK" as const, start: entry + first + meal, end: entry + first + meal + last },
    ],
  });
  value.catalogs[0].shifts.push(
    shift("day", 480, 240, 60, 240),
    shift("new", 540, 270, 60, 210),
    shift("long-block", 480, 301, 60, 179),
    shift("short-meal", 480, 240, 30, 240),
    shift("long-meal", 480, 240, 125, 240),
    shift("load", 480, 242, 60, 242),
    shift("short", 480, 180, 15, 180),
    shift("night", 240, 240, 60, 240),
    shift("midnight", 1200, 240, 60, 240),
  );
  value.catalogs[1].shifts.push(shift("other", 480, 240, 60, 240));
  value.people[0].employee = {
    ...value.people[0].employee,
    activeFrom: "2020-01-01",
    scheduleMode: "TIMED",
    shiftIds: ["day"],
    sourceSchedule: { report: "FPRE136", code: "0026", description: "Jornada oficial", weekday: "08:00-12:00 / 13:00-17:00", saturday: "" },
  };
  return value;
}

function changes(): { revision: number; snapshot: EscalaWorkforceSnapshot } {
  return db.update.mock.lastCall?.[0].data;
}

function report(endDate = "11/12/2026", branchCode = "02") {
  return Buffer.from(
    [
      "0001,Empresa sintética,Pág.:,1,FPHI105",
      "Período :,01/12/2026,a,31/12/2026",
      `"${branchCode}.01 , FILIAL SINTÉTICA, SETOR SINTÉTICO"`,
      "Empresa,Tipo,Cadastro,Nome,Função,Admissão,Afastamento,CID,Situação,Término,Dias",
      [
        "0001",
        "1",
        "0007",
        "Pessoa sintética",
        "Operador",
        "01/12/2026",
        "09/12/2026",
        "CODIGO-MEDICO-SINTETICO",
        "DESCRICAO-MEDICA-SINTETICA",
        "2",
        "Férias",
        endDate,
        "999",
      ]
        .map(value => JSON.stringify(value))
        .join(","),
    ].join("\r\n"),
  );
}

function transferReport() {
  const rows = [
    ["0001", "-", "Empresa sintética", "Pág.:", "1"],
    ["Quadro de Horários"],
    ["", "Nome", "Cargo", "Horário"],
    ...[
      { branch: "02", registrations: ["0010"] },
      { branch: "03", registrations: ["0007", "0008"] },
    ].flatMap(({ branch, registrations }) => [
      [`${branch}.01 , FILIAL SINTÉTICA, CAIXA`],
      ["Horário:", "0026", "-", "Diurno"],
      ...registrations.flatMap(registration => [
        [registration, "-", "Pessoa sintética", "Operador", "08:00", "-", "12:00", "13:00", "-", "17:24"],
        ["Sábado:", "08:00", "-", "12:00", "13:00", "-", "17:24"],
      ]),
    ]),
  ];
  return Buffer.from(rows.map(row => row.map(value => JSON.stringify(value)).join(",")).join("\r\n"));
}

async function previewEscalaWorkforceFphi105(actor: EscalaActor, file: Buffer) {
  const result = await importEscalaWorkforce(actor, { action: "IMPORT_PREVIEW", purpose: "ABSENCES" }, file);
  if (!("preview" in result) || !result.preview) throw new Error("Prévia não retornada");
  return result.preview;
}

const confirmEscalaWorkforceFphi105 = (actor: EscalaActor, file: Buffer, command: { expectedRevision: number; impactHash: string }) =>
  importEscalaWorkforce(actor, { ...command, action: "IMPORT_APPLY", purpose: "ABSENCES" }, file);

beforeEach(() => {
  vi.resetAllMocks();
  delete admin.accountSecurityVersion;
  db.policy.mockResolvedValue({ tenantId: "empresa", mode: "SCOPED", version: 1 });
  db.session.mockResolvedValue(session());
  db.user.mockResolvedValue({ id: "admin", tenantId: "empresa", status: "ACTIVE", role: "ADMIN", securityVersion: 1 });
  db.find.mockResolvedValue({ revision: 3, snapshot: fixture() });
  db.update.mockResolvedValue({ count: 1 });
  db.trainingPeers.mockResolvedValue([]);
  db.revisions.mockResolvedValue([]);
  db.catalogFind.mockResolvedValue(clockRow);
  db.catalogList.mockResolvedValue([]);
  db.sequenceRead.mockResolvedValue({ nextCode: 1510 });
});

describe("serviço interno da base global de Escalas", () => {
  it("não grava um novo afastamento que alcance o treinamento confirmado no rascunho", async () => {
    const input = newInput("03", "Destino", "2026-12", 42);
    input.trainingTransfers = [
      {
        id: "training-1",
        direction: "INBOUND",
        peerWorkspaceId: "origem",
        peerBranchCode: "02",
        employeeId: "pessoa-a",
        registration: "0007",
        employeeName: "Pessoa A",
        startDate: "2026-12-17",
        endDate: "2026-12-17",
        days: [{ date: "2026-12-17", kind: "WORK", clockLabel: "08:00–13:00", paidMinutes: 300 }],
      },
    ];
    db.trainingPeers.mockResolvedValueOnce([{ branchCode: "03", revision: 7, revisions: [{ revision: 7, status: "DRAFT", input }] }]);
    await expect(
      editEscalaWorkforce(admin, { ...target, action: "SET_ABSENCE", previousStartDate: startDate, startDate: "2026-12-11", endDate: "2026-12-20" }),
    ).rejects.toMatchObject({ code: "ESCALA_TRAINING_ABSENCE_OVERLAP" });
    expect(db.update).not.toHaveBeenCalled();
  });
  it("só cadastra novo horário com autorização administrativa e gera código permanente no mesmo fluxo", async () => {
    const base = shiftFixture();
    db.session.mockResolvedValue(session(["employee.manage", "shift.manage"]));
    db.find.mockResolvedValue({ revision: 3, snapshot: base });
    await expect(editEscalaWorkforce(operator, createClock)).rejects.toMatchObject({ status: 403 });
    expect(db.catalogCreate).not.toHaveBeenCalled();
    await expect(editEscalaWorkforce(admin, createClock)).resolves.toMatchObject({
      revision: 4,
      changed: true,
      clockRegistration: "CREATED",
      catalogEntry: { code: 1510, markings: createClock.markings },
    });
    expect(db.catalogCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        code: 1510,
        firstIn: 540,
        firstOut: 780,
        secondIn: 840,
        secondOut: 1080,
      }),
    });
    expect(db.catalogFind).not.toHaveBeenCalled();
    expect(changes().snapshot.catalogs[1]).toEqual(base.catalogs[1]);
    expect(changes().snapshot.people).toEqual(base.people);
    const added = changes().snapshot.catalogs[0].shifts.at(-1);
    expect(added).toMatchObject({
      id: expect.stringMatching(/^global-clock-[a-f0-9]{24}$/),
      name: "09:00 13:00 14:00 18:00",
      segments: [
        { kind: "WORK", start: 540, end: 780 },
        { kind: "BREAK", start: 780, end: 840 },
        { kind: "WORK", start: 840, end: 1080 },
      ],
    });
    expect(db.audit).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "CREATE_BRANCH_SHIFT" }) }));
    db.find.mockResolvedValue(changes());
    db.catalogList.mockResolvedValue([clockRow]);
    await expect(editEscalaWorkforce(admin, { ...createClock, expectedRevision: 4 })).resolves.toMatchObject({
      revision: 4,
      changed: false,
      clockRegistration: "ALREADY_AVAILABLE",
      catalogEntry: { code: 1510, markings: createClock.markings },
    });
    expect(db.update).toHaveBeenCalledOnce();
    expect(db.catalogCreate).toHaveBeenCalledOnce();
    await expect(editEscalaWorkforce(operator, { ...assignClock, expectedRevision: 4 })).resolves.toEqual({ revision: 5, changed: true });
    expect(changes().snapshot.people[0].employee.fixedImportedShiftId).toBe(added?.id);
    expect(changes().snapshot.people[1]).toEqual(base.people[1]);
  });

  it("rejeita criação sem escopo, sem as duas capacidades ou com relógio inválido", async () => {
    await expect(editEscalaWorkforce(operator, createClock)).rejects.toMatchObject({ status: 403 });
    db.session.mockResolvedValue(session(["shift.manage"]));
    await expect(editEscalaWorkforce(operator, createClock)).rejects.toMatchObject({ status: 403 });
    db.session.mockResolvedValue(session(["employee.manage", "shift.manage"]));
    await expect(editEscalaWorkforce(operator, { ...createClock, branchCode: "03" })).rejects.toMatchObject({ status: 403 });
    expect(db.find).not.toHaveBeenCalled();
    await expect(editEscalaWorkforce(admin, { ...createClock, expectedRevision: 2 })).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_STALE" });
    await expect(editEscalaWorkforce(admin, { ...createClock, markings: ["09:00", "13:00", "13:30", "17:30"] })).rejects.toMatchObject({
      code: "TURNO_MEAL_MINIMUM",
      message: expect.stringContaining("09:00 13:00 13:30 17:30"),
    });
    await expect(editEscalaWorkforce(admin, { ...createClock, markings: ["07:59", "13:00", "14:00", "17:00"] })).rejects.toMatchObject({
      code: "TURNO_WORK_BLOCK_LIMIT",
      message: expect.stringContaining("07:59 13:00 14:00 17:00"),
    });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.catalogFind).not.toHaveBeenCalled();
  });

  it("reutiliza código ativo sob o lock e habilita a geometria da filial sem atribuir pessoas nem duplicar", async () => {
    db.catalogFind.mockResolvedValue(clockRow);
    const base = fixture();
    await expect(editEscalaWorkforce(admin, addClock)).resolves.toEqual({ revision: 4, changed: true });
    expect(db.catalogFind).toHaveBeenCalledWith(expect.objectContaining({ where: { code: 1510 } }));
    expect(db.execute.mock.invocationCallOrder[0]).toBeLessThan(db.catalogFind.mock.invocationCallOrder[0]);
    const result = changes();
    expect(result.snapshot.people).toEqual(base.people);
    expect(result.snapshot.catalogs[1]).toEqual(base.catalogs[1]);
    expect(result.snapshot.catalogs[0].shifts).toEqual([
      {
        id: expect.stringMatching(/^global-clock-[a-f0-9]{24}$/),
        name: "09:00 13:00 14:00 18:00",
        segments: [
          { kind: "WORK", start: 540, end: 780 },
          { kind: "BREAK", start: 780, end: 840 },
          { kind: "WORK", start: 840, end: 1080 },
        ],
      },
    ]);
    expect(db.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { tenantId: "empresa", revision: 3 } }));
    // Only the preexisting exact base stamp is advanced. No SQL mutation of current
    // branch, history, workspace revision, publication or updatedAt.
    const [statement, ...parameters] = db.execute.mock.calls[2];
    const sql = statement.join("?");
    expect(sql.replace(/\s+/g, " ").trim()).toBe(
      `UPDATE "EscalaWorkspace" SET "workforceState" = jsonb_set("workforceState", '{baseRevision}', to_jsonb(?::integer), false) WHERE "tenantId" = ? AND "branchCode" <> ? AND "status" = 'DRAFT' AND "workforceState" -> 'baseRevision' = to_jsonb(?::integer)`,
    );
    expect(parameters).toEqual([4, "empresa", "02", 3]);
    expect(db.update.mock.invocationCallOrder[0]).toBeLessThan(db.execute.mock.invocationCallOrder[2]);
    expect(db.execute.mock.invocationCallOrder[2]).toBeLessThan(db.audit.mock.invocationCallOrder[0]);
    db.find.mockResolvedValue(result);
    db.catalogFind.mockResolvedValue({ ...clockRow, code: 1511 });
    await expect(editEscalaWorkforce(admin, { ...addClock, expectedRevision: 4, catalogCode: 1511 })).resolves.toEqual({ revision: 4, changed: false });
    expect(db.update).toHaveBeenCalledOnce();
    expect(db.audit).toHaveBeenCalledOnce();
    expect(db.execute.mock.calls.filter(([query]) => String(query).includes('UPDATE "EscalaWorkspace"'))).toHaveLength(1);
  });

  it("exige confirmação e administrador, rejeita filial ausente, arquivado, geometria alterada e relógio incompatível", async () => {
    await expect(editEscalaWorkforce(admin, { ...addClock, confirm: false })).rejects.toMatchObject({ status: 422 });
    db.session.mockResolvedValue(session(["employee.manage", "shift.manage"]));
    await expect(editEscalaWorkforce(operator, addClock)).rejects.toMatchObject({ status: 403 });
    expect(db.find).not.toHaveBeenCalled();
    await expect(editEscalaWorkforce(admin, { ...addClock, branchCode: "99" })).rejects.toMatchObject({ status: 404 });
    await expect(editEscalaWorkforce(admin, { ...addClock, expectedRevision: 2 })).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_STALE" });
    expect(db.catalogFind).not.toHaveBeenCalled();
    db.catalogFind.mockResolvedValueOnce({ ...clockRow, archivedAt: new Date() });
    await expect(editEscalaWorkforce(admin, addClock)).rejects.toMatchObject({ code: "TURNO_ARCHIVED" });
    db.catalogFind.mockResolvedValueOnce({ ...clockRow, firstIn: 535 });
    await expect(editEscalaWorkforce(admin, addClock)).rejects.toMatchObject({ code: "TURNO_CATALOG_STALE" });
    db.catalogFind.mockResolvedValueOnce({ ...clockRow, firstIn: 479 });
    await expect(editEscalaWorkforce(admin, { ...addClock, expectedMarkings: ["07:59", "13:00", "14:00", "18:00"] })).rejects.toMatchObject({
      code: "TURNO_WORK_BLOCK_LIMIT",
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("salva só o padrão da filial com duas permissões, preserva origem oficial e trata repetição como no-op", async () => {
    const source = shiftFixture();
    db.find.mockResolvedValue({ revision: 3, snapshot: source });
    db.session.mockResolvedValue(session(["employee.manage", "shift.manage"]));
    const command = assignClock;
    await expect(editEscalaWorkforce(operator, command)).resolves.toEqual({ revision: 4, changed: true });
    expect(db.execute.mock.invocationCallOrder[0]).toBeLessThan(db.session.mock.invocationCallOrder[0]);
    expect(db.session.mock.invocationCallOrder[1]).toBeLessThan(db.find.mock.invocationCallOrder[0]);
    expect(db.update).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "empresa", revision: 3 } }));
    const clockId = branchWorkforceClockId("02", permanentMarks);
    const after = changes().snapshot;
    expect(after).toEqual({
      ...source,
      people: [
        { ...source.people[0], employee: { ...source.people[0].employee, shiftIds: [clockId], originalShiftIds: [clockId], fixedImportedShiftId: clockId } },
        source.people[1],
      ],
      catalogs: [
        { ...source.catalogs[0], shifts: [...source.catalogs[0].shifts, expect.objectContaining({ id: clockId, name: permanentMarks.join(" ") })] },
        source.catalogs[1],
      ],
    });
    expect(db.catalogCreate).not.toHaveBeenCalled();
    db.find.mockResolvedValue(changes());
    await expect(editEscalaWorkforce(operator, command)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_STALE" });
    await expect(editEscalaWorkforce(operator, { ...command, expectedRevision: 4 })).resolves.toEqual({ revision: 4, changed: false });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(db.audit).toHaveBeenCalledOnce();
    const [sql, ...parameters] = db.execute.mock.calls[2];
    expect(String(sql)).toContain('UPDATE "EscalaWorkspace"');
    expect(parameters).toEqual([4, "empresa", "02", 3]);

    const prior = { ...newInput("02", "Loja", "2026-12", 42), shifts: source.catalogs[0].shifts, employees: [source.people[0].employee] };
    const approval = buildEscalaApprovedPolicy({
      input: prior,
      version: 1,
      selectedSeedAssignments: [],
      provenance: { tenantId: "empresa", approvedById: "admin", approvedAt: "2026-12-01T12:00:00.000Z", origin: null },
      regimeModelSelections: [{ id: "modelo", label: "Modelo", employeeId: prior.employees[0].id }],
    });
    if (!approval.ok) throw new Error("Aprovação sintética inválida");
    const next = { ...prior, shifts: after.catalogs[0].shifts, employees: [after.people[0].employee] };
    expect(() => assertApprovedWorkforceClocks(prior, next, approval.value.snapshot, after)).not.toThrow();
    const untrusted = structuredClone(after);
    untrusted.catalogs[0].shifts = untrusted.catalogs[0].shifts.map(shift => (shift.id === clockId ? { ...shift, id: "imported-id" } : shift));
    untrusted.people[0].employee = {
      ...untrusted.people[0].employee,
      shiftIds: ["imported-id"],
      originalShiftIds: ["imported-id"],
      fixedImportedShiftId: "imported-id",
    };
    expect(() =>
      assertApprovedWorkforceClocks(
        prior,
        { ...next, shifts: untrusted.catalogs[0].shifts, employees: [untrusted.people[0].employee] },
        approval.value.snapshot,
        untrusted,
      ),
    ).toThrow(expect.objectContaining({ code: "ESCALA_WORKFORCE_SHIFT_APPROVAL_REQUIRED" }));
  });

  it("nega acesso à base antes de ler se faltar capacidade ou a filial não for a concedida", async () => {
    const command = assignClock;
    await expect(editEscalaWorkforce(operator, command)).rejects.toMatchObject({ status: 403 });
    db.session.mockResolvedValue(session(["shift.manage"]));
    await expect(editEscalaWorkforce(operator, command)).rejects.toMatchObject({ status: 403 });
    db.session.mockResolvedValue(session(["employee.manage", "shift.manage"]));
    await expect(editEscalaWorkforce(operator, { ...command, branchCode: "03" })).rejects.toMatchObject({ status: 403 });
    expect(db.find).not.toHaveBeenCalled();
  });

  it("recusa código arquivado ou marcas alteradas e aceita ID legado somente se tiver código ativo", async () => {
    db.find.mockResolvedValue({ revision: 3, snapshot: shiftFixture() });
    db.catalogFind.mockResolvedValueOnce({ ...clockRow, archivedAt: new Date() });
    await expect(editEscalaWorkforce(admin, assignClock)).rejects.toMatchObject({ code: "TURNO_ARCHIVED" });
    db.catalogFind.mockResolvedValueOnce({ ...clockRow, firstIn: 535 });
    await expect(editEscalaWorkforce(admin, assignClock)).rejects.toMatchObject({ code: "TURNO_CATALOG_STALE" });
    const legacy = { ...target, action: "SET_PERSON_SHIFT", shiftId: "new" };
    db.catalogFind.mockResolvedValueOnce(null);
    await expect(editEscalaWorkforce(admin, legacy)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_CATALOG_REQUIRED" });
    expect(db.update).not.toHaveBeenCalled();
    db.catalogFind.mockResolvedValueOnce({ ...clockRow, firstOut: 810, secondIn: 870 });
    await expect(editEscalaWorkforce(admin, legacy)).resolves.toMatchObject({ changed: true });
    expect(db.catalogFind.mock.lastCall?.[0].where).toEqual({
      firstIn_firstOut_secondIn_secondOut: {
        firstIn: 540,
        firstOut: 810,
        secondIn: 870,
        secondOut: 1080,
      },
    });
    expect(db.catalogCreate).not.toHaveBeenCalled();
  });

  it("valida janela, carga, intervalo e existência na filial sem escrever", async () => {
    db.find.mockResolvedValue({ revision: 3, snapshot: shiftFixture() });
    const cases = {
      other: "ESCALA_WORKFORCE_SHIFT_NOT_FOUND",
      "long-block": "TURNO_WORK_BLOCK_LIMIT",
      "short-meal": "TURNO_MEAL_MINIMUM",
      "long-meal": "MEAL_INTERVAL_EXCESSIVE",
      load: "ESCALA_WORKFORCE_SHIFT_LOAD",
      night: "ESCALA_WORKFORCE_NIGHT_SHIFT",
      midnight: "ESCALA_WORKFORCE_INVALID_SHIFT",
    };
    for (const [shiftId, code] of Object.entries(cases)) {
      await expect(editEscalaWorkforce(admin, { ...target, action: "SET_PERSON_SHIFT", shiftId })).rejects.toMatchObject({ code });
    }
    expect(db.update).not.toHaveBeenCalled();
    expect(db.audit).not.toHaveBeenCalled();
  });

  it("não amplia padrão reduzido e rejeita quatro zeros", async () => {
    const source = shiftFixture();
    const employee = source.people[0].employee;
    const fpre = employee.sourceSchedule;
    if (!fpre) throw new Error("Fixture FPRE136 ausente");
    employee.sourceSchedule = { ...fpre, weekday: "08:00-14:00 / 00:00-00:00" };
    db.find.mockResolvedValue({ revision: 3, snapshot: source });
    const command = assignClock;
    await expect(editEscalaWorkforce(admin, command)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_REDUCED_SHIFT" });
    const reducedMarks = ["08:00", "11:00", "11:15", "14:15"] as const;
    db.catalogFind.mockResolvedValueOnce({ ...clockRow, code: 1511, firstIn: 480, firstOut: 660, secondIn: 675, secondOut: 855 });
    await expect(editEscalaWorkforce(admin, { ...command, catalogCode: 1511, expectedMarkings: reducedMarks })).resolves.toMatchObject({ changed: true });
    expect(changes().snapshot.people[0].employee).toMatchObject({
      fixedImportedShiftId: branchWorkforceClockId("02", reducedMarks),
      weeklyHours: 40,
      sourceSchedule: employee.sourceSchedule,
    });
    employee.sourceSchedule = { ...fpre, weekday: "00:00-00:00 / 00:00-00:00" };
    await expect(editEscalaWorkforce(admin, command)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_UNTIMED" });
    expect(db.update).toHaveBeenCalledOnce();
  });

  it("recusa a troca em afastamento vigente ou quando o cadastro está fora do planejamento", async () => {
    const base = shiftFixture();
    db.find.mockResolvedValue({ revision: 3, snapshot: base });
    const command = assignClock;
    const endOfPastAbsence = "2020-01-01";
    base.absences.push({ registration: target.registration, startDate: endOfPastAbsence, endDate: null, source: "MANUAL" });
    await expect(editEscalaWorkforce(admin, command)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_PERSON_ABSENT" });
    base.absences = base.absences.map(absence => (absence.registration === target.registration ? { ...absence, endDate: endOfPastAbsence } : absence));
    base.people[0].employee.planningEnabled = false;
    await expect(editEscalaWorkforce(admin, command)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_PERSON_INACTIVE" });
    expect(db.update).not.toHaveBeenCalled();
    base.people[0].employee.planningEnabled = true;
    await expect(editEscalaWorkforce(admin, command)).resolves.toMatchObject({ changed: true });
  });

  it("atribui turno válido a cadastro sem relógio e recusa inativos", async () => {
    const source = shiftFixture();
    source.people[0].employee = { ...source.people[0].employee, sourceSchedule: undefined, scheduleMode: "MISSING", shiftIds: [] };
    db.find.mockResolvedValue({ revision: 3, snapshot: source });
    const command = assignClock;
    await expect(editEscalaWorkforce(admin, command)).resolves.toMatchObject({ changed: true });
    expect(changes().snapshot.people[0].employee).toMatchObject({ scheduleMode: "TIMED", shiftIds: [branchWorkforceClockId("02", permanentMarks)] });
    source.people[0].listed = false;
    await expect(editEscalaWorkforce(admin, command)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_PERSON_INACTIVE" });
    delete source.people[0].listed;
    source.people[0].dismissedFrom = "2020-01-02";
    await expect(editEscalaWorkforce(admin, command)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_PERSON_INACTIVE" });
    expect(db.update).toHaveBeenCalledOnce();
  });

  it("autoriza a leitura nominal e não devolve pessoas, turnos ou ausências de outra filial", async () => {
    const result = await readEscalaWorkforceBranch(operator, "2");
    expect(result.revision).toBe(3);
    expect(result.people.map(person => person.employee.registration)).toEqual(["0007"]);
    expect(result.catalogs.map(catalog => catalog.branchCode)).toEqual(["02"]);
    expect(result.absences.map(absence => absence.registration)).toEqual(["0007"]);
    expect(db.find).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "empresa" } }));
    expect(db.update).not.toHaveBeenCalled();
  });

  it("altera apenas campos cadastrais admitidos e audita sem registrar os dados da pessoa", async () => {
    await expect(editEscalaWorkforce(operator, { ...target, action: "UPDATE_PERSON", name: "Nome atualizado" })).resolves.toEqual({
      revision: 4,
      changed: true,
    });
    expect(db.execute.mock.invocationCallOrder[0]).toBeLessThan(db.session.mock.invocationCallOrder[0]);
    expect(db.session.mock.invocationCallOrder[0]).toBeLessThan(db.update.mock.invocationCallOrder[0]);
    expect(db.update).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "empresa", revision: 3 } }));
    expect(changes().snapshot.people[0].employee).toEqual({ ...fixture().people[0].employee, name: "Nome atualizado" });
    expect(changes().snapshot.people[1]).toEqual(fixture().people[1]);
    expect(db.audit).toHaveBeenCalledExactlyOnceWith({
      data: {
        userId: null,
        action: "UPDATE_PERSON",
        entity: "EscalaWorkforce",
        entityId: "empresa",
        metadata: { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: "sessao", branchCode: "02", previousRevision: 3, revision: 4 },
      },
    });
  });

  it("permite ao administrador editar pessoa de outra filial, mas não permite ao operador", async () => {
    const other = { ...target, branchCode: "03", registration: "0008", action: "UPDATE_PERSON", role: "Caixa" };
    await expect(readEscalaWorkforceBranch(operator, "03")).rejects.toMatchObject({ status: 403 });
    await expect(editEscalaWorkforce(operator, other)).rejects.toMatchObject({ status: 403 });
    expect(db.find).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    await expect(editEscalaWorkforce(admin, other)).resolves.toEqual({ revision: 4, changed: true });
    expect(changes().snapshot.people[1].employee.role).toBe("Caixa");
  });

  it("não permite usar a concessão para alcançar matrícula vinculada à outra filial", async () => {
    await expect(
      editEscalaWorkforce(operator, { ...target, registration: "0008", action: "DISMISS_PERSON", dismissedFrom: "2026-12-20" }),
    ).rejects.toMatchObject({ status: 404, code: "ESCALA_WORKFORCE_PERSON_NOT_FOUND" });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.audit).not.toHaveBeenCalled();
  });

  it("revalida a concessão da sessão antes de acessar a base", async () => {
    db.session.mockResolvedValueOnce({ ...session(), revokedAt: new Date() });
    await expect(editEscalaWorkforce(operator, { ...target, action: "UPDATE_PERSON", name: "Outro nome" })).rejects.toMatchObject({ status: 401 });
    expect(db.find).not.toHaveBeenCalled();
  });

  it("recusa revisão antiga e não audita uma escrita perdida na comparação atômica", async () => {
    const action = { ...target, action: "UPDATE_PERSON", name: "Outro nome" };
    await expect(editEscalaWorkforce(operator, { ...action, expectedRevision: 2 })).rejects.toMatchObject({ status: 409, code: "ESCALA_WORKFORCE_STALE" });
    expect(db.update).not.toHaveBeenCalled();
    db.update.mockResolvedValueOnce({ count: 0 });
    await expect(editEscalaWorkforce(operator, action)).rejects.toMatchObject({ status: 409, code: "ESCALA_WORKFORCE_STALE" });
    expect(db.audit).not.toHaveBeenCalled();
  });

  it("não atualiza a revisão nem cria auditoria em edição idêntica", async () => {
    await expect(editEscalaWorkforce(operator, { ...target, action: "UPDATE_PERSON", name: "Pessoa A" })).resolves.toEqual({ revision: 3, changed: false });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.audit).not.toHaveBeenCalled();
  });

  it("permite fechar manualmente afastamento importado, com retorno no primeiro dia disponível", async () => {
    await expect(editEscalaWorkforce(operator, { ...target, action: "SET_RETURN_DATE", startDate, returnDate: "2026-12-12" })).resolves.toEqual({
      revision: 4,
      changed: true,
    });
    // A origem importada permanece: fechar o afastamento não libera a retirada dele.
    expect(changes().snapshot.absences).toEqual([{ registration: "0007", startDate, endDate: "2026-12-11", source: "FPHI105" }, fixture().absences[1]]);
    expect(changes().snapshot.people).toEqual(fixture().people);
  });

  it.each([
    ["lançar outro com o mesmo início", { action: "SET_ABSENCE", startDate, endDate: "2026-12-10" }],
    ["mudar o retorno já informado", { action: "SET_RETURN_DATE", startDate, returnDate: "2026-12-10" }],
    ["retirar depois de fechado", { action: "REMOVE_ABSENCE", startDate }],
  ])("não deixa o operador, num afastamento importado, %s", async (_label, command) => {
    const imported = fixture();
    imported.absences[0] = { ...imported.absences[0], endDate: "2026-12-11" };
    db.find.mockResolvedValue({ revision: 3, snapshot: imported });
    await expect(editEscalaWorkforce(operator, { ...target, ...command })).rejects.toMatchObject({ status: 403, code: "ESCALA_ACTION_FORBIDDEN" });
    expect(db.update).not.toHaveBeenCalled();
  });

  /** O operador informa o retorno de um afastamento importado; a auditoria gravada fica consultável. */
  async function informReturn() {
    db.auditFind.mockImplementation(
      async ({ where }) => db.audit.mock.calls.find(([call]) => call.data.metadata.returnKey === where.metadata.equals)?.[0].data ?? null,
    );
    await editEscalaWorkforce(operator, { ...target, action: "SET_RETURN_DATE", startDate, returnDate: "2026-12-12" });
    db.find.mockResolvedValue({ revision: 4, snapshot: changes().snapshot });
    return { ...target, expectedRevision: 4 };
  }

  it.each([
    ["o retorno", { action: "SET_RETURN_DATE", startDate, returnDate: "2026-12-10" }, "2026-12-09"],
    [
      "o intervalo, mantendo o início",
      { action: "SET_ABSENCE", previousStartDate: startDate, startDate, endDate: "2026-12-15", reason: "MEDICAL_CERTIFICATE" },
      "2026-12-15",
    ],
  ])("deixa o operador corrigir %s que ele mesmo informou, sem perder a origem importada", async (_label, command, endDate) => {
    const next = await informReturn();
    await expect(editEscalaWorkforce(operator, { ...next, ...command })).resolves.toEqual({ revision: 5, changed: true });
    expect(changes().snapshot.absences[0]).toMatchObject({ registration: "0007", startDate, endDate, source: "FPHI105" });
  });

  it.each([
    ["retirar o afastamento", { action: "REMOVE_ABSENCE", startDate }],
    ["mudar o início", { action: "SET_ABSENCE", previousStartDate: startDate, startDate: "2026-12-08", endDate: "2026-12-11" }],
  ])("continua sem deixar o operador %s depois de informar o retorno", async (_label, command) => {
    const next = await informReturn();
    await expect(editEscalaWorkforce(operator, { ...next, ...command })).rejects.toMatchObject({ status: 403, code: "ESCALA_ACTION_FORBIDDEN" });
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it("não sobrescreve um afastamento existente quando o pedido é de um novo", async () => {
    await expect(editEscalaWorkforce(admin, { ...target, action: "SET_ABSENCE", startDate, endDate: "2026-12-10" })).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_WORKFORCE_CONFLICTING_ABSENCE",
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("marca desligamento como primeiro dia inativo sem alterar a matrícula ou apagar afastamentos", async () => {
    await expect(editEscalaWorkforce(operator, { ...target, action: "DISMISS_PERSON", dismissedFrom: "2026-12-21" })).resolves.toEqual({
      revision: 4,
      changed: true,
    });
    expect(changes().snapshot.people[0]).toEqual({ ...fixture().people[0], dismissedFrom: "2026-12-21" });
    expect(changes().snapshot.absences).toEqual(fixture().absences);
  });

  it("altera as datas de um afastamento sem duplicá-lo e mantém o término inclusivo", async () => {
    await expect(
      editEscalaWorkforce(admin, { ...target, action: "SET_ABSENCE", previousStartDate: startDate, startDate: "2026-12-10", endDate: "2026-12-12" }),
    ).resolves.toEqual({ revision: 4, changed: true });
    expect(changes().snapshot.absences).toEqual([
      { registration: "0007", startDate: "2026-12-10", endDate: "2026-12-12", source: "MANUAL" },
      fixture().absences[1],
    ]);
  });

  it("grava o motivo informado no novo afastamento e preserva o motivo anterior quando nenhum é enviado", async () => {
    await expect(
      editEscalaWorkforce(admin, { ...target, action: "SET_ABSENCE", startDate: "2027-01-02", endDate: "2027-01-31", reason: "VACATION" }),
    ).resolves.toEqual({ revision: 4, changed: true });
    expect(changes().snapshot.absences).toContainEqual({
      registration: "0007",
      startDate: "2027-01-02",
      endDate: "2027-01-31",
      source: "MANUAL",
      reason: "VACATION",
    });
    const reasoned = fixture();
    reasoned.absences[0] = { ...reasoned.absences[0], reason: "MEDICAL_CERTIFICATE" };
    db.find.mockResolvedValue({ revision: 3, snapshot: reasoned });
    await expect(
      editEscalaWorkforce(admin, { ...target, action: "SET_ABSENCE", previousStartDate: startDate, startDate: "2026-12-10", endDate: "2026-12-12" }),
    ).resolves.toEqual({ revision: 4, changed: true });
    expect(changes().snapshot.absences[0]).toMatchObject({ startDate: "2026-12-10", reason: "MEDICAL_CERTIFICATE" });
    await expect(
      editEscalaWorkforce(admin, {
        ...target,
        action: "SET_ABSENCE",
        previousStartDate: startDate,
        startDate,
        endDate: reasoned.absences[0].endDate,
        reason: "ABSENCE",
      }),
    ).resolves.toEqual({ revision: 4, changed: true });
    expect(changes().snapshot.absences[0]).toMatchObject({ reason: "ABSENCE" });
  });

  it("impede o operador de alterar afastamento importado ou setor, cargo e admissão, mas permite afastamento manual", async () => {
    await expect(
      editEscalaWorkforce(operator, { ...target, action: "SET_ABSENCE", previousStartDate: startDate, startDate: "2026-12-10", endDate: "2026-12-12" }),
    ).rejects.toMatchObject({ status: 403, code: "ESCALA_ACTION_FORBIDDEN" });
    await expect(editEscalaWorkforce(operator, { ...target, action: "REMOVE_ABSENCE", startDate })).rejects.toMatchObject({
      status: 403,
      code: "ESCALA_ACTION_FORBIDDEN",
    });
    await expect(editEscalaWorkforce(operator, { ...target, action: "UPDATE_PERSON", sector: "Frios" })).rejects.toMatchObject({
      status: 403,
      code: "ESCALA_ACTION_FORBIDDEN",
    });
    expect(db.update).not.toHaveBeenCalled();
    const manual = fixture();
    manual.absences[0] = { ...manual.absences[0], source: "MANUAL" };
    db.find.mockResolvedValue({ revision: 3, snapshot: manual });
    await expect(
      editEscalaWorkforce(operator, { ...target, action: "SET_ABSENCE", previousStartDate: startDate, startDate: "2026-12-10", endDate: "2026-12-12" }),
    ).resolves.toEqual({ revision: 4, changed: true });
  });

  it("recusa tentativa de alterar matrícula, filial ou jornada por campos extras", async () => {
    await expect(editEscalaWorkforce(operator, { ...target, action: "UPDATE_PERSON", newRegistration: "0009", weeklyHours: 42 })).rejects.toMatchObject({
      status: 422,
      code: "ESCALA_WORKFORCE_INVALID_COMMAND",
    });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("exige administrador no FPHI105 mesmo com concessão nominal forjada", async () => {
    const nominal = session();
    nominal.operator.branchGrants[0].capabilities.push("import.manage");
    db.session.mockResolvedValue(nominal);
    await expect(previewEscalaWorkforceFphi105(operator, report())).rejects.toMatchObject({ status: 403 });
    await expect(confirmEscalaWorkforceFphi105(operator, report(), { expectedRevision: 3, impactHash: "a".repeat(64) })).rejects.toMatchObject({ status: 403 });
    expect(db.find).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it("confirma uma prévia FPHI105, fecha o mesmo evento e preserva o registro ausente do relatório", async () => {
    const file = report();
    const preview = await previewEscalaWorkforceFphi105(admin, file);
    expect(preview).toEqual({
      revision: 3,
      impactHash: expect.stringMatching(/^[a-f\d]{64}$/),
      rowCount: 1,
      openRowCount: 0,
      changed: true,
      canApply: true,
      requiresRemovalConfirmation: false,
      recordsByBranch: [{ branchCode: "02", rowCount: 1, openRowCount: 0 }],
      impactByBranch: [{ branchCode: "02", added: 0, removed: 0, transferredIn: 0, transferredOut: 0, replacedAbsences: 1 }],
    });
    expect(db.update).not.toHaveBeenCalled();
    await expect(confirmEscalaWorkforceFphi105(admin, file, { expectedRevision: preview.revision, impactHash: preview.impactHash })).resolves.toEqual({
      revision: 4,
      changed: true,
    });
    expect(changes().snapshot.absences).toEqual([{ registration: "0007", startDate, endDate: "2026-12-11", source: "FPHI105" }, fixture().absences[1]]);
    expect(db.audit).toHaveBeenCalledExactlyOnceWith({
      data: {
        userId: "admin",
        action: "IMPORT_FPHI105",
        entity: "EscalaWorkforce",
        entityId: "empresa",
        metadata: { rowCount: 1, previousRevision: 3, revision: 4 },
      },
    });
  });

  it("pula matrícula fora da Base Global no FPHI105, lista a linha e aplica o restante", async () => {
    const secondRow = report("", "03").toString().split("\r\n").slice(2).join("\r\n").replace('"0007"', '"0099"').replace('"09/12/2026"', '"21/12/2026"');
    const file = Buffer.from(`${report().toString()}\r\n${secondRow}`);
    const summary = await previewEscalaWorkforceFphi105(admin, file);
    expect(summary).toMatchObject({
      rowCount: 1,
      unknownRegistrationRows: [{ line: 8, registration: "0099" }],
      recordsByBranch: [{ branchCode: "02", rowCount: 1, openRowCount: 0 }],
    });
    await expect(confirmEscalaWorkforceFphi105(admin, file, { expectedRevision: summary.revision, impactHash: summary.impactHash })).resolves.toEqual({
      revision: 4,
      changed: true,
    });
    expect(changes().snapshot.absences.map(item => item.registration)).toEqual(["0007", "0008"]);
    await expect(previewEscalaWorkforceFphi105(admin, Buffer.from(report().toString().replace('"0007"', '"0099"')))).rejects.toMatchObject({
      status: 422,
      code: "ESCALA_WORKFORCE_UNKNOWN_REGISTRATION",
    });
  });

  it("confere e aplica um único FPHI105 de várias filiais da empresa vinculada", async () => {
    const secondRow = report("", "03").toString().split("\r\n").slice(2).join("\r\n").replace('"0007"', '"0008"').replace('"09/12/2026"', '"21/12/2026"');
    const file = Buffer.from(`${report().toString()}\r\n${secondRow}`);
    const summary = await previewEscalaWorkforceFphi105(admin, file);
    expect(summary).toMatchObject({
      rowCount: 2,
      openRowCount: 1,
      recordsByBranch: [
        { branchCode: "02", rowCount: 1, openRowCount: 0 },
        { branchCode: "03", rowCount: 1, openRowCount: 1 },
      ],
    });
    expect(summary.impactByBranch.map(branch => branch.branchCode)).toEqual(["02"]);
    expect(db.update).not.toHaveBeenCalled();
    await expect(confirmEscalaWorkforceFphi105(admin, file, { expectedRevision: summary.revision, impactHash: summary.impactHash })).resolves.toEqual({
      revision: 4,
      changed: true,
    });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(changes().snapshot.absences).toEqual(
      expect.arrayContaining([
        { registration: "0007", startDate, endDate: "2026-12-11", source: "FPHI105" },
        fixture().absences[1],
        { registration: "0008", startDate: "2026-12-21", endDate: null, source: "FPHI105" },
      ]),
    );
  });

  it("recusa a confirmação com outro arquivo ou revisão e não grava", async () => {
    const preview = await previewEscalaWorkforceFphi105(admin, report());
    const confirmation = { expectedRevision: preview.revision, impactHash: preview.impactHash };
    await expect(confirmEscalaWorkforceFphi105(admin, report("12/12/2026"), confirmation)).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_WORKFORCE_PREVIEW_CHANGED",
    });
    await expect(confirmEscalaWorkforceFphi105(admin, report(), { ...confirmation, expectedRevision: 2 })).rejects.toMatchObject({
      status: 409,
      code: "ESCALA_WORKFORCE_STALE",
    });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.audit).not.toHaveBeenCalled();
  });

  it("aplica as linhas válidas e lista a linha incompleta em vez de recusar o arquivo todo", async () => {
    const preview = await previewEscalaWorkforceFphi105(admin, Buffer.concat([report(), Buffer.from("\r\n0001,1,0008")]));
    expect(preview).toMatchObject({ rowCount: 1, canApply: true, ignoredRowCount: 1 });
    expect("ignoredRows" in preview && preview.ignoredRows?.[0]).toMatchObject({ message: expect.stringContaining("Faltam colunas") });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("recusa relatório inteiro conflitante com a filial da matrícula", async () => {
    await expect(previewEscalaWorkforceFphi105(admin, report("", "03"))).rejects.toMatchObject({
      status: 422,
      code: "ESCALA_WORKFORCE_AMBIGUOUS_REGISTRATION",
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("recusa FPHI105 de outra empresa ou quando ainda falta vincular a origem oficial", async () => {
    const changed = Buffer.from(report().toString().replaceAll("0001", "0002"));
    await expect(previewEscalaWorkforceFphi105(admin, changed)).rejects.toMatchObject({
      code: "ESCALA_WORKFORCE_SOURCE_COMPANY_MISMATCH",
      status: 422,
    });
    const unbound = fixture();
    delete unbound.sourceCompanyCode;
    db.find.mockResolvedValue({ revision: 3, snapshot: unbound });
    await expect(previewEscalaWorkforceFphi105(admin, report())).rejects.toMatchObject({
      code: "ESCALA_WORKFORCE_SOURCE_COMPANY_REQUIRED",
      status: 409,
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("orienta quando o FPHI105 reúne empresas distintas, mesmo com a mesma matrícula", async () => {
    const otherCompany = report("11/12/2026", "03").toString().replaceAll("0001", "0002");
    const file = Buffer.from(`${report().toString()}\r\n${otherCompany}`);
    await expect(previewEscalaWorkforceFphi105(admin, file)).rejects.toMatchObject({
      code: "ESCALA_WORKFORCE_MULTIPLE_SOURCE_COMPANIES",
      status: 422,
      message: expect.stringContaining("Exporte só a empresa desta base"),
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("confirma os afastamentos do FPHI105 sem projetar faltas da folha ou do ponto", async () => {
    const attendance = report("").toString().replace('"09/12/2026"', '"10/12/2026"').replace('"2","Férias"', '"15","Faltas"');
    await expect(previewEscalaWorkforceFphi105(admin, Buffer.from(attendance))).rejects.toMatchObject({
      status: 422,
      code: "ESCALA_WORKFORCE_UNREVIEWABLE_IMPORT",
      message: expect.stringContaining("somente faltas"),
    });
    const attendanceRow = attendance.split("\r\n").at(-1);
    const combined = Buffer.from(`${report().toString()}\r\n${attendanceRow}`);
    const preview = await previewEscalaWorkforceFphi105(admin, combined);
    expect(preview).toMatchObject({ rowCount: 1, ignoredAttendanceRows: 1, openRowCount: 0, canApply: true });
    expect(db.update).not.toHaveBeenCalled();
    await expect(confirmEscalaWorkforceFphi105(admin, combined, { expectedRevision: 3, impactHash: preview.impactHash })).resolves.toEqual({
      revision: 4,
      changed: true,
    });
    expect(changes().snapshot.absences).toEqual([
      { registration: "0007", startDate, endDate: "2026-12-11", source: "FPHI105" },
      { registration: "0008", startDate, endDate: null, source: "MANUAL" },
    ]);
    await expect(previewEscalaWorkforceFphi105(admin, Buffer.from(`${report().toString()}\r\n${attendance.replaceAll("0001", "0002")}`))).rejects.toMatchObject(
      { status: 422, code: "ESCALA_WORKFORCE_MULTIPLE_SOURCE_COMPANIES" },
    );
  });

  it("lista quem sumiu do arquivo novo com o último dia sugerido e desliga com a data ajustada, mantendo o histórico", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
    try {
      const rows = [
        ["0001", "-", "Empresa sintética", "Pág.:", "1"],
        ["Quadro de Horários"],
        ["", "Nome", "Cargo", "Horário"],
        ["02.01 , FILIAL SINTÉTICA, CAIXA"],
        ["Horário:", "0026", "-", "Diurno"],
        ["0010", "-", "Pessoa nova", "Operador", "08:00", "-", "12:00", "13:00", "-", "17:24"],
        ["Sábado:", "08:00", "-", "12:00", "13:00", "-", "17:24"],
      ];
      const file = Buffer.from(rows.map(row => row.map(value => JSON.stringify(value)).join(",")).join("\r\n"));
      db.catalogList.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044 }]);
      const employeeDetails = [{ branchCode: "02", registration: "0010", sex: "F", activeFrom: "2026-12-01" }];
      const preview = await importEscalaWorkforce(admin, { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", employeeDetails }, file);
      if (!("preview" in preview) || !preview.preview) throw new Error("Prévia ausente");
      expect(preview.preview).toMatchObject({
        requiresRemovalConfirmation: true,
        removedPeople: [{ branchCode: "02", registration: "0007", name: "Pessoa A", activeFrom: "2026-12-01", suggestedLastDay: "2026-12-01" }],
      });
      await expect(
        importEscalaWorkforce(
          admin,
          {
            action: "IMPORT_APPLY",
            purpose: "EMPLOYEES",
            expectedRevision: 3,
            impactHash: preview.preview.impactHash,
            confirmRemovals: true,
            employeeDetails,
            dismissals: [{ registration: "0099", lastDay: "2026-12-10" }],
          },
          file,
        ),
      ).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_PREVIEW_CHANGED" });
      await expect(
        importEscalaWorkforce(
          admin,
          {
            action: "IMPORT_APPLY",
            purpose: "EMPLOYEES",
            expectedRevision: 3,
            impactHash: preview.preview.impactHash,
            confirmRemovals: true,
            employeeDetails,
            dismissals: [{ registration: "0007", lastDay: "2026-12-10" }],
          },
          file,
        ),
      ).resolves.toEqual({ revision: 4, changed: true });
      const removed = changes().snapshot.people.find(person => person.employee.registration === "0007");
      expect(removed).toMatchObject({ listed: false, dismissedFrom: "2026-12-11", employee: { id: "pessoa-a" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lista por pessoa quem mudou de cargo ou setor, com o valor antigo e o novo", async () => {
    // Pessoa A (0007) está cadastrada como Atendente no setor Caixa.
    const rows = [
      ["0001", "-", "Empresa sintética", "Pág.:", "1"],
      ["Quadro de Horários"],
      ["", "Nome", "Cargo", "Horário"],
      ["02.01 , FILIAL SINTÉTICA, DEPOSITO"],
      ["Horário:", "0026", "-", "Diurno"],
      ["0007", "-", "Pessoa A", "Conferente", "08:00", "-", "12:00", "13:00", "-", "17:24"],
      ["Sábado:", "08:00", "-", "12:00", "13:00", "-", "17:24"],
    ];
    const file = Buffer.from(rows.map(row => row.map(value => JSON.stringify(value)).join(",")).join("\r\n"));
    db.catalogList.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044 }]);
    const preview = await importEscalaWorkforce(admin, { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES" }, file);
    if (!("preview" in preview) || !preview.preview) throw new Error("Prévia ausente");
    expect((preview.preview as { roleSectorChanges?: unknown }).roleSectorChanges).toEqual([
      {
        branchCode: "02",
        registration: "0007",
        name: "Pessoa A",
        before: { sector: "Caixa", role: "Atendente" },
        after: { sector: "DEPOSITO", role: "Conferente" },
      },
    ]);
  });

  it("reaproveita o sexo já salvo nos planejamentos da filial e só pede o que falta", async () => {
    const rows = [
      ["0001", "-", "Empresa sintética", "Pág.:", "1"],
      ["Quadro de Horários"],
      ["", "Nome", "Cargo", "Horário"],
      ["02.01 , FILIAL SINTÉTICA, CAIXA"],
      ["Horário:", "0026", "-", "Diurno"],
      ["0010", "-", "Pessoa nova", "Operador", "08:00", "-", "12:00", "13:00", "-", "17:24"],
      ["Sábado:", "08:00", "-", "12:00", "13:00", "-", "17:24"],
    ];
    const file = Buffer.from(rows.map(row => row.map(value => JSON.stringify(value)).join(",")).join("\r\n"));
    db.catalogList.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044 }]);
    db.trainingPeers.mockImplementation(async (query: { select?: { id?: boolean } }) => (query.select?.id ? [{ id: "plan-1", revision: 2 }] : []));
    db.revisions.mockResolvedValue([
      {
        input: {
          branchCode: "02",
          employees: [
            { registration: "0010", sex: "F" },
            { registration: "0011", sex: "M" },
          ],
        },
      },
    ]);
    const employeeDetails = [{ branchCode: "02", registration: "0010", activeFrom: "2026-12-01" }];
    const preview = await importEscalaWorkforce(admin, { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", employeeDetails }, file);
    if (!("preview" in preview) || !preview.preview) throw new Error("Prévia ausente");
    expect("missingEmployeeDetails" in preview.preview).toBe(false);
    await expect(
      importEscalaWorkforce(
        admin,
        { action: "IMPORT_APPLY", purpose: "EMPLOYEES", expectedRevision: 3, impactHash: preview.preview.impactHash, confirmRemovals: true, employeeDetails },
        file,
      ),
    ).resolves.toEqual({ revision: 4, changed: true });
    expect(changes().snapshot.people.find(person => person.employee.registration === "0010")?.employee).toMatchObject({ sex: "F", activeFrom: "2026-12-01" });
  });

  it("fecha pela filial anterior o mesmo afastamento após transferência confirmada e projeta o retorno apenas no destino", async () => {
    const file = transferReport();
    db.catalogList.mockResolvedValue([{ code: 1500, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044 }]);
    const employeeDetails = [{ branchCode: "02", registration: "0010", sex: "F", activeFrom: "2026-12-01" }];
    const preview = await importEscalaWorkforce(admin, { action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", employeeDetails }, file);
    if (!("preview" in preview) || !preview.preview) throw new Error("Prévia de transferência ausente");
    await expect(
      importEscalaWorkforce(
        admin,
        { action: "IMPORT_APPLY", purpose: "EMPLOYEES", expectedRevision: 3, impactHash: preview.preview.impactHash, confirmRemovals: true, employeeDetails },
        file,
      ),
    ).resolves.toEqual({ revision: 4, changed: true });
    const transferred = changes();
    expect(transferred.snapshot.people.find(person => person.employee.registration === "0007")).toMatchObject({
      branchCode: "03",
      previousBranchCodes: ["02"],
      employee: { id: "pessoa-a", activeFrom: "2026-12-01" },
    });
    db.find.mockResolvedValue(transferred);
    const returned = await previewEscalaWorkforceFphi105(admin, report());
    await expect(confirmEscalaWorkforceFphi105(admin, report(), { expectedRevision: 4, impactHash: returned.impactHash })).resolves.toEqual({
      revision: 5,
      changed: true,
    });
    const final = changes();
    const origin = projectEscalaWorkforceDraft(final.snapshot, "02", "2026-12-01", "2026-12-31");
    const destination = projectEscalaWorkforceDraft(final.snapshot, "03", "2026-12-01", "2026-12-31");
    expect(origin.employees.map(person => person.registration)).toEqual(["0010"]);
    expect(origin.absenceDates.has("0007")).toBe(false);
    expect(destination.absenceDates.get("0007")).toEqual(new Set(["2026-12-09", "2026-12-10", "2026-12-11"]));
    db.find.mockResolvedValue(final);
    const snapshot = await readEscalaWorkforceBranch(admin, "03");
    expect(snapshot.people.find(person => person.employee.registration === "0007")).not.toHaveProperty("previousBranchCodes");
    expect(await previewEscalaWorkforceFphi105(admin, report())).toMatchObject({ changed: false });
  });

  it("não aceita nova ausência, filial desconhecida ou duas filiais para o mesmo evento", async () => {
    const snapshot = fixture();
    snapshot.people[0].branchCode = "03";
    snapshot.people[0].previousBranchCodes = ["02"];
    db.find.mockResolvedValue({ revision: 4, snapshot });
    const unknownEvent = Buffer.from(report().toString().replace("09/12/2026", "10/12/2026"));
    const [, , section, header, row] = report("11/12/2026", "03").toString().split("\r\n");
    const ambiguous = Buffer.concat([report(), Buffer.from(`\r\n${section}\r\n${header}\r\n${row}`)]);
    for (const bad of [unknownEvent, report("11/12/2026", "04"), report("")]) {
      await expect(previewEscalaWorkforceFphi105(admin, bad)).rejects.toMatchObject({ status: 422, code: "ESCALA_WORKFORCE_AMBIGUOUS_REGISTRATION" });
    }
    // Two branches for the same event only leave out the conflicting row; the valid one is still reviewed.
    await expect(previewEscalaWorkforceFphi105(admin, ambiguous)).resolves.toMatchObject({ ignoredRowCount: 1, rowCount: 1, canApply: true });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("não grava a reimportação idêntica nem muda uma data de retorno por ausência dessa data no relatório", async () => {
    const snapshot = fixture();
    snapshot.absences[0].endDate = "2026-12-11";
    snapshot.absences[0].source = "MANUAL";
    db.find.mockResolvedValue({ revision: 3, snapshot });
    for (const file of [report(), report("")]) {
      const preview = await previewEscalaWorkforceFphi105(admin, file);
      expect(preview.changed).toBe(false);
      await expect(confirmEscalaWorkforceFphi105(admin, file, { expectedRevision: preview.revision, impactHash: preview.impactHash })).resolves.toEqual({
        revision: 3,
        changed: false,
      });
    }
    expect(db.update).not.toHaveBeenCalled();
    expect(db.audit).not.toHaveBeenCalled();
  });
});

describe("sugestão do último dia dos removidos", () => {
  it("usa o mês de São Paulo, não o de UTC", async () => {
    const { lastDayOfPreviousMonth } = await import("./global-workforce-service");
    // 31/12/2026 23:00 em São Paulo já é 01/01/2027 02:00 em UTC.
    expect(lastDayOfPreviousMonth(new Date("2027-01-01T02:00:00Z"))).toBe("2026-11-30");
    expect(lastDayOfPreviousMonth(new Date("2027-01-01T04:00:00Z"))).toBe("2026-12-31");
  });
});
