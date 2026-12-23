import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { deleteEscala } from "./service";
import type { EscalaTrainingTransfer } from "./types";

const mocks = vi.hoisted(() => ({
  row: vi.fn(),
  revisions: vi.fn(),
  currentRevision: vi.fn(),
  peers: vi.fn(),
  deleteVersions: vi.fn(),
  deleteWorkspace: vi.fn(),
  publishedInputs: vi.fn(),
  holidayWork: vi.fn(),
  audit: vi.fn(),
  transaction: vi.fn(),
  grants: vi.fn(),
  lock: vi.fn(),
  accountLock: vi.fn(),
  approvalOrigins: vi.fn(),
  approvalRows: vi.fn(),
  activePolicy: vi.fn(),
  unlinkApprovals: vi.fn(),
  deleteApprovals: vi.fn(),
  solveOperation: vi.fn(),
  user: vi.fn(),
  policy: vi.fn(),
  importedTeam: vi.fn(),
}));
const accessTables = vi.hoisted(() => ({
  escalaModuleAccessPolicy: { findUnique: mocks.policy },
  user: { findFirst: mocks.user },
  escalaBranchAccess: { findMany: mocks.grants },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    ...accessTables,
    escalaWorkspace: { findFirst: mocks.row },
    $transaction: mocks.transaction,
  },
}));
const actor = { tenantId: "tenant-a", userId: "actor-a", admin: true };
const operator = { ...actor, userId: "operator-a", admin: false };
const row = {
  id: "w",
  tenantId: "tenant-a",
  branchCode: "08",
  branchName: "Filial sintética",
  revision: 2,
  status: "DRAFT",
  startDate: "2026-10-26",
  endDate: "2026-12-06",
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.policy.mockResolvedValue({ mode: "SCOPED" });
  mocks.user.mockImplementation(async ({ where }: { where: { id: string; tenantId: string } }) => {
    if (where.tenantId !== actor.tenantId || ![actor.userId, operator.userId].includes(where.id)) return null;
    return { ...where, status: "ACTIVE", role: where.id === actor.userId ? "ADMIN" : "OPERATOR", securityVersion: 1 };
  });
  mocks.grants.mockResolvedValue([]);
  mocks.row.mockResolvedValue(row);
  mocks.revisions.mockResolvedValue(null);
  mocks.currentRevision.mockResolvedValue({ input: { schemaVersion: 1 } });
  mocks.peers.mockResolvedValue([]);
  mocks.publishedInputs.mockResolvedValue([]);
  mocks.holidayWork.mockResolvedValue([]);
  mocks.approvalOrigins.mockResolvedValue(0);
  mocks.importedTeam.mockResolvedValue(null);
  mocks.deleteVersions.mockResolvedValue({ count: 2 });
  mocks.deleteWorkspace.mockResolvedValue({ count: 1 });
  mocks.transaction.mockImplementation(callback =>
    callback({
      ...accessTables,
      $executeRaw: mocks.lock,
      $queryRaw: mocks.accountLock,
      escalaWorkspace: { findFirst: mocks.row, findMany: mocks.peers, deleteMany: mocks.deleteWorkspace },
      escalaRevision: {
        findFirst: mocks.revisions,
        findUnique: mocks.currentRevision,
        findMany: mocks.publishedInputs,
        updateMany: mocks.unlinkApprovals,
        deleteMany: mocks.deleteVersions,
      },
      escalaHolidayWorkHours: { findMany: mocks.holidayWork },
      auditLog: { create: mocks.audit },
      escalaBranchPolicyVersion: {
        count: mocks.approvalOrigins,
        findMany: mocks.approvalRows,
        findFirst: mocks.activePolicy,
        deleteMany: mocks.deleteApprovals,
      },
      escalaImportedTeam: { findUnique: mocks.importedTeam },
      escalaSolveOperation: { findFirst: mocks.solveOperation },
    }),
  );
});
function januaryAndDecember() {
  const january = newInput("16", "Filial sintética", "2027-01", 42);
  const december = newInput("16", "Filial sintética", "2026-12", 42);
  for (const [input, id] of [
    [january, "january-person"],
    [december, "december-person"],
  ] as const) {
    input.employees = [
      { ...newEmployee(42), id, name: "Pessoa sintética", sector: "Loja", registration: "0001", activeFrom: "2026-01-01", scheduleMode: "UNTIMED" },
    ];
  }
  january.assignments = [{ employeeId: "january-person", date: "2027-01-01", kind: "HOLIDAY" }];
  december.assignments = [{ employeeId: "december-person", date: "2026-12-31", kind: "DUTY" }];
  return { january, december };
}

