import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import type { EscalaInput } from "@/lib/escalas/types";
import { dbFake } from "@/test/db-fake";
import { GET, POST, PUT } from "./route";

const mocks = vi.hoisted(() => ({
  guard: vi.fn(),
  limit: vi.fn(),
  getEscala: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: mocks.guard }));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: mocks.limit,
}));
vi.mock("@/lib/escalas/workspace/service", async original => ({
  ...(await original<typeof import("@/lib/escalas/workspace/service")>()),
  getEscala: mocks.getEscala,
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
const { models } = dbFake;
const database = {
  policy: models.EscalaModuleAccessPolicy.first,
  user: models.User.first,
  users: models.User.all,
  revision: models.EscalaRevision.first,
  revisions: models.EscalaRevision.all,
  events: models.AuditLog.all,
  audit: models.AuditLog.create,
  updateWorkspace: models.EscalaWorkspace.updateAndCount,
  createRevision: models.EscalaRevision.create,
};

const tenantId = "tenant-a";
const address = "http://localhost/api/escalas/revisoes";
const admin = { tenantId, userId: "admin", admin: true };
const post = (body: unknown) =>
  new Request(address, {
    method: "POST",
    headers: { origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  });

function inputs() {
  const old = newInput("08", "Filial sintética", "2027-01", 42);
  old.employees = [{ ...newEmployee(42), id: "p1", name: "Pessoa sintética", sector: "Loja", registration: "0001", activeFrom: "2026-01-01" }];
  old.assignments = [
    { employeeId: "p1", date: "2027-01-04", kind: "OFF" },
    { employeeId: "p1", date: "2027-01-05", kind: "OFF" },
  ];
  const now: EscalaInput = structuredClone(old);
  now.branchName = "Filial renomeada";
  now.assignments = [
    { employeeId: "p1", date: "2027-01-06", kind: "OFF" },
    { employeeId: "p1", date: "2027-01-05", kind: "ABSENCE" },
  ];
  return { old, now };
}

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  mocks.guard.mockImplementation(async () => ({ ok: true, actor: { ...admin } }));
  mocks.limit.mockResolvedValue(null);
  database.policy.mockResolvedValue({ tenantId, mode: "SCOPED", version: 1 });
  database.user.mockImplementation(async ({ where }) => ({ ...where, status: "ACTIVE", role: "ADMIN", securityVersion: 1 }));
});

describe("histórico e restauração de revisões", () => {
  it("lista as revisões da mais nova para a mais antiga, com autor e tipo de alteração", async () => {
    const { now } = inputs();
    mocks.getEscala.mockResolvedValue({ id: "w", revision: 4, status: "DRAFT", input: now });
    database.revisions.mockResolvedValue([
      { revision: 4, status: "DRAFT", createdAt: new Date("2026-12-16T12:04:00Z"), autosave: true, createdById: "admin" },
      { revision: 3, status: "PUBLISHED", createdAt: new Date("2026-12-16T12:03:00Z"), autosave: false, createdById: "admin" },
      { revision: 1, status: "DRAFT", createdAt: new Date("2026-12-16T12:00:00Z"), autosave: false, createdById: null },
    ]);
    database.users.mockResolvedValue([{ id: "admin", name: "Administração" }]);
    database.events.mockResolvedValue([{ action: "PUBLISH", metadata: { tenantId, revision: 3 } }]);
    const response = await GET(new Request(`${address}?id=w`));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      revision: 4,
      status: "DRAFT",
      revisions: [
        expect.objectContaining({ revision: 4, current: true, action: "Salvamento automático", author: "Administração" }),
        expect.objectContaining({ revision: 3, status: "PUBLISHED", current: false, action: "Publicação" }),
        expect.objectContaining({ revision: 1, action: "Criação", author: null }),
      ],
    });
    expect(database.revisions).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId, workspaceId: "w" }, orderBy: { revision: "desc" } }));
    expect(database.users).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId, id: { in: ["admin"] } } }));
  });

  it("restaura a revisão escolhida como novo rascunho, mantendo os afastamentos atuais e registrando auditoria", async () => {
    const { old, now } = inputs();
    mocks.getEscala
      .mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now })
      .mockResolvedValueOnce({ id: "w", revision: 5, status: "DRAFT", input: now });
    database.revision.mockImplementation(async ({ where }) => {
      const revision = where.revision;
      return revision === 4 ? { input: now, approvedPolicyVersionId: "policy" } : revision === 2 ? { input: old, approvedPolicyVersionId: "policy" } : null;
    });
    database.updateWorkspace.mockResolvedValue(1);
    const response = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({ revision: 5, restoredFrom: 2 }));
    expect(database.updateWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "w", tenantId, branchCode: "08", revision: 4, status: "DRAFT" },
        data: expect.objectContaining({ revision: 5 }),
      }),
    );
    const created = database.createRevision.mock.calls[0][0].data;
    expect(created).toEqual(
      expect.objectContaining({ tenantId, workspaceId: "w", revision: 5, status: "DRAFT", approvedPolicyVersionId: "policy", createdById: "admin" }),
    );
    expect(created.input.branchName).toBe("Filial renomeada");
    expect(created.input.assignments).toEqual([
      { employeeId: "p1", date: "2027-01-04", kind: "OFF" },
      expect.objectContaining({ employeeId: "p1", date: "2027-01-05", kind: "ABSENCE" }),
    ]);
    expect(database.audit).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "RESTORE_REVISION",
        entity: "EscalaWorkspace",
        entityId: "w",
        metadata: expect.objectContaining({ tenantId, revision: 5, previousRevision: 4, sourceRevision: 2 }),
      }),
    });
  });

  it("não desfaz desligamento, setor nem admissão ao restaurar uma revisão antiga", async () => {
    const { old, now } = inputs();
    old.shifts = [{ id: "diurno", name: "Diurno", segments: [{ start: 480, end: 720, kind: "WORK" }] }];
    old.assignments = [
      { employeeId: "p1", date: "2027-01-03", kind: "OFF" },
      { employeeId: "p1", date: "2027-01-04", kind: "WORK", shiftId: "diurno", locked: true },
      { employeeId: "p1", date: "2027-01-20", kind: "WORK", shiftId: "diurno", locked: true },
    ];
    now.shifts = structuredClone(old.shifts);
    now.assignments = [];
    now.employees = [{ ...now.employees[0], sector: "Depósito", role: "Repositor", activeFrom: "2027-01-04", activeUntil: "2027-01-10" }];
    mocks.getEscala
      .mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now })
      .mockResolvedValueOnce({ id: "w", revision: 5, status: "DRAFT", input: now });
    database.revision.mockImplementation(async ({ where }) => ({
      input: where.revision === 4 ? now : old,
      approvedPolicyVersionId: null,
    }));
    database.updateWorkspace.mockResolvedValue(1);
    const response = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(response.status).toBe(200);
    const { input } = database.createRevision.mock.calls[0][0].data;
    expect(input.employees[0]).toEqual(
      expect.objectContaining({
        sector: "Depósito",
        role: "Repositor",
        activeFrom: "2027-01-04",
        activeUntil: "2027-01-10",
      }),
    );
    expect(input.assignments.map((day: { date: string }) => day.date)).toEqual(["2027-01-04"]);
    expect(input.needsRegeneration).toBe(true);
  });

  /** Restaura a revisão 2 (`old`) sobre a atual (`now`) e devolve o rascunho gravado. */
  async function restored(old: EscalaInput, now: EscalaInput) {
    mocks.getEscala
      .mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now })
      .mockResolvedValueOnce({ id: "w", revision: 5, status: "DRAFT", input: now });
    database.revision.mockImplementation(async ({ where }) => ({ input: where.revision === 4 ? now : old, approvedPolicyVersionId: null }));
    database.updateWorkspace.mockResolvedValue(1);
    const response = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(response.status).toBe(200);
    return database.createRevision.mock.calls[0][0].data.input as EscalaInput;
  }

  const fourHours = { id: "quatro", name: "Diurno 04:00", segments: [{ start: 480, end: 720, kind: "WORK" as const }] };
  const partial = { journey: "24H" as const, shiftIds: ["quatro"], originalShiftIds: ["quatro"], scheduleMode: "TIMED" as const };

  it("mantém a jornada parcial de hoje, com os horários dela, e pede nova proposta", async () => {
    const { old, now } = inputs();
    old.employees[0].shiftIds = ["turno-inicial"];
    old.assignments = [{ employeeId: "p1", date: "2027-01-04", kind: "WORK", shiftId: "turno-inicial" }];
    now.assignments = [];
    now.shifts = [...now.shifts, fourHours];
    Object.assign(now.employees[0], partial);
    const input = await restored(old, now);
    expect(input.employees[0]).toEqual(expect.objectContaining(partial));
    expect(input.shifts.map(shift => shift.id)).toEqual(expect.arrayContaining(["turno-inicial", "quatro"]));
    expect(input.assignments).toEqual(old.assignments);
    expect(input.needsRegeneration).toBe(true);
    expect(input.generationBasis).toBeUndefined();
  });

  it("não devolve uma jornada parcial que a pessoa já não tem", async () => {
    const { old, now } = inputs();
    old.shifts = [...old.shifts, fourHours];
    Object.assign(old.employees[0], partial);
    now.employees[0].shiftIds = ["turno-inicial"];
    const input = await restored(old, now);
    expect(input.employees[0].journey).toBeUndefined();
    expect(input.employees[0].originalShiftIds).toBeUndefined();
    expect(input.employees[0].shiftIds).toEqual(["turno-inicial"]);
    expect(input.needsRegeneration).toBe(true);
  });

  it.each([
    ["contrato individual", { weeklyHours: 40 as const, weeklyHoursMode: "INDIVIDUAL" as const }, { weeklyHours: 40, weeklyHoursMode: "INDIVIDUAL" }],
    ["parcial de 40h", { journey: "40H" as const, weeklyHours: 40 as const, weeklyHoursMode: "INDIVIDUAL" as const }, { journey: "40H", weeklyHours: 40 }],
  ])("mantém a carga semanal de hoje: %s", async (_, current, expected) => {
    const { old, now } = inputs();
    Object.assign(now.employees[0], current);
    const input = await restored(old, now);
    expect(input.employees[0]).toEqual(expect.objectContaining(expected));
    expect(input.needsRegeneration).toBe(true);
  });

  it("volta à carga da revisão para quem segue a jornada da filial", async () => {
    const { old, now } = inputs();
    old.defaultWeeklyHours = 40;
    Object.assign(old.employees[0], { weeklyHours: 40, weeklyHoursMode: "BRANCH" });
    now.employees[0].weeklyHoursMode = "BRANCH";
    const input = await restored(old, now);
    expect(input.defaultWeeklyHours).toBe(40);
    expect(input.employees[0]).toEqual(expect.objectContaining({ weeklyHours: 40, weeklyHoursMode: "BRANCH" }));
    expect(input.needsRegeneration).toBeFalsy();
  });

  it("mantém o horário de folha, o controle de ponto e as exceções que valem hoje para a pessoa", async () => {
    const { old, now } = inputs();
    Object.assign(old.employees[0], { holidayRestStanding: true, allowTwoConsecutiveSundays: true });
    Object.assign(now.employees[0], { scheduleMode: "UNTIMED", sex: "F" });
    const input = await restored(old, now);
    expect(input.employees[0]).toEqual(expect.objectContaining({ scheduleMode: "UNTIMED", sex: "F" }));
    expect(input.employees[0].holidayRestStanding).toBeUndefined();
    expect(input.employees[0].allowTwoConsecutiveSundays).toBeUndefined();
  });

  it("não exige nova proposta quando só a liberação permanente de feriado mudou", async () => {
    const { old, now } = inputs();
    now.employees[0].holidayRestStanding = true;
    const input = await restored(old, now);
    expect(input.employees[0].holidayRestStanding).toBe(true);
    expect(input.needsRegeneration).toBeFalsy();
  });

  it("descarta a prioridade de movimento de um setor que não existe mais na grade restaurada", async () => {
    const { old, now } = inputs();
    old.demands = [];
    old.movementPriorities = [{ startDate: "2027-01-04", endDate: "2027-01-10", sector: "Loja", level: "HIGH" }];
    now.demands = [];
    now.employees = [{ ...now.employees[0], sector: "Depósito" }];
    mocks.getEscala
      .mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now })
      .mockResolvedValueOnce({ id: "w", revision: 5, status: "DRAFT", input: now });
    database.revision.mockImplementation(async ({ where }) => ({
      input: where.revision === 4 ? now : old,
      approvedPolicyVersionId: null,
    }));
    database.updateWorkspace.mockResolvedValue(1);
    const response = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(response.status).toBe(200);
    expect(database.createRevision.mock.calls[0][0].data.input.movementPriorities).toBeUndefined();
  });

  it("não exige nova proposta quando só o nome cadastral mudou", async () => {
    const { old, now } = inputs();
    now.employees = [{ ...now.employees[0], name: "Pessoa renomeada" }];
    mocks.getEscala
      .mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now })
      .mockResolvedValueOnce({ id: "w", revision: 5, status: "DRAFT", input: now });
    database.revision.mockImplementation(async ({ where }) => ({
      input: where.revision === 4 ? now : old,
      approvedPolicyVersionId: null,
    }));
    database.updateWorkspace.mockResolvedValue(1);
    const response = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(response.status).toBe(200);
    const { input } = database.createRevision.mock.calls[0][0].data;
    expect(input.employees[0].name).toBe("Pessoa renomeada");
    expect(input.needsRegeneration).toBeFalsy();
  });

  it("recusa operador, publicação sem reabrir, revisão já removida e equipe da Base Global diferente, sem gravar", async () => {
    const { old, now } = inputs();
    mocks.guard.mockImplementationOnce(async () => ({ ok: true, actor: { tenantId, userId: "operator", admin: false } }));
    expect((await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }))).status).toBe(403);
    mocks.getEscala.mockResolvedValueOnce({ id: "w", revision: 4, status: "PUBLISHED", input: now });
    expect((await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }))).status).toBe(409);
    mocks.getEscala.mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now });
    database.revision.mockImplementation(async ({ where }) => (where.revision === 4 ? { input: now, approvedPolicyVersionId: null } : null));
    const missing = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(missing.status).toBe(404);
    const other = structuredClone(old);
    other.employees = [...other.employees, { ...other.employees[0], id: "p2", registration: "0002" }];
    mocks.getEscala.mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now, workforce: { needsSync: false } });
    database.revision.mockImplementation(async ({ where }) =>
      where.revision === 4 ? { input: now, approvedPolicyVersionId: null } : { input: other, approvedPolicyVersionId: null },
    );
    const team = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(team.status).toBe(409);
    expect((await team.json()).error.code).toBe("ESCALA_REVISION_TEAM_CHANGED");
    mocks.getEscala.mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now });
    expect((await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 4 }))).status).toBe(422);
    expect((await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4 }))).status).toBe(400);
    expect(PUT().status).toBe(405);
    expect(database.createRevision).not.toHaveBeenCalled();
    expect(database.audit).not.toHaveBeenCalled();
  });
});
