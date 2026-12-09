import { beforeEach, describe, expect, it, vi } from "vitest";
import { deleteEscala } from "./service";
import type { EscalaTrainingTransfer } from "./types";

const mocks = vi.hoisted(() => ({ row: vi.fn(), revisions: vi.fn(), currentRevision: vi.fn(), peers: vi.fn(), deleteVersions: vi.fn(), deleteWorkspace: vi.fn(),
  audit: vi.fn(), transaction: vi.fn(), grants: vi.fn(), lock: vi.fn(), accountLock: vi.fn(), approvalOrigins: vi.fn(),
  approvalRows: vi.fn(), activePolicy: vi.fn(), unlinkApprovals: vi.fn(), deleteApprovals: vi.fn(), solveOperation: vi.fn(),
  user: vi.fn(), policy: vi.fn(), importedTeam: vi.fn() }));
const accessTables = vi.hoisted(() => ({
  escalaModuleAccessPolicy: { findUnique: mocks.policy },
  user: { findFirst: mocks.user },
  escalaBranchAccess: { findMany: mocks.grants },
}));
vi.mock("@/lib/prisma", () => ({ prisma: {
  ...accessTables, escalaWorkspace: { findFirst: mocks.row },
  $transaction: mocks.transaction,
} }));
const actor = { tenantId: "tenant-a", userId: "actor-a", admin: true };
const operator = { ...actor, userId: "operator-a", admin: false };
const row = { id: "w", tenantId: "tenant-a", branchCode: "08", branchName: "Filial sintética", revision: 2, status: "DRAFT", startDate: "2026-10-26", endDate: "2026-12-06" };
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
  mocks.approvalOrigins.mockResolvedValue(0);
  mocks.importedTeam.mockResolvedValue(null);
  mocks.deleteVersions.mockResolvedValue({ count: 2 });
  mocks.deleteWorkspace.mockResolvedValue({ count: 1 });
  mocks.transaction.mockImplementation(callback => callback({
    ...accessTables, $executeRaw: mocks.lock, $queryRaw: mocks.accountLock,
    escalaWorkspace: { findFirst: mocks.row, findMany: mocks.peers, deleteMany: mocks.deleteWorkspace },
    escalaRevision: { findFirst: mocks.revisions, findUnique: mocks.currentRevision, updateMany: mocks.unlinkApprovals, deleteMany: mocks.deleteVersions },
    auditLog: { create: mocks.audit },
    escalaBranchPolicyVersion: { count: mocks.approvalOrigins, findMany: mocks.approvalRows, findFirst: mocks.activePolicy, deleteMany: mocks.deleteApprovals },
    escalaImportedTeam: { findUnique: mocks.importedTeam },
    escalaSolveOperation: { findFirst: mocks.solveOperation },
  }));
});
describe("safe planning deletion", () => {
  it("deletes revisions before workspace in one transaction, scoped by tenant and expected revision", async () => {
    expect(await deleteEscala(actor, "w", 2)).toEqual({ deletedId: "w" });
    expect(mocks.deleteVersions).toHaveBeenCalledWith({ where: { tenantId: "tenant-a", workspaceId: "w" } });
    expect(mocks.deleteWorkspace).toHaveBeenCalledWith({ where: { tenantId: "tenant-a", id: "w", revision: 2 } });
    expect(mocks.deleteVersions.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteWorkspace.mock.invocationCallOrder[0]);
    expect(mocks.importedTeam).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId_branchCode: { tenantId: "tenant-a", branchCode: "08" } } }));
    expect(mocks.importedTeam.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteVersions.mock.invocationCallOrder[0]);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "DELETE", entity: "EscalaWorkspace", entityId: "w" }) }));
    expect(mocks.lock.mock.calls.map(([, key]) => key)).toEqual(["escala-access:tenant-a", 'escalas-publication:["tenant-a","08"]']);
    expect(mocks.accountLock).toHaveBeenCalledOnce();
  });
  it.each(["OUTBOUND", "INBOUND"] as const)("protects a draft with %s training before any write", async (direction) => {
    const transfer: EscalaTrainingTransfer = {
      id: "training-1", direction, peerWorkspaceId: "peer", peerBranchCode: "06",
      employeeId: "employee-1", registration: "0001", employeeName: "Pessoa sintética",
      startDate: "2026-11-02", endDate: "2026-11-02",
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
  it("refuses published dependency and preserves revisions even when current revision is draft", async () => {
    mocks.revisions.mockResolvedValue({ revision: 1 });
    mocks.peers.mockResolvedValue([{ id: "next", startDate: "2026-11-30" }]);
    await expect(deleteEscala(actor, "w", 2)).rejects.toMatchObject({ code: "ESCALA_DELETE_DEPENDENCY", status: 409 });
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
    expect(mocks.deleteWorkspace).not.toHaveBeenCalled();
  });
  it("allows an administrator to delete an isolated published plan but denies planners and approvers", async () => {
    mocks.revisions.mockResolvedValue({ revision: 1 });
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
    it.each(["published", "active", "external", "busy", "team"])("keeps approval history with the %s protection", async (reason) => {
      if (reason === "published") mocks.revisions.mockResolvedValueOnce({ revision: 1 });
      if (reason === "active") mocks.activePolicy.mockResolvedValueOnce({ id: "active" });
      if (reason === "external") mocks.revisions.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "external" });
      if (reason === "busy") mocks.solveOperation.mockResolvedValueOnce({ id: "running" });
      if (reason === "team") mocks.importedTeam.mockResolvedValueOnce({ sourceWorkspaceId: "w" });
      await expect(deleteEscala(actor, "w", 2)).rejects.toMatchObject({ code: "ESCALA_DELETE_DEPENDENCY", status: 409 });
      expect(mocks.unlinkApprovals).not.toHaveBeenCalled();
      expect(mocks.deleteApprovals).not.toHaveBeenCalled();
      expect(mocks.deleteVersions).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    });
  });
  it("checks revision again inside the transaction and aborts on a competing save", async () => {
    mocks.row.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, revision: 3 });
    await expect(deleteEscala(actor, "w", 2)).rejects.toMatchObject({ status: 409 });
    expect(mocks.currentRevision).not.toHaveBeenCalled();
    expect(mocks.deleteVersions).not.toHaveBeenCalled();
  });
});
