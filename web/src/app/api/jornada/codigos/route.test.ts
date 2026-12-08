import { describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  expectUnauthenticated,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), count: vi.fn(), findMany: vi.fn() }));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/prisma", () => ({
  prisma: { codigoJornada: { count: mocks.count, findMany: mocks.findMany } },
}));

const routePath = "/api/jornada/codigos";
const requester = (query: string) => new Request(`http://localhost${routePath}${query}`);
const adminSession = { user: { id: "admin", tenantId: null, role: "ADMIN", status: "ACTIVE" } };

describe("/api/jornada/codigos route", () => {
  it("returns a searched page of older codes for an administrator", async () => {
    mocks.auth.mockResolvedValueOnce(adminSession);
    mocks.count.mockResolvedValueOnce(217);
    const found = { id: "older-code", codigo: "J_01", horariosNormalizado: "08:00 12:00" };
    mocks.findMany.mockResolvedValueOnce([found]);

    const response = await GET(requester("?q=J_01&page=5"));
    const where = { OR: [{ codigo: { contains: "J\\_01", mode: "insensitive" } }, { horariosNormalizado: { contains: "J\\_01" } }] };

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ codigos: [found], page: 5, pageCount: 5, total: 217 });
    expect(mocks.count).toHaveBeenLastCalledWith({ where });
    expect(mocks.findMany).toHaveBeenLastCalledWith({
      where,
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      select: { id: true, codigo: true, horariosOriginal: true, horariosNormalizado: true, origem: true },
      skip: 200,
      take: 50,
    });
  });

  it("keeps the array response when the request does not specify pagination", async () => {
    mocks.auth.mockResolvedValueOnce(adminSession);
    const found = { id: "recent-code", codigo: "J02" };
    mocks.findMany.mockResolvedValueOnce([found]);

    const response = await GET(requester(""));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([found]);
  });

  it("encontra um código numérico antigo pela grafia com quatro dígitos, sem alterar o registro", async () => {
    mocks.auth.mockResolvedValueOnce(adminSession);
    mocks.count.mockResolvedValueOnce(1);
    const found = { id: "partial-code", codigo: "3", horariosNormalizado: "13:00 19:00" };
    mocks.findMany.mockResolvedValueOnce([found]);
    const response = await GET(requester("?q=0003&page=1"));
    expect(response.status).toBe(200);
    expect((await response.json()).codigos).toEqual([{ ...found, codigo: "0003" }]);
    expect(mocks.count).toHaveBeenLastCalledWith({ where: { OR: expect.arrayContaining([{ codigo: { in: ["3", "03", "003", "0003"] } }]) } });
    expect(found.codigo).toBe("3");
  });

  it("rejects invalid pagination before querying the catalog", async () => {
    mocks.auth.mockResolvedValueOnce(adminSession);
    mocks.findMany.mockClear();
    mocks.count.mockClear();

    const response = await GET(requester("?page=-5"));

    expect(response.status).toBe(400);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.count).not.toHaveBeenCalled();
  });

  it.each([
    { method: "GET", handler: GET },
    { method: "POST", handler: POST },
  ])("rejects unauthenticated $method requests", async ({ method, handler }) => {
    await expectUnauthenticated(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
    );
  });

  it.each([
    { method: "PATCH", handler: PATCH, allow: "GET, POST" },
    { method: "DELETE", handler: DELETE, allow: "GET, POST" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      allow,
    );
  });
});
