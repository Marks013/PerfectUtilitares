import { describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  expectUnauthenticated,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import { DELETE, GET, PATCH } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(async (): Promise<unknown> => null), deleteAccount: vi.fn() }));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/api/rate-limit", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/rate-limit")>(),
  checkSharedRateLimit: vi.fn().mockResolvedValue({ limited: false }),
}));
vi.mock("@/lib/users/account-mutations", () => ({
  deleteAccountWithAdminInvariant: mocks.deleteAccount,
}));

const routePath = "/api/account";

describe("/api/account route", () => {
  it("confirms self-deletion after deleting the authenticated account", async () => {
    const user = { id: "self-account", role: "OPERATOR", status: "ACTIVE", tenantId: "tenant-own" };
    mocks.auth.mockResolvedValueOnce({ user });
    mocks.deleteAccount.mockResolvedValueOnce({ ok: true, user });
    const origin = "http://localhost:3000";
    const response = await DELETE(new Request(origin + routePath, {
      method: "DELETE", headers: { origin },
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.deleteAccount).toHaveBeenCalledExactlyOnceWith({
      targetUserId: user.id, actorUserId: user.id, action: "SELF_DELETE",
    });
  });

  it("explains why the approver of an Escalas policy cannot delete the account", async () => {
    mocks.auth.mockResolvedValueOnce({ user: { id: "self-account", role: "OPERATOR", status: "ACTIVE" } });
    mocks.deleteAccount.mockResolvedValueOnce({ ok: false, reason: "ESCALA_POLICY_APPROVER" });
    const origin = "http://localhost:3000";
    const response = await DELETE(new Request(origin + routePath, {
      method: "DELETE", headers: { origin },
    }));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatchObject({
      code: "ESCALA_POLICY_APPROVER", message: expect.stringContaining("bloqueie"),
    });
  });

  it.each([
    { method: "PATCH", handler: PATCH },
    { method: "DELETE", handler: DELETE },
  ])("rejects unauthenticated $method requests", async ({ method, handler }) => {
    await expectUnauthenticated(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
    );
  });

  it.each([
    { method: "GET", handler: GET, allow: "PATCH, DELETE" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      allow,
    );
  });
});
