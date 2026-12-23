import { afterEach, describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";
import { DELETE, GET, PATCH, POST } from "./route";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(async (): Promise<unknown> => null),
  findInvitations: vi.fn(),
  findTenant: vi.fn(),
  createInvitation: vi.fn(),
  createAuditLog: vi.fn(),
  transaction: vi.fn(),
}));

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
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    tenant: { findUnique: mocks.findTenant },
    user: { findUnique: vi.fn().mockResolvedValue(null) },
    userInvitation: { findMany: mocks.findInvitations, create: mocks.createInvitation },
    auditLog: { create: mocks.createAuditLog },
  },
}));

const routePath = "/api/admin/invitations";

describe("/api/admin/invitations route", () => {
  const user = { id: "admin-tenant", tenantId: "tenant-own", role: "ADMIN", status: "ACTIVE" };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("lists invitations across companies within the retention window without exposing recovery requests", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
    mocks.auth.mockResolvedValueOnce({ user });
    const history = [{ id: "invitation-other", tenantId: "tenant-other", email: "invite@example.test" }];
    mocks.findInvitations.mockResolvedValueOnce(history);

    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(history);
    expect(mocks.findInvitations).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { purpose: "INVITATION", expiresAt: { gte: new Date("2026-11-02T12:00:00Z") } },
      }),
    );
  });

  it("lets an administrator create an invitation for another company", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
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
    mocks.findTenant.mockResolvedValueOnce({ id: tenantId, name: "Outra Empresa" });
    const invitation = { id: "invitation-other", tenantId, ...data };
    mocks.createInvitation.mockResolvedValueOnce(invitation);
    mocks.transaction.mockImplementationOnce(run =>
      run({
        $queryRaw: vi.fn(),
        user: { findUnique: vi.fn().mockResolvedValue(null) },
        userInvitation: { findFirst: vi.fn().mockResolvedValue(null), create: mocks.createInvitation },
        auditLog: { create: mocks.createAuditLog },
      }),
    );
    const response = await POST(request(tenantId));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ ...invitation, inviteUrl: expect.stringMatching(/\/convite\/[A-Za-z0-9_-]{43}$/) });
    expect(mocks.createInvitation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({ ...data, tenantId, invitedById: user.id, tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/) }),
      }),
    );
    expect(mocks.createAuditLog).toHaveBeenCalledOnce();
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