function selectJanuaryForDeletion(status = "DRAFT") {
  mocks.row.mockResolvedValue({ ...row, status, branchCode: "16", revision: 4, startDate: "2027-01-01", endDate: "2027-01-31" });
  mocks.revisions.mockResolvedValueOnce({ revision: 3 });
}

function mockPublications(january: unknown, december?: unknown) {
  mocks.publishedInputs.mockImplementation(async ({ where }) =>
    where.workspaceId === row.id ? [{ id: "january-r3", input: january }] : december ? [{ id: "december-r24", input: december }] : [],
  );
}

describe("safe planning deletion", () => {
  it("deletes revisions before workspace in one transaction, scoped by tenant and expected revision", async () => {
    expect(await deleteEscala(actor, "w", 2)).toEqual({ deletedId: "w" });
    expect(mocks.deleteVersions).toHaveBeenCalledWith({ where: { tenantId: "tenant-a", workspaceId: "w" } });
    expect(mocks.deleteWorkspace).toHaveBeenCalledWith({ where: { tenantId: "tenant-a", id: "w", revision: 2 } });
    expect(mocks.deleteVersions.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteWorkspace.mock.invocationCallOrder[0]);
    expect(mocks.importedTeam).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId_branchCode: { tenantId: "tenant-a", branchCode: "08" } } }));
    expect(mocks.importedTeam.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteVersions.mock.invocationCallOrder[0]);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: "DELETE", entity: "EscalaWorkspace", entityId: "w" }) }),
    );
    expect(mocks.lock.mock.calls.map(([, key]) => key)).toEqual(["escala-access:tenant-a", 'escalas-publication:["tenant-a","08"]']);
    expect(mocks.accountLock).toHaveBeenCalledOnce();
  });
  it.each(["OUTBOUND", "INBOUND"] as const)("protects a draft with %s training before any write", async direction => {
    const transfer: EscalaTrainingTransfer = {
      id: "training-1",
      direction,
      peerWorkspaceId: "peer",
      peerBranchCode: "06",
      employeeId: "employee-1",
      registration: "0001",
      employeeName: "Pessoa sintética",
      startDate: "2026-11-02",
      endDate: "2026-11-02",
      days: [{ date: "2026-11-02", kind: "WORK", clockLabel: "08:00–12:00", paidMinutes: 240 }],
    };
    mocks.currentRevision.mockResolvedValue({ input: { schemaVersion: 1, trainingTransfers: [transfer] } });

    await expect(deleteEscala(actor, row.id, row.revision)).rejects.toMatchObject({ code: "ESCALA_TRAINING_PROTECTED", status: 409 });

    expect(mocks.currentRevision).toHaveBeenCalledExactlyOnceWith({
      where: { tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId: row.id, revision: row.revision } },
      select: { input: true },
    });
    for (const write of [mocks.unlinkApprovals, mocks.deleteApprovals, mocks.deleteVersions, mocks.deleteWorkspace, mocks.audit]) {
      expect(write).not.toHaveBeenCalled();
    }
  });
  it("refuses an absent tenant record, a viewer, and a stale revision without deletion", async () => {
    mocks.row.mockResolvedValueOnce(null);
    await expect(deleteEscala(actor, "foreign", 2)).rejects.toMatchObject({ status: 404 });
    mocks.grants.mockResolvedValue([{ tenantId: actor.tenantId, userId: operator.userId, branchCode: row.branchCode, role: "VIEWER" }]);
    await expect(deleteEscala(operator, "w", 2)).rejects.toMatchObject({ code: "ESCALA_ACTION_FORBIDDEN", status: 403 });
    await expect(deleteEscala(actor, "w", 1)).rejects.toMatchObject({ status: 409 });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
  });
  it.each(["PUBLISHED", "DRAFT"])("allows admin %s deletion with a nearby publication and no surviving dependency", async status => {
    const { january, december } = januaryAndDecember();
    // January used December as its predecessor, not the inverse.
    january.employees[0].planningHistory = [{ ...december.assignments[0], employeeId: "january-person" }];
    selectJanuaryForDeletion(status);
    mockPublications(january, december);
    await expect(deleteEscala(actor, "w", 4)).resolves.toEqual({ deletedId: "w" });
    expect(mocks.publishedInputs).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: { not: "w" },
          tenantId: "tenant-a",
          status: "PUBLISHED",
          workspace: expect.objectContaining({ branchCode: "16", tenantId: "tenant-a" }),
        }),
      }),
    );
    expect(mocks.deleteVersions).toHaveBeenCalledExactlyOnceWith({ where: { tenantId: "tenant-a", workspaceId: "w" } });
    expect(mocks.deleteWorkspace).toHaveBeenCalledExactlyOnceWith({ where: { tenantId: "tenant-a", id: "w", revision: 4 } });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ lastPublishedRevision: 3, branchCode: "16" }),
        }),
      }),
    );
  });
  it.each(["saved-context", "overnight", "unreadable"] as const)("protects a surviving publication with %s", async scenario => {
    const { january, december } = januaryAndDecember();
    if (scenario === "saved-context") december.employees[0].planningFuture = [{ ...january.assignments[0], employeeId: "december-person" }];
    if (scenario === "overnight") {
      december.employees[0].scheduleMode = "TIMED";
      december.employees[0].shiftIds = ["night"];
      december.shifts = [{ id: "night", name: "Noturno", segments: [{ start: 1320, end: 1560, kind: "WORK" }] }];
      december.assignments[0] = { ...december.assignments[0], kind: "WORK", shiftId: "night" };
    }
    selectJanuaryForDeletion();
    mockPublications(january, scenario === "unreadable" ? { schemaVersion: 42 } : december);
    await expect(deleteEscala(actor, "w", 4)).rejects.toMatchObject({ code: "ESCALA_DELETE_DEPENDENCY", status: 409 });
    for (const write of [mocks.deleteVersions, mocks.deleteWorkspace, mocks.audit]) expect(write).not.toHaveBeenCalled();
  });
  it.each(["explicit", "holiday", "calculation", "training"] as const)("retains records with a confirmed %s dependency", async dependency => {
    selectJanuaryForDeletion();
    if (dependency === "explicit") mocks.revisions.mockResolvedValueOnce({ id: "other-period" });
    if (dependency === "holiday") mocks.holidayWork.mockResolvedValueOnce([{ employeeId: "p", date: "2027-01-01", revision: 2, removed: false }]);
    if (dependency === "calculation") mocks.solveOperation.mockResolvedValueOnce({ id: "running" });
    if (dependency === "training") mocks.revisions.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "published-training" });
    const code =
      dependency === "holiday" ? "ESCALA_DELETE_HOLIDAY_HOURS" : dependency === "calculation" ? "ESCALA_DELETE_SOLVE_ACTIVE" : "ESCALA_DELETE_DEPENDENCY";
    await expect(deleteEscala(actor, "w", 4)).rejects.toMatchObject({ code, status: 409 });
    for (const write of [mocks.deleteVersions, mocks.deleteWorkspace, mocks.audit]) expect(write).not.toHaveBeenCalled();
  });
  it.each(["holiday", "calculation"] as const)("preserves %s in a draft that was never published", async dependency => {
    if (dependency === "holiday") mocks.holidayWork.mockResolvedValueOnce([{ employeeId: "p", date: "2026-12-01", revision: 2, removed: false }]);
    if (dependency === "calculation") mocks.solveOperation.mockResolvedValueOnce({ id: "running" });
    const code = dependency === "holiday" ? "ESCALA_DELETE_HOLIDAY_HOURS" : "ESCALA_DELETE_SOLVE_ACTIVE";
    await expect(deleteEscala(actor, "w", 2)).rejects.toMatchObject({ code, status: 409 });
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
    expect(mocks.deleteWorkspace).not.toHaveBeenCalled();
  });
  const entry = { employeeId: "p", date: "2026-12-01", revision: 1, removed: false };
  const removal = { ...entry, revision: 2, removed: true };
  it("allows deletion after a withdrawal not affecting a publication", async () => {
    mocks.holidayWork.mockResolvedValue([removal, entry]);
    expect(await deleteEscala(actor, row.id, 2)).toEqual({ deletedId: row.id });
    expect(mocks.holidayWork).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: row.tenantId, workspaceId: row.id },
        orderBy: { revision: "desc" },
      }),
    );
  });
  it.each([
    [{ ...entry, revision: 3 }, removal, entry],
    [removal, { ...entry, employeeId: "q" }, entry],
    [removal, { ...entry, date: "2026-11-30" }, entry],
  ])("keeps the latest active hours for each person and date", async (...events) => {
    mocks.holidayWork.mockResolvedValue(events);
    await expect(deleteEscala(actor, row.id, 2)).rejects.toMatchObject({ code: "ESCALA_DELETE_HOLIDAY_HOURS" });
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
  });
  it("protects hours inherited by a publication before a later withdrawal", async () => {
    selectJanuaryForDeletion();
    mocks.holidayWork.mockResolvedValue([{ ...removal, revision: 4 }, entry]);
    mocks.publishedInputs.mockResolvedValueOnce([{ revision: 3 }]);
    await expect(deleteEscala(actor, row.id, 4)).rejects.toMatchObject({
      code: "ESCALA_DELETE_DEPENDENCY",
      message: expect.stringContaining("publicada"),
    });
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
  });
  it("allows an administrator to delete an isolated published plan but denies planners and approvers", async () => {
    mocks.revisions.mockResolvedValueOnce({ revision: 1 });
    for (const role of ["PLANNER", "APPROVER"]) {
      mocks.grants.mockResolvedValue([{ tenantId: actor.tenantId, userId: operator.userId, branchCode: row.branchCode, role }]);
      await expect(deleteEscala(operator, "w", 2)).rejects.toMatchObject({ code: "ESCALA_ACTION_FORBIDDEN", status: 403 });
    }
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
    expect(await deleteEscala(actor, "w", 2)).toEqual({ deletedId: "w" });
  });
  it("retains the origin of an approved policy even when it was never published", async () => {
    mocks.approvalOrigins.mockResolvedValue(1);
    await expect(deleteEscala(actor, "w", 2)).rejects.toMatchObject({ code: "ESCALA_DELETE_DEPENDENCY", status: 409 });
    expect(mocks.approvalOrigins).toHaveBeenCalledWith({ where: { tenantId: actor.tenantId, originWorkspaceId: "w" } });
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
    expect(mocks.deleteWorkspace).not.toHaveBeenCalled();
  });
  describe("replaced December drafts with revoked approvals", () => {
    const legacy = { ...row, startDate: "2026-11-30", endDate: "2027-01-03" };
    beforeEach(() => {
      mocks.row.mockResolvedValueOnce(legacy).mockResolvedValueOnce(legacy);
      mocks.row.mockResolvedValueOnce({ id: "current-december" });
      mocks.approvalOrigins.mockResolvedValue(1);
      mocks.approvalRows.mockResolvedValue([{ ...legacy, id: "revoked", revokedAt: new Date("2026-11-24") }]);
      mocks.deleteApprovals.mockResolvedValue({ count: 1 });
    });
    it("removes only the revoked origin and its internal links before deleting the old revisions", async () => {
      await expect(deleteEscala(actor, "w", 2)).resolves.toEqual({ deletedId: "w" });
      expect(mocks.unlinkApprovals).toHaveBeenCalledExactlyOnceWith({
        where: { tenantId: actor.tenantId, workspaceId: row.id, status: "DRAFT", approvedPolicyVersionId: { in: ["revoked"] } },
        data: { approvedPolicyVersionId: null },
      });
      expect(mocks.deleteApprovals).toHaveBeenCalledExactlyOnceWith({
        where: { tenantId: actor.tenantId, originWorkspaceId: row.id, id: { in: ["revoked"] }, revokedAt: { not: null } },
      });
      expect(mocks.deleteApprovals.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteVersions.mock.invocationCallOrder[0]);
      expect(mocks.deleteWorkspace).toHaveBeenCalledExactlyOnceWith({ where: { tenantId: actor.tenantId, id: "w", revision: 2 } });
      expect(mocks.audit).toHaveBeenCalledOnce();
    });
    it("deixa excluir com cálculo em cancelamento, como a exclusão comum", async () => {
      await expect(deleteEscala(actor, "w", 2)).resolves.toEqual({ deletedId: "w" });
      expect(mocks.solveOperation).toHaveBeenCalledTimes(2);
      for (const [query] of mocks.solveOperation.mock.calls)
        expect(query).toEqual(
          expect.objectContaining({
            where: expect.objectContaining({ state: { in: ["CREATED", "RUNNING"] } }),
          }),
        );
    });
    it.each(["published", "active", "external", "busy", "team"])("keeps approval history with the %s protection", async reason => {
      if (reason === "published") mocks.revisions.mockResolvedValueOnce({ revision: 1 });
      if (reason === "active") mocks.activePolicy.mockResolvedValueOnce({ id: "active" });
      if (reason === "external") mocks.revisions.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "external" });
      if (reason === "busy") mocks.solveOperation.mockResolvedValueOnce({ id: "running" });
      if (reason === "team") mocks.importedTeam.mockResolvedValueOnce({ sourceWorkspaceId: "w" });
      await expect(deleteEscala(actor, "w", 2)).rejects.toMatchObject({
        code: reason === "busy" ? "ESCALA_DELETE_SOLVE_ACTIVE" : "ESCALA_DELETE_DEPENDENCY",
        status: 409,
      });
      expect(mocks.unlinkApprovals).not.toHaveBeenCalled();
      expect(mocks.deleteApprovals).not.toHaveBeenCalled();
      expect(mocks.deleteVersions).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    });
  });
  it("nomeia o planejamento derivado que usa este como origem de calendário e diz o caminho", async () => {
    const peer = { ...row, id: "derived", branchCode: "08", branchName: "Filial sintética", startDate: "2026-12-01", endDate: "2026-12-31", status: "DRAFT" };
    mocks.row.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === "derived" ? peer : row));
    mocks.revisions
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "r", workspaceId: "derived", status: "DRAFT", input: { planningCalendarSource: { workspaceId: "w", revision: 2 } } });
    await expect(deleteEscala(actor, "w", 2)).rejects.toMatchObject({
      code: "ESCALA_DELETE_DEPENDENCY",
      message: expect.stringMatching(
        /origem do calendário de outro planejamento: o planejamento rascunho da filial 08 \(Filial sintética\) de 01\/12\/2026 a 31\/12\/2026\. Exclua primeiro/,
      ),
    });
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
  });
  it("diz em que data estão as horas de feriado e onde retirá-las", async () => {
    mocks.holidayWork.mockResolvedValueOnce([{ employeeId: "p", date: "2026-12-25", revision: 2, removed: false }]);
    await expect(deleteEscala(actor, "w", 2)).rejects.toMatchObject({
      code: "ESCALA_DELETE_HOLIDAY_HOURS",
      message: expect.stringMatching(/25\/12\/2026.*“Trabalho no feriado”/),
    });
  });
  it("libera a exclusão quando o cálculo foi cancelado ou expirou", async () => {
    expect(await deleteEscala(actor, "w", 2)).toEqual({ deletedId: "w" });
    expect(mocks.solveOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ state: { in: ["CREATED", "RUNNING"] }, expiresAt: { gt: expect.any(Date) } }),
      }),
    );
  });
  it("orienta a desfazer a realocação de um rascunho com treinamento, sem dados pessoais", async () => {
    mocks.currentRevision.mockResolvedValue({
      input: { schemaVersion: 1, trainingTransfers: [{ peerBranchCode: "06", registration: "0001", employeeName: "Pessoa" }] },
    });
    const failure = deleteEscala(actor, row.id, row.revision);
    await expect(failure).rejects.toMatchObject({ code: "ESCALA_TRAINING_PROTECTED", message: expect.stringMatching(/filial 06.*“Desfazer realocação”/) });
    await expect(failure).rejects.not.toMatchObject({ message: expect.stringMatching(/0001|Pessoa/) });
  });
  it("checks revision again inside the transaction and aborts on a competing save", async () => {
    mocks.row.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, revision: 3 });
    await expect(deleteEscala(actor, "w", 2)).rejects.toMatchObject({ status: 409 });
    expect(mocks.currentRevision).not.toHaveBeenCalled();
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
  });
});
