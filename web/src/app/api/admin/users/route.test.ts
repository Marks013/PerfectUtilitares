import { describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  expectUnauthenticated,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(async (): Promise<unknown> => null), findUsers: vi.fn() }));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findMany: mocks.findUsers } } }));

const routePath = "/api/admin/users";

describe("/api/admin/users route", () => {
  it("lists users across companies for an active administrator", async () => {
    mocks.auth.mockResolvedValueOnce({ user: { id: "admin", tenantId: null, role: "ADMIN", status: "ACTIVE" } });
    const members = [
      { id: "employee-1", tenantId: "tenant-1", role: "OPERATOR", status: "ACTIVE" },
      { id: "employee-2", tenantId: "tenant-2", role: "OPERATOR", status: "ACTIVE" },
    ];
    mocks.findUsers.mockResolvedValueOnce(members);

    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(members);
    expect(mocks.findUsers).toHaveBeenCalledOnce();
    expect(mocks.findUsers.mock.calls[0]?.[0]).not.toHaveProperty("where");
  });

  it.each([
    { method: "GET", handler: GET },
  ])("rejects unauthenticated $method requests", async ({ method, handler }) => {
    await expectUnauthenticated(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
    );
  });

  it.each([
    { method: "PATCH", handler: PATCH, allow: "GET" },
    { method: "DELETE", handler: DELETE, allow: "GET" },
    { method: "POST", handler: POST, allow: "GET" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      allow,
    );
  });
});
