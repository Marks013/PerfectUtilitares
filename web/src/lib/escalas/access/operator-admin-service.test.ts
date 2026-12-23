import { beforeEach, describe, expect, it, vi } from "vitest";
const context = vi.hoisted(() => ({ actor: { userId: "admin", tenantId: "t", admin: true } }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/api/security", async original => ({
  ...(await original<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: async () => ({ ok: true, actor: context.actor }) }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
import { dbFake } from "@/test/db-fake";
import { administerEscalaOperators } from "./operator-admin-service";
import { GET, POST } from "../../../app/api/escalas/access/admin/route";
const request = (data: unknown) =>
  new Request("http://localhost/api/escalas/access/admin", {
    method: "POST",
    headers: { origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify(data),
  });
const models = dbFake.models;
const mocks = {
  policy: models.EscalaModuleAccessPolicy.first,
  user: models.User.first,
  operators: models.EscalaOperator.all,
  create: models.EscalaOperator.create,
  target: models.EscalaOperator.first,
  update: models.EscalaOperator.updateAndCount,
  revoke: models.EscalaModuleSession.updateAndCount,
  grants: models.EscalaBranchAccess.all,
  replace: models.EscalaOperatorBranchGrant.createAndCount,
  lock: dbFake.execute,
  workspaces: models.EscalaWorkspace.aggregate,
  policies: models.EscalaBranchPolicyVersion.aggregate,
  modeUpdate: models.EscalaModuleAccessPolicy.updateFirst,
};
const increment = expect.objectContaining({ RAW: "? + 1" });
beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  context.actor = { userId: "admin", tenantId: "t", admin: true };
  mocks.user.mockResolvedValue({ id: "admin", tenantId: "t", status: "ACTIVE", role: "ADMIN" });
  mocks.policy.mockResolvedValue({ tenantId: "t", mode: "SCOPED", version: 1 });
  mocks.workspaces.mockResolvedValue({ n: 1 });
  mocks.policies.mockResolvedValue({ n: 1 });
  mocks.operators.mockResolvedValue([]);
  mocks.target.mockResolvedValue({ id: "o", tenantId: "t", permissionVersion: 2 });
  mocks.update.mockResolvedValue(1);
  mocks.create.mockResolvedValue({ id: "o" });
});
describe("administrative operator persistence and HTTP", () => {
  it("orders operators by the lowest active canonical branch, then name, without changing grants", async () => {
    const grant = (branchCode: string, active = true) => ({ branchCode, active, capabilities: ["workspace.read"] });
    const operator = (id: string, displayName: string, branchGrants: ReturnType<typeof grant>[]) => ({
      id,
      usernameNormalized: id,
      displayName,
      active: true,
      permissionVersion: 1,
      branchGrants,
    });
    const noBranches = operator("absent", "Abel", []);
    const inactiveGrants = operator("inactive-only", "Zeno", [grant("01", false)]);
    const shuffled = ["18", "11", "8", "16", "06", "10", "01", "7", "002"].map(code => operator(`branch-${code}`, `Pessoa ${code}`, [grant(code)]));
    const multi = operator("multiple", "Alice", [grant("11"), grant("01", false), grant("006")]);
    const alphaTie = operator("peer", "Bruno", [grant("02")]);
    mocks.operators.mockResolvedValue([noBranches, inactiveGrants, ...shuffled, multi, alphaTie]);
    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.operators.map(({ id }: { id: string }) => id)).toEqual([
      "branch-01",
      "peer",
      "branch-002",
      "multiple",
      "branch-06",
      "branch-7",
      "branch-8",
      "branch-10",
      "branch-11",
      "branch-16",
      "branch-18",
      "absent",
      "inactive-only",
    ]);
    expect(body.operators.find(({ id }: { id: string }) => id === "multiple").branchGrants).toEqual(multi.branchGrants);
  });

  it("creates a normalized operator with explicit grants through a successful HTTP request", async () => {
    mocks.create.mockResolvedValue({ id: "o" });
    mocks.replace.mockImplementation(async ({ data }) => {
      mocks.operators.mockResolvedValue([
        { id: "o", usernameNormalized: "maria", displayName: "Pessoa sintética", active: true, permissionVersion: 1, branchGrants: data },
      ]);
      return data.length;
    });
    const response = await POST(
      request({
        action: "CREATE_OPERATOR",
        username: "  ＭＡＲＩＡ ",
        displayName: "Pessoa sintética",
        active: true,
        branchGrants: [{ branchCode: "002", active: true, capabilities: ["workspace.read"] }],
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ policy: { mode: "SCOPED", version: 1 }, operators: [{ id: "o", username: "maria", active: true }] });
    expect(mocks.create).toHaveBeenCalledWith({
      data: { tenantId: "t", usernameNormalized: "maria", displayName: "Pessoa sintética", active: true },
      select: { id: true },
    });
    expect(mocks.replace).toHaveBeenCalledWith({
      data: [{ tenantId: "t", operatorId: "o", branchCode: "02", active: true, capabilities: ["workspace.read"] }],
    });
    expect(mocks.lock.mock.invocationCallOrder[0]).toBeLessThan(mocks.create.mock.invocationCallOrder[0]);
    expect(mocks.create.mock.invocationCallOrder[0]).toBeLessThan(mocks.replace.mock.invocationCallOrder[0]);
    expect((await GET()).status).toBe(200);
  });
  it.each(["UPDATE_OPERATOR", "REPLACE_BRANCH_GRANTS", "REVOKE_SESSIONS"])("applies %s with CAS and transactional session revocation", async action => {
    const command = {
      action,
      operatorId: "o",
      expectedPermissionVersion: 2,
      ...(action === "UPDATE_OPERATOR" ? { username: "Nome", displayName: "Pessoa", active: false } : {}),
      ...(action === "REPLACE_BRANCH_GRANTS" ? { branchGrants: [{ branchCode: "02", active: true, capabilities: ["workspace.read"] }] } : {}),
    };
    const response = await POST(request(command));
    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith({
      where: { tenantId: "t", id: "o", permissionVersion: 2 },
      data: expect.objectContaining({ permissionVersion: increment }),
    });
    expect(mocks.revoke).toHaveBeenCalledWith({ where: { tenantId: "t", operatorId: "o", revokedAt: null }, data: { revokedAt: expect.any(Date) } });
  });
  it("changes access mode without creating accounts or default grants", async () => {
    mocks.modeUpdate.mockImplementation(async () => {
      const updated = { tenantId: "t", mode: "ADMIN_ONLY", version: 2 };
      mocks.policy.mockResolvedValue(updated);
      return updated;
    });
    const response = await POST(request({ action: "SET_ACCESS_MODE", mode: "ADMIN_ONLY", expectedVersion: 1 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ policy: { mode: "ADMIN_ONLY", version: 2 } });
    expect(mocks.modeUpdate).toHaveBeenCalledWith({ where: { tenantId: "t" }, data: { mode: "ADMIN_ONLY", version: increment } });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(mocks.revoke).toHaveBeenCalled();
  });
  it("rejects forged authority, foreign resources, unknown branch and CAS conflicts before mutation", async () => {
    await expect(administerEscalaOperators(context.actor, { action: "REVOKE_SESSIONS", operatorId: "o", expectedPermissionVersion: 1 })).rejects.toMatchObject({
      status: 409,
    });
    mocks.target.mockResolvedValue(null);
    await expect(
      administerEscalaOperators(context.actor, { action: "REVOKE_SESSIONS", operatorId: "foreign", expectedPermissionVersion: 2 }),
    ).rejects.toMatchObject({ status: 404 });
    mocks.workspaces.mockResolvedValue({ n: 0 });
    mocks.policies.mockResolvedValue({ n: 0 });
    expect(
      (
        await POST(
          request({
            action: "CREATE_OPERATOR",
            username: "O",
            displayName: "Pessoa",
            active: true,
            branchGrants: [{ branchCode: "foreign", active: true, capabilities: ["workspace.read"] }],
          }),
        )
      ).status,
    ).toBe(422);
    expect(
      (await POST(request({ action: "CREATE_OPERATOR", username: "O", displayName: "Pessoa", active: true, branchGrants: [], tenantId: "foreign" }))).status,
    ).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.revoke).not.toHaveBeenCalled();
  });
  it("does not let an operator use administrative commands", async () => {
    context.actor = { userId: "operator", tenantId: "t", admin: false };
    mocks.user.mockResolvedValue({ id: "operator", tenantId: "t", status: "ACTIVE", role: "OPERATOR" });
    mocks.grants.mockResolvedValue([]);
    expect((await GET()).status).toBe(403);
    expect((await POST(request({ action: "SET_ACCESS_MODE", mode: "SCOPED", expectedVersion: 1 }))).status).toBe(403);
    expect(mocks.modeUpdate).not.toHaveBeenCalled();
  });
});
