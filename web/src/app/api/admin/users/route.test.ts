import { describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake } from "@/test/db-fake";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(async (): Promise<unknown> => null) }));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const routePath = "/api/admin/users";

describe("/api/admin/users route", () => {
  const list = (query = "") => GET(new Request(`http://localhost:3000${routePath}${query}`));
  const asAdmin = () => mocks.auth.mockResolvedValueOnce({ user: { id: "admin", tenantId: null, role: "ADMIN", status: "ACTIVE" } });
  const findUsers = dbFake.models.User.all;

  it("lists one page of users across companies for an active administrator", async () => {
    asAdmin();
    const members = Array.from({ length: 51 }, (_, index) => ({ id: `employee-${100 + index}`, tenantId: "tenant-1", role: "OPERATOR", status: "ACTIVE" }));
    findUsers.mockResolvedValueOnce(members);

    const response = await list();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ users: members.slice(0, 50), previousCursor: null, nextCursor: "employee-149" });
    expect(findUsers).toHaveBeenCalledOnce();
    expect(findUsers.mock.calls[0]?.[0]).toMatchObject({ orderBy: { id: "asc" }, take: 51 });
    expect(findUsers.mock.calls[0]?.[0]?.select).not.toHaveProperty("passwordHash");
  });

  it("searches and follows the cursor on the server", async () => {
    findUsers.mockReset();
    asAdmin();
    findUsers.mockResolvedValueOnce([{ id: "employee-2" }]);

    const response = await list("?q=%20Ana%20&after=employee-1");
    expect(await response.json()).toEqual({ users: [{ id: "employee-2" }], previousCursor: "employee-2", nextCursor: null });
    expect(findUsers.mock.calls[0]?.[0]).toMatchObject({ where: { id: { gt: "employee-1" }, OR: expect.any(Array) } });
  });

  it("rejects an invalid page without querying", async () => {
    findUsers.mockReset();
    asAdmin();
    const response = await list("?after=a&before=b");
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("VALIDATION_ERROR");
    expect(findUsers).not.toHaveBeenCalled();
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
