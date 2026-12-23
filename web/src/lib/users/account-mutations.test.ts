import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  queryRaw: vi.fn(),
  findUnique: vi.fn(),
  count: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  createAuditLog: vi.fn(),
  countApprovals: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
  },
}));

import {
  deleteAccountWithAdminInvariant,
  updateUserWithAdminInvariant,
} from "@/lib/users/account-mutations";

const transactionClient = {
  $queryRaw: mocks.queryRaw,
  user: {
    findUnique: mocks.findUnique,
    count: mocks.count,
    update: mocks.update,
    delete: mocks.delete,
  },
  auditLog: {
    create: mocks.createAuditLog,
  },
  escalaBranchPolicyVersion: {
    count: mocks.countApprovals,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(
    async (callback: (transaction: typeof transactionClient) => unknown) =>
      callback(transactionClient),
  );
  mocks.queryRaw.mockResolvedValue([]);
  mocks.createAuditLog.mockResolvedValue({ id: "audit-1" });
  mocks.countApprovals.mockResolvedValue(0);
});

describe("active administrator invariant", () => {
  it("blocks demoting the last active administrator", async () => {
    mocks.findUnique.mockResolvedValue({
      id: "admin-1",
      role: "ADMIN",
      status: "ACTIVE",
    });
    mocks.count.mockResolvedValue(1);

    const result = await updateUserWithAdminInvariant({
      targetUserId: "admin-1",
      actorUserId: "admin-2",
      data: { role: "OPERATOR" },
    });

    expect(result).toEqual({ ok: false, reason: "LAST_ACTIVE_ADMIN" });
    expect(mocks.count).toHaveBeenCalledExactlyOnceWith({ where: { role: "ADMIN", status: "ACTIVE" } });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("updates an administrator when another active administrator remains", async () => {
    const updatedUser = {
      id: "admin-1",
      tenantId: null,
      tenant: null,
      email: "admin@example.com",
      name: "Admin",
      role: "OPERATOR",
      status: "ACTIVE",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    };
    mocks.findUnique.mockResolvedValue({
      id: "admin-1",
      role: "ADMIN",
      status: "ACTIVE",
    });
    mocks.count.mockResolvedValue(2);
    mocks.update.mockResolvedValue(updatedUser);

    const result = await updateUserWithAdminInvariant({
      targetUserId: "admin-1",
      actorUserId: "admin-2",
      data: { role: "OPERATOR" },
    });

    expect(result).toEqual({ ok: true, user: updatedUser });
    expect(mocks.createAuditLog).toHaveBeenCalledOnce();
  });

  it("blocks deleting the last active administrator", async () => {
    mocks.findUnique.mockResolvedValue({
      id: "admin-1",
      email: "admin@example.com",
      tenantId: null,
      role: "ADMIN",
      status: "ACTIVE",
    });
    mocks.count.mockResolvedValue(1);

    const result = await deleteAccountWithAdminInvariant({
      targetUserId: "admin-1",
      actorUserId: "admin-1",
      action: "SELF_DELETE",
    });

    expect(result).toEqual({ ok: false, reason: "LAST_ACTIVE_ADMIN" });
    expect(mocks.count).toHaveBeenCalledExactlyOnceWith({ where: { role: "ADMIN", status: "ACTIVE" } });
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it("keeps audit and account deletion in the same transaction", async () => {
    const user = {
      id: "user-1",
      email: "user@example.com",
      tenantId: "tenant-1",
      role: "OPERATOR",
      status: "ACTIVE",
    };
    mocks.findUnique.mockResolvedValue(user);
    mocks.delete.mockResolvedValue({ id: "user-1" });

    const result = await deleteAccountWithAdminInvariant({
      targetUserId: "user-1",
      actorUserId: "admin-1",
      action: "DELETE",
    });

    expect(result).toEqual({ ok: true, user });
    const where = { id: user.id };
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.findUnique).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where }));
    expect(mocks.createAuditLog).toHaveBeenCalledOnce();
    expect(mocks.delete).toHaveBeenCalledExactlyOnceWith({ where });
  });
});

describe("Escalas policy approver", () => {
  const approver = {
    id: "user-1",
    email: "user@example.com",
    tenantId: "tenant-1",
    role: "OPERATOR",
    status: "ACTIVE",
  };

  beforeEach(() => {
    mocks.findUnique.mockResolvedValue(approver);
    mocks.countApprovals.mockResolvedValue(1);
    mocks.update.mockResolvedValue(approver);
  });

  it("keeps the account that approved a policy instead of hitting the foreign key", async () => {
    const result = await deleteAccountWithAdminInvariant({
      targetUserId: "user-1",
      actorUserId: "admin-1",
      action: "DELETE",
    });

    expect(result).toEqual({ ok: false, reason: "ESCALA_POLICY_APPROVER" });
    expect(mocks.countApprovals).toHaveBeenCalledExactlyOnceWith({ where: { approvedById: "user-1" } });
    expect(mocks.delete).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("keeps the approver in the same company", async () => {
    const result = await updateUserWithAdminInvariant({
      targetUserId: "user-1",
      actorUserId: "admin-1",
      data: { tenantId: "tenant-2" },
    });

    expect(result).toEqual({ ok: false, reason: "ESCALA_POLICY_APPROVER" });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([
    { status: "BLOCKED" as const },
    { tenantId: "tenant-1", name: "Novo nome" },
  ])("still allows blocking or editing the approver: %j", async (data) => {
    const result = await updateUserWithAdminInvariant({
      targetUserId: "user-1",
      actorUserId: "admin-1",
      data,
    });

    expect(result).toEqual({ ok: true, user: approver });
    expect(mocks.update).toHaveBeenCalledOnce();
  });
});
