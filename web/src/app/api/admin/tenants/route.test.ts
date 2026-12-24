import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake, uniqueViolation } from "@/test/db-fake";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(async (): Promise<unknown> => null) }));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/api/rate-limit", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/rate-limit")>()),
  checkSharedRateLimit: vi.fn().mockResolvedValue({ limited: false }),
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const routePath = "/api/admin/tenants";
const origin = "http://localhost:3000";
const user = { id: "admin", tenantId: null, role: "ADMIN", status: "ACTIVE" };
const fields = { id: true, name: true, slug: true, createdAt: true, updatedAt: true };

function createRequest(data: unknown) {
  return new Request(origin + routePath, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(data),
  });
}

describe("/api/admin/tenants route", () => {
  beforeEach(() => dbFake.reset());

  it("lets any active administrator list and create companies", async () => {
    const companies = [{ id: "tenant-existing", name: "Empresa Sede", slug: "sede" }];
    mocks.auth.mockResolvedValueOnce({ user });
    dbFake.models.Tenant.all.mockResolvedValueOnce(companies.map(company => ({ ...company, users: 3 })));
    const listed = await GET();
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual(companies.map(company => ({ ...company, _count: { users: 3 } })));
    expect(dbFake.models.Tenant.all).toHaveBeenCalledExactlyOnceWith({ select: { ...fields, users: { _count: true } }, orderBy: { name: "asc" } });

    const data = { name: "Empresa Nova", slug: "nova" };
    const created = { id: "tenant-new", ...data };
    mocks.auth.mockResolvedValueOnce({ user });
    dbFake.models.Tenant.create.mockResolvedValueOnce(created);
    const result = await POST(createRequest(data));
    expect(result.status).toBe(201);
    expect(await result.json()).toEqual(created);
    expect(dbFake.models.Tenant.create).toHaveBeenCalledExactlyOnceWith({ select: fields, data });
    expect(dbFake.models.AuditLog.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: "CREATE", entityId: created.id }),
      }),
    );
  });

  it("writes the company and its audit record in one transaction", async () => {
    const data = { name: "Empresa Segura", slug: "segura" };
    const failure = new Error("trilha indisponível");
    mocks.auth.mockResolvedValueOnce({ user });
    dbFake.models.Tenant.create.mockResolvedValueOnce({ id: "tenant-pending", ...data });
    dbFake.models.AuditLog.create.mockRejectedValueOnce(failure);
    await expect(POST(createRequest(data))).rejects.toBe(failure);
    expect(dbFake.calls.map(call => [call.model, call.terminal, call.inTransaction])).toEqual([
      ["Tenant", "create", true],
      ["AuditLog", "create", true],
    ]);
  });

  it("reports a repeated slug as a conflict", async () => {
    mocks.auth.mockResolvedValueOnce({ user });
    dbFake.models.Tenant.create.mockRejectedValueOnce(uniqueViolation("Tenant_slug_key"));
    const response = await POST(createRequest({ name: "Empresa Sede", slug: "sede" }));
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("TENANT_SLUG_EXISTS");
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
