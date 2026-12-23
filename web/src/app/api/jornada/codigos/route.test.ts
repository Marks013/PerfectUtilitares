import { describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake, uniqueViolation } from "@/test/db-fake";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/api/security", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));

const { aggregate: count, all: findMany, create } = dbFake.models.CodigoJornada;

const routePath = "/api/jornada/codigos";
const requester = (query: string) => new Request(`http://localhost${routePath}${query}`);
const adminSession = { user: { id: "admin", tenantId: null, role: "ADMIN", status: "ACTIVE" } };

describe("/api/jornada/codigos route", () => {
  it("returns a searched page of older codes for an administrator", async () => {
    mocks.auth.mockResolvedValueOnce(adminSession);
    count.mockResolvedValueOnce({ n: 217 });
    const found = { id: "older-code", codigo: "J_01", horariosNormalizado: "08:00 12:00" };
    findMany.mockResolvedValueOnce([found]);

    const response = await GET(requester("?q=J_01&page=5"));
    const where = { OR: [{ codigo: { ilike: "%J\\_01%" } }, { horariosNormalizado: { like: "%J\\_01%" } }] };

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ codigos: [found], page: 5, pageCount: 5, total: 217 });
    expect(count).toHaveBeenLastCalledWith({ where, aggregate: { n: "count" } });
    expect(findMany).toHaveBeenLastCalledWith({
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
    findMany.mockResolvedValueOnce([found]);

    const response = await GET(requester(""));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([found]);
  });

  it("encontra um código numérico antigo pela grafia com quatro dígitos, sem alterar o registro", async () => {
    mocks.auth.mockResolvedValueOnce(adminSession);
    count.mockResolvedValueOnce({ n: 1 });
    const found = { id: "partial-code", codigo: "3", horariosNormalizado: "13:00 19:00" };
    findMany.mockResolvedValueOnce([found]);
    const response = await GET(requester("?q=0003&page=1"));
    expect(response.status).toBe(200);
    expect((await response.json()).codigos).toEqual([{ ...found, codigo: "0003" }]);
    expect(count).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { OR: expect.arrayContaining([{ codigo: { in: ["3", "03", "003", "0003"] } }]) } }),
    );
    expect(found.codigo).toBe("3");
  });

  it("rejects invalid pagination before querying the catalog", async () => {
    mocks.auth.mockResolvedValueOnce(adminSession);
    findMany.mockClear();
    count.mockClear();

    const response = await GET(requester("?page=-5"));

    expect(response.status).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  it("creates a code with its audit entry and answers 409 to a repeated clock", async () => {
    dbFake.reset();
    const post = () => {
      mocks.auth.mockResolvedValueOnce(adminSession);
      return POST(
        new Request(`http://localhost${routePath}`, {
          method: "POST",
          headers: { origin: "http://localhost", "content-type": "application/json" },
          body: JSON.stringify({ codigo: "987", horariosOriginal: "08:00 12:00" }),
        }),
      );
    };
    const data = { codigo: "0987", horariosOriginal: "08:00 12:00", horariosNormalizado: "08:00 12:00" };
    create.mockResolvedValueOnce({ id: "new-code", ...data });

    const created = await post();

    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: "new-code", ...data });
    expect(create).toHaveBeenLastCalledWith({ data: { ...data, origem: "MANUAL" } });
    expect(dbFake.models.AuditLog.create).toHaveBeenCalledExactlyOnceWith({
      data: { userId: "admin", action: "CREATE", entity: "CodigoJornada", entityId: "new-code", metadata: data },
    });
    expect(dbFake.calls.map(call => [call.model, call.inTransaction])).toEqual([
      ["CodigoJornada", true],
      ["AuditLog", true],
    ]);

    create.mockRejectedValueOnce(uniqueViolation("CodigoJornada_horariosNormalizado_key"));
    const repeated = await post();
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({ error: { code: "CODIGO_HORARIO_EXISTS" } });
  });

  it.each([
    { method: "GET", handler: GET },
    { method: "POST", handler: POST },
  ])("rejects unauthenticated $method requests", async ({ method, handler }) => {
    await expectUnauthenticated(handler as unknown as TestRouteHandler, method, routePath);
  });

  it.each([
    { method: "PATCH", handler: PATCH, allow: "GET, POST" },
    { method: "DELETE", handler: DELETE, allow: "GET, POST" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
  });
});
