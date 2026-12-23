import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import type { EscalaInput } from "@/lib/escalas/types";
import { GET, POST, PUT } from "./route";

const mocks = vi.hoisted(() => ({
  guard: vi.fn(),
  limit: vi.fn(),
  getEscala: vi.fn(),
  policy: vi.fn(),
  user: vi.fn(),
  execute: vi.fn(),
  query: vi.fn(),
  revision: vi.fn(),
  revisions: vi.fn(),
  users: vi.fn(),
  events: vi.fn(),
  audit: vi.fn(),
  updateWorkspace: vi.fn(),
  createRevision: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: mocks.guard }));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: mocks.limit,
}));
vi.mock("@/lib/escalas/service", async original => ({
  ...(await original<typeof import("@/lib/escalas/service")>()),
  getEscala: mocks.getEscala,
}));
vi.mock("@/lib/prisma", () => {
  const database = {
    escalaModuleAccessPolicy: { findUnique: mocks.policy },
    user: { findFirst: mocks.user, findMany: mocks.users },
    $executeRaw: mocks.execute,
    $queryRaw: mocks.query,
    escalaRevision: { findUnique: mocks.revision, findMany: mocks.revisions, create: mocks.createRevision },
    escalaWorkspace: { updateMany: mocks.updateWorkspace },
    auditLog: { findMany: mocks.events, create: mocks.audit },
  };
  return { prisma: { ...database, $transaction: (run: (tx: typeof database) => unknown) => run(database) } };
});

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
  mocks.guard.mockImplementation(async () => ({ ok: true, actor: { ...admin } }));
  mocks.limit.mockResolvedValue(null);
  mocks.policy.mockResolvedValue({ tenantId, mode: "SCOPED", version: 1 });
  mocks.user.mockImplementation(async ({ where }) => ({ ...where, status: "ACTIVE", role: "ADMIN", securityVersion: 1 }));
  mocks.execute.mockResolvedValue(1);
  mocks.query.mockResolvedValue([]);
});

