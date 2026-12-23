import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/test/unimed-route-rate-limit.mock";

const mocks = vi.hoisted(() => ({
  requireUnimedAccess: vi.fn(),
  findMany: vi.fn(),
  transaction: vi.fn(),
  updateMany: vi.fn(),
  auditCreate: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/unimed/access.server", () => ({
  requireUnimedAccess: mocks.requireUnimedAccess,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    unimedEmailEvent: { findMany: mocks.findMany },
    $transaction: mocks.transaction,
  },
}));

import { GET, POST } from "./route";

const now = new Date("2026-12-03T19:00:00.000Z");
const cutoff = new Date("2026-12-03T18:55:00.000Z");
const validInput = {
  eventId: "email-attempt-1",
  deliveredRecipients: 1,
  rejectedRecipients: 1,
  confirmed: true,
};
const access = {
  ok: true,
  tenantId: "tenant-test",
  moduleSessionId: "module-admin-session",
  operatorName: "Administrador",
  accessLevel: "ADMIN",
};

function request(method: "GET" | "POST", body = validInput, origin = "http://localhost") {
  return new Request("http://localhost/api/unimed/email/reconciliacao", {
    method,
    headers: { "Content-Type": "application/json", origin },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}

describe("Unimed e-mail reconciliation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.clearAllMocks();
    mocks.requireUnimedAccess.mockResolvedValue(access);
    mocks.findMany.mockResolvedValue([
      {
        id: validInput.eventId,
        updatedAt: cutoff,
        subjectSequence: 3,
      },
    ]);
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.auditCreate.mockResolvedValue({});
    mocks.transaction.mockImplementation(perform =>
      perform({
        unimedEmailEvent: { updateMany: mocks.updateMany },
        auditLog: { create: mocks.auditCreate },
      }),
    );
  });

  afterEach(() => vi.useRealTimers());

  it("lists only the authorized tenant's stale references without private fields", async () => {
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.requireUnimedAccess).toHaveBeenCalledWith("MANAGE_CONFIG");
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { tenantId: access.tenantId, status: "SENDING", updatedAt: { lte: cutoff } },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: 30,
      select: { id: true, updatedAt: true, subjectSequence: true },
    });
    expect(await response.json()).toEqual({
      attempts: [{ id: validInput.eventId, updatedAt: cutoff.toISOString(), subjectSequence: 3 }],
    });
  });

  it.each([
    [0, 2, "FAILED", "UNIMED_EMAIL_RECONCILED_NOT_DELIVERED"],
    [1, 1, "PARTIAL", null],
    [2, 0, "SENT", null],
  ])("records %i deliveries and %i rejections as %s", async (deliveredRecipients, rejectedRecipients, status, errorCode) => {
    const response = await POST(request("POST", { ...validInput, deliveredRecipients, rejectedRecipients }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ reconciled: true });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: validInput.eventId, tenantId: access.tenantId, status: "SENDING", updatedAt: { lte: cutoff } },
      data: expect.objectContaining({
        status,
        errorCode,
        recipientCount: deliveredRecipients,
        rejectedRecipientCount: rejectedRecipients,
        completedAt: now,
      }),
    });
    expect(mocks.auditCreate).toHaveBeenCalledExactlyOnceWith({
      data: {
        action: "RECONCILE_DELIVERY",
        entity: "UnimedEmail",
        entityId: validInput.eventId,
        metadata: {
          tenantId: access.tenantId,
          moduleSessionId: access.moduleSessionId,
          accessLevel: "ADMIN",
          accessChannel: "UNIMED_MODULE_PASSWORD",
          status,
          deliveredRecipients,
          rejectedRecipients,
        },
      },
    });
  });

  it("refuses both reads and writes by a manager with configuration permission", async () => {
    mocks.requireUnimedAccess.mockResolvedValue({ ...access, accessLevel: "MANAGER" });
    expect((await GET(request("GET"))).status).toBe(403);
    expect((await POST(request("POST"))).status).toBe(403);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a missing session and a foreign origin", async () => {
    mocks.requireUnimedAccess.mockResolvedValue({ ok: false, response: new Response(null, { status: 401 }) });
    expect((await GET(request("GET"))).status).toBe(401);
    expect((await POST(request("POST", validInput, "https://elsewhere.test"))).status).toBe(403);
    expect(mocks.requireUnimedAccess).toHaveBeenCalledTimes(1);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    { confirmed: false },
    { deliveredRecipients: 0, rejectedRecipients: 0 },
    { deliveredRecipients: -1 },
    { deliveredRecipients: 1.5 },
    { deliveredRecipients: 10, rejectedRecipients: 1 },
  ])("rejects invalid confirmation or recipient counts", async fields => {
    expect((await POST(request("POST", { ...validInput, ...fields }))).status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("does not distinguish a missing attempt from a request whose guarded update lost the race", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    const response = await POST(request("POST"));
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "UNIMED_EMAIL_RECONCILIATION_UNAVAILABLE" },
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});
