import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake } from "@/test/db-fake";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(async (): Promise<unknown> => null) }));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const findUsers = dbFake.models.User.all;
const groupBy = dbFake.models.UserUsageDaily.aggregate;

const routePath = "/api/admin/usage";
const user = { id: "admin", tenantId: null, role: "ADMIN", status: "ACTIVE" };

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  mocks.auth.mockResolvedValue(null);
});

describe("/api/admin/usage route", () => {
  it("aggregates global historical usage for active administrators and blocks operators", async () => {
    const request = new Request(`http://localhost:3000${routePath}?period=month`);
    mocks.auth.mockResolvedValueOnce({ user: { ...user, role: "OPERATOR" } });
    expect((await GET(request)).status).toBe(403);
    expect(findUsers).not.toHaveBeenCalled();
    expect(groupBy).not.toHaveBeenCalled();

    mocks.auth.mockResolvedValueOnce({ user });
    findUsers.mockResolvedValueOnce([{ id: "employee", name: "Operador", tenant: { name: "Empresa A" } }]);
    groupBy.mockResolvedValueOnce([
      { userId: "employee", module: "PDF", count: 3, inputBytes: 10n, outputBytes: 8n },
      { userId: "employee", module: "FOTOS", count: 2, inputBytes: 4n, outputBytes: 2n },
    ]);

    const response = await GET(request);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({
      period: "month",
      users: [{ id: "employee", total: 5, modules: { PDF: 3, FOTOS: 2, JORNADA: 0 }, inputBytes: "14", outputBytes: "10" }],
    });
  });

  it("keeps the search and period when aggregating a page by stable user IDs", async () => {
    mocks.auth.mockResolvedValue({ user });
    const rows = Array.from({ length: 51 }, (_, i) => ({ id: `member-${i + 100}`, name: "Nome" }));
    findUsers.mockResolvedValueOnce(rows);
    groupBy.mockResolvedValueOnce([]);
    const req = new Request(`http://localhost:3000${routePath}?period=year&q=Nome%5F&after=member-099`);
    const response = await GET(req);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      period: "year",
      previousCursor: "member-100",
      nextCursor: "member-149",
    });
    expect(body.users).toHaveLength(50);
    expect(findUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 51,
        orderBy: { id: "asc" },
        where: {
          id: { gt: "member-099" },
          OR: [{ name: { ilike: "%Nome\\_%" } }, { email: { ilike: "%Nome\\_%" } }],
        },
      }),
    );
    expect(groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["userId", "module"],
        aggregate: { count: { sum: "count" }, inputBytes: { sumBigInt: "inputBytes" }, outputBytes: { sumBigInt: "outputBytes" } },
        where: {
          userId: { in: rows.slice(0, 50).map(({ id }) => id) },
          date: { gte: expect.stringMatching(/^\d{4}-01-01$/), lt: expect.stringMatching(/^\d{4}-01-01$/) },
        },
      }),
    );
  });

  it("walks back from a page and denies the same query after an admin is blocked", async () => {
    mocks.auth.mockResolvedValueOnce({ user });
    findUsers.mockResolvedValueOnce([{ id: "member-102" }, { id: "member-101" }]);
    groupBy.mockResolvedValueOnce([]);
    const req = new Request(`http://localhost:3000${routePath}?period=month&before=member-103`);
    const response = await GET(req);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      previousCursor: null,
      nextCursor: "member-102",
      users: [{ id: "member-101" }, { id: "member-102" }],
    });
    expect(findUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { lt: "member-103" } },
        orderBy: { id: "desc" },
      }),
    );
    mocks.auth.mockResolvedValueOnce({ user: { ...user, status: "BLOCKED" } });
    expect((await GET(req)).status).toBe(403);
    expect(findUsers).toHaveBeenCalledTimes(1);
  });

  it("rejects conflicting cursors and skips usage reads when no user matches", async () => {
    mocks.auth.mockResolvedValue({ user });
    const url = `http://localhost:3000${routePath}`;
    expect((await GET(new Request(`${url}?after=a&before=b`))).status).toBe(400);
    expect(findUsers).not.toHaveBeenCalled();
    findUsers.mockResolvedValueOnce([]);
    const response = await GET(new Request(`${url}?q=nenhum`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ users: [], nextCursor: null, previousCursor: null });
    expect(groupBy).not.toHaveBeenCalled();
  });

  it.each([{ method: "GET", handler: GET }])("rejects unauthenticated $method requests", async ({ method, handler }) => {
    await expectUnauthenticated(handler as unknown as TestRouteHandler, method, routePath);
  });

  it.each([
    { method: "POST", handler: POST, allow: "GET" },
    { method: "PATCH", handler: PATCH, allow: "GET" },
    { method: "DELETE", handler: DELETE, allow: "GET" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
  });
});
