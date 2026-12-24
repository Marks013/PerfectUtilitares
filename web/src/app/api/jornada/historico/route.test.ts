import { describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake } from "@/test/db-fake";
import { DELETE, GET, POST } from "./route";

const mocks = vi.hoisted(() => ({
  after: vi.fn<(callback: () => Promise<void>) => void>(),
  auth: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/auth", () => ({
  auth: mocks.auth,
}));
vi.mock("next/server", async importOriginal => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: mocks.after,
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/api/rate-limit", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/rate-limit")>()),
  checkSharedRateLimit: vi.fn().mockResolvedValue({ limited: false }),
}));

const routePath = "/api/jornada/historico";
const { all: findMany, deleteAndCount: deleteMany } = dbFake.models.JornadaValidation;

describe("/api/jornada/historico route", () => {
  it.each([
    { method: "GET", handler: GET },
    { method: "DELETE", handler: DELETE },
  ])("rejects unauthenticated $method requests", async ({ method, handler }) => {
    await expectUnauthenticated(handler as unknown as TestRouteHandler, method, routePath);
  });

  it.each([{ method: "POST", handler: POST, allow: "GET, DELETE" }])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
  });

  it("serves retained history without waiting for one shared cleanup", async () => {
    const now = Date.UTC(2026, 10, 4, 12);
    const hour = 60 * 60 * 1_000;
    const cutoff = new Date(now - 30 * 24 * hour);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.auth.mockResolvedValue({
      user: { id: "operator-1", role: "OPERATOR", status: "ACTIVE" },
    });
    const history = [{ id: "validation-1" }];
    findMany.mockResolvedValue(history);
    deleteMany.mockResolvedValue(1);
    const read = () => GET(new Request(`https://example.test${routePath}`));

    try {
      const responses = await Promise.all([read(), read()]);
      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(await response.json()).toEqual(history);
      }
      expect(findMany).toHaveBeenCalledTimes(2);
      expect(findMany).toHaveBeenCalledWith({
        where: { createdAt: { gte: cutoff }, userId: "operator-1" },
        include: { user: { select: { name: true, email: true } } },
        orderBy: { createdAt: "desc" },
        take: 100,
      });
      expect(mocks.after).toHaveBeenCalledTimes(1);
      expect(deleteMany).not.toHaveBeenCalled();

      const callback = mocks.after.mock.calls[0]?.[0];
      expect(callback).toBeTypeOf("function");
      await callback?.();
      expect(deleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { createdAt: { lt: cutoff } },
      });

      clock.mockReturnValue(now + hour - 1);
      expect((await read()).status).toBe(200);
      expect(mocks.after).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(now + hour);
      expect((await read()).status).toBe(200);
      expect(mocks.after).toHaveBeenCalledTimes(2);
      deleteMany.mockRejectedValueOnce(new Error("private test payload"));
      await mocks.after.mock.calls[1]?.[0]();
      expect(deleteMany).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledExactlyOnceWith("[jornada] history retention cleanup failed");
    } finally {
      warning.mockRestore();
      clock.mockRestore();
      mocks.auth.mockResolvedValue(null);
    }
  });

  it.each([
    {
      query: "?scope=selected",
      role: "OPERATOR",
      body: { ids: ["validation-1", "validation-2", "validation-1"] },
      where: { userId: "operator-1", id: { in: ["validation-1", "validation-2"] } },
      audit: { action: "DELETE_SELECTED", entityId: "operator-1", metadata: { requestedCount: 2, deletedCount: 2 } },
    },
    {
      query: "",
      role: "OPERATOR",
      where: { userId: "operator-1" },
      audit: { action: "DELETE_OWN", entityId: "operator-1", metadata: { deletedCount: 2 } },
    },
    { query: "?scope=all", role: "ADMIN", where: {}, audit: { action: "DELETE_ALL", entityId: null, metadata: { deletedCount: 2 } } },
  ])("deletes with the count and the audit entry in one transaction: $audit.action", async ({ query, role, body, where, audit }) => {
    dbFake.reset();
    deleteMany.mockResolvedValue(2);
    mocks.auth.mockResolvedValue({ user: { id: "operator-1", role, status: "ACTIVE" } });

    const response = await DELETE(
      new Request(`https://example.test${routePath}${query}`, {
        method: "DELETE",
        headers: { origin: "https://example.test", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    mocks.auth.mockResolvedValue(null);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, deletedCount: 2 });
    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({ where });
    expect(dbFake.models.AuditLog.create).toHaveBeenCalledExactlyOnceWith({
      data: { userId: "operator-1", entity: "JornadaValidation", ...audit },
    });
    expect(dbFake.calls.every(call => call.inTransaction)).toBe(true);
  });
});
