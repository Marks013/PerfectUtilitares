import { describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake } from "@/test/db-fake";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(async (): Promise<unknown> => null) }));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const routePath = "/api/admin/users";

describe("/api/admin/users route", () => {
  it("lists users across companies for an active administrator", async () => {
    mocks.auth.mockResolvedValueOnce({ user: { id: "admin", tenantId: null, role: "ADMIN", status: "ACTIVE" } });
    const members = [
      { id: "employee-1", tenantId: "tenant-1", role: "OPERATOR", status: "ACTIVE" },
      { id: "employee-2", tenantId: "tenant-2", role: "OPERATOR", status: "ACTIVE" },
    ];
    const findUsers = dbFake.models.User.all;
    findUsers.mockResolvedValueOnce(members);

    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(members);
    expect(findUsers).toHaveBeenCalledOnce();
    expect(findUsers.mock.calls[0]?.[0]).not.toHaveProperty("where");
    expect(findUsers.mock.calls[0]?.[0]).toMatchObject({ orderBy: [{ status: "asc" }, { name: "asc" }] });
    expect(findUsers.mock.calls[0]?.[0]?.select).not.toHaveProperty("passwordHash");
  });

  it.each([{ method: "GET", handler: GET }])("rejects unauthenticated $method requests", async ({ method, handler }) => {
    await expectUnauthenticated(handler as unknown as TestRouteHandler, method, routePath);
  });

  it.each([
    { method: "PATCH", handler: PATCH, allow: "GET" },
    { method: "DELETE", handler: DELETE, allow: "GET" },
    { method: "POST", handler: POST, allow: "GET" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
  });
});
