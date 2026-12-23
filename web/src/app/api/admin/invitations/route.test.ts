import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";
import { dbFake } from "@/test/db-fake";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(async (): Promise<unknown> => null) }));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/api/rate-limit", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/rate-limit")>()),
  checkSharedRateLimit: vi.fn().mockResolvedValue({ limited: false }),
}));
vi.mock("@/lib/email/resend", () => ({
  getAppUrl: () => "http://localhost:3000",
  sendInvitationEmail: vi.fn(),
  invitationEmailFingerprint: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const routePath = "/api/admin/invitations";

describe("/api/admin/invitations route", () => {
  const user = { id: "admin-tenant", tenantId: "tenant-own", role: "ADMIN", status: "ACTIVE" };

  beforeEach(() => dbFake.reset());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("lists invitations across companies within the retention window without exposing recovery requests", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
    mocks.auth.mockResolvedValueOnce({ user });
    const history = [{ id: "invitation-other", tenantId: "tenant-other", email: "invite@example.test" }];
    dbFake.models.UserInvitation.all.mockResolvedValueOnce(history);

    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(history);
    expect(dbFake.models.UserInvitation.all).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { purpose: "INVITATION", expiresAt: { gte: new Date("2026-11-02T12:00:00Z") } },
        orderBy: { createdAt: "desc" },
        take: 200,
      }),
    );
    expect(dbFake.models.UserInvitation.all.mock.calls[0]?.[0]?.select).not.toHaveProperty("tokenHash");
  });

  it("lets an administrator create an invitation for another company", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("AUTH_SECRET", "test-only-placeholder-secret-material");
    const origin = "http://localhost:3000";
    const data = { name: "Pessoa Teste", email: "invite@example.test", role: "OPERATOR" };
    const request = (tenantId: string) =>
      new Request(origin + routePath, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ ...data, tenantId }),
      });
    const tenantId = "tenant-other";
    mocks.auth.mockResolvedValueOnce({ user });
    dbFake.models.Tenant.first.mockResolvedValueOnce({ id: tenantId, name: "Outra Empresa" });
    const invitation = { id: "invitation-other", tenantId, ...data };
    dbFake.models.UserInvitation.create.mockResolvedValueOnce({ ...invitation, createdAt: new Date() });
    const response = await POST(request(tenantId));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ ...invitation, inviteUrl: expect.stringMatching(/\/convite\/[A-Za-z0-9_-]{43}$/) });
    expect(dbFake.models.UserInvitation.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({ ...data, tenantId, invitedById: user.id, tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/) }),
      }),
    );
    expect(dbFake.models.AuditLog.create).toHaveBeenCalledOnce();
    expect(dbFake.query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql: expect.stringContaining("pg_advisory_xact_lock") }));
    expect(dbFake.calls.filter(call => call.inTransaction).map(call => `${call.model}.${call.terminal}`)).toEqual([
      "User.first",
      "UserInvitation.first",
      "UserInvitation.create",
      "AuditLog.create",
    ]);
    // Só um pedido idêntico do mesmo administrador, ainda válido, é reaproveitado.
    expect(dbFake.calls.find(call => call.model === "UserInvitation" && call.terminal === "first")?.args.where).toEqual({
      ...data,
      tenantId,
      invitedById: user.id,
      purpose: "INVITATION",
      acceptedAt: null,
      expiresAt: { gt: expect.any(Date) },
      invitationOrigin: { not: null },
    });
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
