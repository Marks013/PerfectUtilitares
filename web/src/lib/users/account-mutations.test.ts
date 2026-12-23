import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { dbFake } from "@/test/db-fake";
import { deleteAccountWithAdminInvariant, updateUserWithAdminInvariant } from "@/lib/users/account-mutations";

const findUser = dbFake.models.User.first;
const countAdmins = dbFake.models.User.aggregate;
const updateUser = dbFake.models.User.updateFirst;
const deleteUser = dbFake.models.User.deleteFirst;
const createAuditLog = dbFake.models.AuditLog.create;
const countApprovals = dbFake.models.EscalaBranchPolicyVersion.aggregate;

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  countApprovals.mockResolvedValue({ total: 0 });
});

describe("active administrator invariant", () => {
  it("blocks demoting the last active administrator", async () => {
    findUser.mockResolvedValue({
      id: "admin-1",
      role: "ADMIN",
      status: "ACTIVE",
    });
    countAdmins.mockResolvedValue({ total: 1 });

    const result = await updateUserWithAdminInvariant({
      targetUserId: "admin-1",
      actorUserId: "admin-2",
      data: { role: "OPERATOR" },
    });

    expect(result).toEqual({ ok: false, reason: "LAST_ACTIVE_ADMIN" });
    expect(countAdmins).toHaveBeenCalledExactlyOnceWith({ where: { role: "ADMIN", status: "ACTIVE" }, aggregate: { total: "count" } });
    expect(updateUser).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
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
    findUser.mockResolvedValue({
      id: "admin-1",
      role: "ADMIN",
      status: "ACTIVE",
    });
    countAdmins.mockResolvedValue({ total: 2 });
    updateUser.mockResolvedValue(updatedUser);

    const result = await updateUserWithAdminInvariant({
      targetUserId: "admin-1",
      actorUserId: "admin-2",
      data: { role: "OPERATOR" },
    });

    expect(result).toEqual({ ok: true, user: updatedUser });
    expect(createAuditLog).toHaveBeenCalledOnce();
    expect(updateUser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { id: "admin-1" }, data: { role: "OPERATOR" } }));
    // O bloqueio vem antes de qualquer leitura, e tudo na mesma transação.
    expect(dbFake.query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql: expect.stringContaining("pg_advisory_xact_lock") }));
    expect(dbFake.query.mock.invocationCallOrder[0]).toBeLessThan(findUser.mock.invocationCallOrder[0] as number);
    expect(dbFake.calls.every(call => call.inTransaction)).toBe(true);
    expect(dbFake.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { isolationLevel: "ReadCommitted" });
  });

  it("blocks deleting the last active administrator", async () => {
    findUser.mockResolvedValue({
      id: "admin-1",
      email: "admin@example.com",
      tenantId: null,
      role: "ADMIN",
      status: "ACTIVE",
    });
    countAdmins.mockResolvedValue({ total: 1 });

    const result = await deleteAccountWithAdminInvariant({
      targetUserId: "admin-1",
      actorUserId: "admin-1",
      action: "SELF_DELETE",
    });

    expect(result).toEqual({ ok: false, reason: "LAST_ACTIVE_ADMIN" });
    expect(countAdmins).toHaveBeenCalledExactlyOnceWith({ where: { role: "ADMIN", status: "ACTIVE" }, aggregate: { total: "count" } });
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it("keeps audit and account deletion in the same transaction", async () => {
    const user = {
      id: "user-1",
      email: "user@example.com",
      tenantId: "tenant-1",
      role: "OPERATOR",
      status: "ACTIVE",
    };
    findUser.mockResolvedValue(user);
    deleteUser.mockResolvedValue({ id: "user-1" });

    const result = await deleteAccountWithAdminInvariant({
      targetUserId: "user-1",
      actorUserId: "admin-1",
      action: "DELETE",
    });

    expect(result).toEqual({ ok: true, user });
    const where = { id: user.id };
    expect(dbFake.transaction).toHaveBeenCalledOnce();
    expect(findUser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where }));
    expect(createAuditLog).toHaveBeenCalledOnce();
    expect(deleteUser).toHaveBeenCalledExactlyOnceWith({ where, select: { id: true } });
    expect(dbFake.calls.every(call => call.inTransaction)).toBe(true);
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
    findUser.mockResolvedValue(approver);
    countApprovals.mockResolvedValue({ total: 1 });
    updateUser.mockResolvedValue(approver);
  });

  it("keeps the account that approved a policy instead of hitting the foreign key", async () => {
    const result = await deleteAccountWithAdminInvariant({
      targetUserId: "user-1",
      actorUserId: "admin-1",
      action: "DELETE",
    });

    expect(result).toEqual({ ok: false, reason: "ESCALA_POLICY_APPROVER" });
    expect(countApprovals).toHaveBeenCalledExactlyOnceWith({ where: { approvedById: "user-1" }, aggregate: { total: "count" } });
    expect(deleteUser).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it("keeps the approver in the same company", async () => {
    const result = await updateUserWithAdminInvariant({
      targetUserId: "user-1",
      actorUserId: "admin-1",
      data: { tenantId: "tenant-2" },
    });

    expect(result).toEqual({ ok: false, reason: "ESCALA_POLICY_APPROVER" });
    expect(updateUser).not.toHaveBeenCalled();
  });

  it.each([{ status: "BLOCKED" as const }, { tenantId: "tenant-1", name: "Novo nome" }])("still allows blocking or editing the approver: %j", async data => {
    const result = await updateUserWithAdminInvariant({
      targetUserId: "user-1",
      actorUserId: "admin-1",
      data,
    });

    expect(result).toEqual({ ok: true, user: approver });
    expect(updateUser).toHaveBeenCalledOnce();
  });

  it("fails instead of reporting success when the account vanishes before the write", async () => {
    countApprovals.mockResolvedValue({ total: 0 });
    updateUser.mockResolvedValueOnce(null);
    await expect(updateUserWithAdminInvariant({ targetUserId: "user-1", actorUserId: "admin-1", data: { name: "Novo nome" } })).rejects.toMatchObject({
      code: "DB.RECORD_NOT_FOUND",
    });
    expect(createAuditLog).not.toHaveBeenCalled();
    deleteUser.mockResolvedValueOnce(null);
    await expect(deleteAccountWithAdminInvariant({ targetUserId: "user-1", actorUserId: "admin-1", action: "DELETE" })).rejects.toMatchObject({
      code: "DB.RECORD_NOT_FOUND",
    });
  });
});
