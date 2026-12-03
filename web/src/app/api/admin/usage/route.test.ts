import { describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  expectUnauthenticated,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(async (): Promise<unknown> => null), findUsers: vi.fn(), groupBy: vi.fn() }));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findMany: mocks.findUsers }, userUsageDaily: { groupBy: mocks.groupBy } },
}));

const routePath = "/api/admin/usage";

describe("/api/admin/usage route", () => {
  it("aggregates global historical usage for active administrators and blocks operators", async () => {
    const user = { id: "admin", tenantId: null, role: "ADMIN", status: "ACTIVE" };
    const request = new Request("http://localhost:3000" + routePath + "?period=month");
    mocks.auth.mockResolvedValueOnce({ user: { ...user, role: "OPERATOR" } });
    expect((await GET(request)).status).toBe(403);
    expect(mocks.findUsers).not.toHaveBeenCalled();
    expect(mocks.groupBy).not.toHaveBeenCalled();

    mocks.auth.mockResolvedValueOnce({ user });
    mocks.findUsers.mockResolvedValueOnce([{ id: "employee", name: "Operador", tenant: { name: "Empresa A" } }]);
    mocks.groupBy.mockResolvedValueOnce([
      { userId: "employee", module: "PDF", _sum: { count: 3, inputBytes: 10n, outputBytes: 8n } },
      { userId: "employee", module: "FOTOS", _sum: { count: 2, inputBytes: 4n, outputBytes: 2n } },
    ]);

    const response = await GET(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      period: "month",
      users: [{ id: "employee", total: 5, modules: { PDF: 3, FOTOS: 2, JORNADA: 0 }, inputBytes: "14", outputBytes: "10" }],
    });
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
    { method: "POST", handler: POST, allow: "GET" },
    { method: "PATCH", handler: PATCH, allow: "GET" },
    { method: "DELETE", handler: DELETE, allow: "GET" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      allow,
    );
  });
});