describe("histórico e restauração de revisões", () => {
  it("lista as revisões da mais nova para a mais antiga, com autor e tipo de alteração", async () => {
    const { now } = inputs();
    mocks.getEscala.mockResolvedValue({ id: "w", revision: 4, status: "DRAFT", input: now });
    mocks.revisions.mockResolvedValue([
      { revision: 4, status: "DRAFT", createdAt: new Date("2026-12-16T12:04:00Z"), autosave: true, createdById: "admin" },
      { revision: 3, status: "PUBLISHED", createdAt: new Date("2026-12-16T12:03:00Z"), autosave: false, createdById: "admin" },
      { revision: 1, status: "DRAFT", createdAt: new Date("2026-12-16T12:00:00Z"), autosave: false, createdById: null },
    ]);
    mocks.users.mockResolvedValue([{ id: "admin", name: "Administração" }]);
    mocks.events.mockResolvedValue([{ action: "PUBLISH", metadata: { tenantId, revision: 3 } }]);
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
    expect(mocks.revisions).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId, workspaceId: "w" }, orderBy: { revision: "desc" } }));
    expect(mocks.users).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId, id: { in: ["admin"] } } }));
  });

  it("restaura a revisão escolhida como novo rascunho, mantendo os afastamentos atuais e registrando auditoria", async () => {
    const { old, now } = inputs();
    mocks.getEscala
      .mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now })
      .mockResolvedValueOnce({ id: "w", revision: 5, status: "DRAFT", input: now });
    mocks.revision.mockImplementation(async ({ where }) => {
      const revision = where.tenantId_workspaceId_revision.revision;
      return revision === 4 ? { input: now, approvedPolicyVersionId: "policy" } : revision === 2 ? { input: old, approvedPolicyVersionId: "policy" } : null;
    });
    mocks.updateWorkspace.mockResolvedValue({ count: 1 });
    const response = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({ revision: 5, restoredFrom: 2 }));
    expect(mocks.updateWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "w", tenantId, branchCode: "08", revision: 4, status: "DRAFT" },
        data: expect.objectContaining({ revision: 5 }),
      }),
    );
    const created = mocks.createRevision.mock.calls[0][0].data;
    expect(created).toEqual(
      expect.objectContaining({ tenantId, workspaceId: "w", revision: 5, status: "DRAFT", approvedPolicyVersionId: "policy", createdById: "admin" }),
    );
    expect(created.input.branchName).toBe("Filial renomeada");
    expect(created.input.assignments).toEqual([
      { employeeId: "p1", date: "2027-01-04", kind: "OFF" },
      expect.objectContaining({ employeeId: "p1", date: "2027-01-05", kind: "ABSENCE" }),
    ]);
    expect(mocks.audit).toHaveBeenCalledWith({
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
    mocks.revision.mockImplementation(async ({ where }) => ({
      input: where.tenantId_workspaceId_revision.revision === 4 ? now : old,
      approvedPolicyVersionId: null,
    }));
    mocks.updateWorkspace.mockResolvedValue({ count: 1 });
    const response = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(response.status).toBe(200);
    const { input } = mocks.createRevision.mock.calls[0][0].data;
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

  it("descarta a prioridade de movimento de um setor que não existe mais na grade restaurada", async () => {
    const { old, now } = inputs();
    old.demands = [];
    old.movementPriorities = [{ startDate: "2027-01-04", endDate: "2027-01-10", sector: "Loja", level: "HIGH" }];
    now.demands = [];
    now.employees = [{ ...now.employees[0], sector: "Depósito" }];
    mocks.getEscala
      .mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now })
      .mockResolvedValueOnce({ id: "w", revision: 5, status: "DRAFT", input: now });
    mocks.revision.mockImplementation(async ({ where }) => ({
      input: where.tenantId_workspaceId_revision.revision === 4 ? now : old,
      approvedPolicyVersionId: null,
    }));
    mocks.updateWorkspace.mockResolvedValue({ count: 1 });
    const response = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(response.status).toBe(200);
    expect(mocks.createRevision.mock.calls[0][0].data.input.movementPriorities).toBeUndefined();
  });

  it("não exige nova proposta quando só o nome cadastral mudou", async () => {
    const { old, now } = inputs();
    now.employees = [{ ...now.employees[0], name: "Pessoa renomeada" }];
    mocks.getEscala
      .mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now })
      .mockResolvedValueOnce({ id: "w", revision: 5, status: "DRAFT", input: now });
    mocks.revision.mockImplementation(async ({ where }) => ({
      input: where.tenantId_workspaceId_revision.revision === 4 ? now : old,
      approvedPolicyVersionId: null,
    }));
    mocks.updateWorkspace.mockResolvedValue({ count: 1 });
    const response = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(response.status).toBe(200);
    const { input } = mocks.createRevision.mock.calls[0][0].data;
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
    mocks.revision.mockImplementation(async ({ where }) =>
      where.tenantId_workspaceId_revision.revision === 4 ? { input: now, approvedPolicyVersionId: null } : null,
    );
    const missing = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(missing.status).toBe(404);
    const other = structuredClone(old);
    other.employees = [...other.employees, { ...other.employees[0], id: "p2", registration: "0002" }];
    mocks.getEscala.mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now, workforce: { needsSync: false } });
    mocks.revision.mockImplementation(async ({ where }) =>
      where.tenantId_workspaceId_revision.revision === 4 ? { input: now, approvedPolicyVersionId: null } : { input: other, approvedPolicyVersionId: null },
    );
    const team = await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }));
    expect(team.status).toBe(409);
    expect((await team.json()).error.code).toBe("ESCALA_REVISION_TEAM_CHANGED");
    mocks.getEscala.mockResolvedValueOnce({ id: "w", revision: 4, status: "DRAFT", input: now });
    expect((await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 4 }))).status).toBe(422);
    expect((await POST(post({ action: "RESTORE", id: "w", expectedRevision: 4 }))).status).toBe(400);
    expect(PUT().status).toBe(405);
    expect(mocks.createRevision).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
