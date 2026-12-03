import { describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  expectUnauthenticated,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(async (): Promise<unknown> => null), findTenants: vi.fn(),
  createTenant: vi.fn(), createAuditLog: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/api/rate-limit", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/rate-limit")>(),
  checkSharedRateLimit: vi.fn().mockResolvedValue({ limited: false }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    tenant: { findMany: mocks.findTenants, create: mocks.createTenant },
    auditLog: { create: mocks.createAuditLog },
  },
}));

const routePath = "/api/admin/tenants";

describe("/api/admin/tenants route", () => {
  it("lets any active administrator list and create companies", async () => {
    const user = { id: "admin", tenantId: null, role: "ADMIN", status: "ACTIVE" };
    const companies = [{ id: "tenant-existing", name: "Empresa Sede", slug: "sede" }];
    mocks.auth.mockResolvedValueOnce({ user });
    mocks.findTenants.mockResolvedValueOnce(companies);
    const listed = await GET();
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual(companies);
    expect(mocks.findTenants).toHaveBeenCalledOnce();
    expect(mocks.findTenants.mock.calls[0]?.[0]).not.toHaveProperty("where");

    const origin = "http://localhost:3000";
    const data = { name: "Empresa Nova", slug: "nova" };
    const createRequest = () => new Request(origin + routePath, {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    const created = { id: "tenant-new", ...data };
    mocks.auth.mockResolvedValueOnce({ user });
    mocks.createTenant.mockResolvedValueOnce(created);
    const result = await POST(createRequest());
    expect(result.status).toBe(201);
    expect(await result.json()).toEqual(created);
    expect(mocks.createTenant).toHaveBeenCalledExactlyOnceWith({ data });
    expect(mocks.createAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      data: expect.objectContaining({ action: "CREATE", entityId: created.id }),
    }));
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
