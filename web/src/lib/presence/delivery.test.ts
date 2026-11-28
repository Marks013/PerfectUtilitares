import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deliverPresenceInvitations,
  processDuePresenceReminders,
  retryDuePresenceDeliveries,
  retryPresenceInvitation,
} from "@/lib/presence/delivery";

const mocks = vi.hoisted(() => {
  const prisma = {
    presenceEvent: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
    presenceDelivery: {
      upsert: vi.fn(),
      updateMany: vi.fn(),
      updateManyAndReturn: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    presenceGuest: { update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
    presenceGuestSession: { updateMany: vi.fn() },
    presenceActivity: { create: vi.fn() },
    $transaction: vi.fn(),
  };
  return { prisma, send: vi.fn(), captureMessage: vi.fn() };
});

vi.mock("@sentry/nextjs", () => ({ captureMessage: mocks.captureMessage }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/email/resend", () => ({
  sendPresenceInvitationEmail: mocks.send,
  sendPresenceReminderEmail: mocks.send,
}));
vi.mock("@/lib/presence/tokens", () => ({
  derivePresenceInvitationToken: () => `c_${"a".repeat(43)}`,
  derivePresenceShortCode: () => `p_${"b".repeat(16)}`,
  hashPresenceSecret: () => "hashed-token",
}));

const event = {
  id: "event-1",
  status: "PUBLISHED",
  confirmationDeadline: new Date("2099-01-01T00:00:00Z"),
  guests: [{ id: "guest-1", email: "guest@example.test" }],
};
const delivery = {
  id: "delivery-1",
  eventId: "event-1",
  guestId: "guest-1",
  idempotencyKey: "invite:request-1:guest-1",
  kind: "INVITATION",
  status: "SENDING",
  attemptCount: 1,
  updatedAt: new Date("2026-08-13T11:00:00Z"),
  lastErrorCode: "SEND_PREPARED",
  guest: {
    id: "guest-1",
    name: "Ana",
    email: "guest@example.test",
    guestSlug: "ana",
    tokenHash: "previous-token-hash",
    shortCodeHash: "previous-short-code-hash",
    tokenRevokedAt: null,
    accessVersion: 4,
  },
  event: {
    eventSlug: "formatura",
    title: "Formatura",
    startsAt: new Date("2098-12-20T22:00:00Z"),
    venueName: "Salão",
    timeZone: "America/Sao_Paulo",
  },
};

describe("presence invitation delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AUTH_SECRET", "test-secret");
    mocks.prisma.presenceEvent.findFirst.mockResolvedValue(event);
    mocks.prisma.presenceEvent.findMany.mockResolvedValue([]);
    mocks.prisma.presenceGuest.findMany.mockResolvedValue([]);
    mocks.prisma.presenceEvent.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.presenceDelivery.upsert.mockResolvedValue({ id: "delivery-1" });
    mocks.prisma.presenceDelivery.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.presenceDelivery.updateManyAndReturn.mockResolvedValue([{ attemptCount: 1 }]);
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValue(delivery);
    mocks.prisma.presenceDelivery.findMany.mockResolvedValue([]);
    mocks.prisma.presenceGuest.update.mockReturnValue({ operation: "guest-update" });
    mocks.prisma.presenceGuestSession.updateMany.mockReturnValue({ operation: "session-update" });
    mocks.prisma.presenceGuest.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.$transaction.mockImplementation(async (operation: unknown) => {
      if (typeof operation === "function") {
        return operation({
          presenceDelivery: { updateMany: mocks.prisma.presenceDelivery.updateMany },
          presenceGuest: { updateMany: mocks.prisma.presenceGuest.updateMany },
          presenceGuestSession: {
            updateMany: mocks.prisma.presenceGuestSession.updateMany,
          },
        });
      }
      return [];
    });
    mocks.prisma.presenceActivity.create.mockResolvedValue({});
    mocks.send.mockResolvedValue("provider-message-1");
  });

  it("sends and persists the provider result without storing the raw token", async () => {
    const result = await deliverPresenceInvitations({
      eventId: "event-1",
      tenantId: "tenant-1",
      actorUserId: "admin-1",
      guestIds: ["guest-1"],
      requestId: "request-1",
      baseUrl: "https://perfect.example.test",
    });

    expect(result).toMatchObject({ kind: "OK", results: [{ status: "SENT" }] });
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "guest@example.test",
        idempotencyKey: "presence/delivery-1",
        inviteUrl: `https://perfect.example.test/p/p_${"b".repeat(16)}`,
      }),
    );
    expect(mocks.prisma.presenceDelivery.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SENT", providerMessageId: "provider-message-1" }),
      }),
    );
  });

  it("does not resend a delivery already confirmed by the provider", async () => {
    mocks.prisma.presenceDelivery.updateManyAndReturn.mockResolvedValue([]);
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValue({ ...delivery, status: "DELIVERED" });

    const result = await deliverPresenceInvitations({
      eventId: "event-1",
      tenantId: "tenant-1",
      actorUserId: "admin-1",
      guestIds: ["guest-1", "guest-1"],
      requestId: "request-1",
      baseUrl: "https://perfect.example.test",
    });

    expect(result).toMatchObject({ kind: "OK", results: [{ status: "SENT", reason: "ALREADY_SENT" }] });
    expect(mocks.prisma.presenceDelivery.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("records a retryable failure without leaking the provider payload", async () => {
    mocks.send.mockRejectedValue(new Error("RESEND_RATE_LIMIT_EXCEEDED"));

    const result = await deliverPresenceInvitations({
      eventId: "event-1",
      tenantId: "tenant-1",
      actorUserId: "admin-1",
      guestIds: ["guest-1"],
      requestId: "request-1",
      baseUrl: "https://perfect.example.test",
    });

    expect(result).toMatchObject({ kind: "OK", results: [{ status: "FAILED" }] });
    expect(mocks.prisma.presenceDelivery.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "FAILED",
          lastErrorCode: "RESEND_RATE_LIMIT_EXCEEDED",
          nextAttemptAt: expect.any(Date),
        }),
      }),
    );
    expect(mocks.captureMessage).toHaveBeenCalledWith(
      "Presence email delivery failed",
      expect.objectContaining({
        tags: expect.objectContaining({ errorCode: "RESEND_RATE_LIMIT_EXCEEDED" }),
      }),
    );
    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(mocks.prisma.presenceGuest.updateMany).toHaveBeenCalledWith({
      where: {
        id: "guest-1",
        tokenHash: "hashed-token",
        shortCodeHash: "hashed-token",
        accessVersion: 5,
      },
      data: {
        tokenHash: "previous-token-hash",
        shortCodeHash: "previous-short-code-hash",
        tokenRevokedAt: null,
        accessVersion: 4,
      },
    });
    expect(mocks.prisma.presenceGuestSession.updateMany).toHaveBeenLastCalledWith({
      where: { guestId: "guest-1", revokedAt: expect.any(Date) },
      data: { revokedAt: null },
    });
  });

  it("rejects retries for deliveries outside the administrator tenant", async () => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue(null);
    await expect(
      retryPresenceInvitation({
        eventId: "event-1",
        deliveryId: "delivery-1",
        tenantId: "tenant-other",
        actorUserId: "admin-1",
        baseUrl: "https://perfect.example.test",
      }),
    ).resolves.toEqual({ kind: "DELIVERY_NOT_FOUND" });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reclaims sends interrupted before provider delivery and keeps active links", async () => {
    const now = new Date("2026-08-13T12:00:00Z");
    const stale = { status: "SENDING", updatedAt: { lte: new Date("2026-08-13T11:55:00Z") } };
    mocks.prisma.presenceDelivery.findMany.mockResolvedValue([{ id: "delivery-1" }]);
    mocks.prisma.presenceDelivery.updateManyAndReturn.mockResolvedValue([{ attemptCount: 2 }]);
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValue({
      ...delivery,
      attemptCount: 2,
      guest: { ...delivery.guest, tokenHash: "hashed-token", shortCodeHash: "hashed-token" },
    });

    await expect(retryDuePresenceDeliveries({
      now,
      baseUrl: "https://perfect.example.test",
    })).resolves.toEqual({ processed: 1, sent: 1, failed: 0 });

    expect(mocks.prisma.presenceDelivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { OR: [expect.objectContaining({ status: "FAILED", nextAttemptAt: { lte: now } }), stale] } }),
    );
    expect(mocks.prisma.presenceDelivery.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({
        id: "delivery-1", OR: expect.arrayContaining([{ ...stale, lastErrorCode: "SEND_PREPARED" }]),
      }) }),
    );
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ idempotencyKey: "presence/delivery-1" }),
    );
    expect(mocks.prisma.presenceGuest.update).not.toHaveBeenCalled();
    expect(mocks.prisma.presenceGuestSession.updateMany).not.toHaveBeenCalled();
  });

  const retryInput = {
    eventId: "event-1",
    deliveryId: "delivery-1",
    tenantId: "tenant-1",
    actorUserId: "admin-1",
    baseUrl: "https://perfect.example.test",
  };

  it("lets a manual retry claim an expired send and keeps the winning attempt fenced", async () => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({ id: "delivery-1" });
    mocks.prisma.presenceDelivery.updateManyAndReturn
      .mockResolvedValueOnce([{ attemptCount: 2 }])
      .mockResolvedValueOnce([]);
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValue({ ...delivery, attemptCount: 2 });

    const results = await Promise.all([
      retryPresenceInvitation(retryInput),
      retryPresenceInvitation(retryInput),
    ]);

    expect(results).toMatchObject([
      { kind: "OK", result: { status: "SENT" } },
      { kind: "DELIVERY_BUSY" },
    ]);
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.prisma.presenceDelivery.updateMany).toHaveBeenLastCalledWith({
      where: { id: "delivery-1", status: "SENDING", attemptCount: 2, lastErrorCode: "SEND_IN_FLIGHT" },
      data: expect.objectContaining({ status: "SENT" }),
    });
  });

  it("does not overwrite SENT when the worker wins before manual claim", async () => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({ id: "delivery-1" });
    mocks.prisma.presenceDelivery.updateManyAndReturn.mockResolvedValue([]);
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValue({ ...delivery, status: "SENT" });

    await expect(retryPresenceInvitation(retryInput)).resolves.toEqual({ kind: "ALREADY_SENT" });

    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.prisma.presenceDelivery.updateMany).not.toHaveBeenCalled();
  });

  it("keeps the accepted delivery sent when the audit is unavailable", async () => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({ id: "delivery-1" });
    mocks.prisma.presenceActivity.create.mockRejectedValueOnce(new Error("audit unavailable"));

    await expect(retryPresenceInvitation(retryInput)).resolves.toMatchObject({
      kind: "OK",
      result: { status: "SENT" },
    });

    expect(mocks.prisma.presenceDelivery.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "SENT" }) }),
    );
    expect(mocks.prisma.presenceGuest.updateMany).not.toHaveBeenCalled();
    expect(mocks.captureMessage).toHaveBeenCalledWith(
      "Presence delivery audit failed",
      expect.objectContaining({ level: "error" }),
    );
  });

  it.each([null, "SEND_IN_FLIGHT"])("does not resend an expired ambiguous claim with marker %s", async (lastErrorCode) => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({ id: "delivery-1" });
    mocks.prisma.presenceDelivery.updateManyAndReturn.mockResolvedValue([]);
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValue({ ...delivery, lastErrorCode });

    await expect(retryPresenceInvitation(retryInput)).resolves.toEqual({ kind: "DELIVERY_UNCONFIRMED" });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.prisma.presenceDelivery.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: delivery.id, status: "SENDING", attemptCount: 1, lastErrorCode, updatedAt: delivery.updatedAt },
      data: { status: "FAILED", lastErrorCode: "DELIVERY_UNCONFIRMED", nextAttemptAt: null },
    });
  });

  it("keeps the link and prevents retries after a provider idempotency conflict", async () => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({ id: "delivery-1" });
    mocks.send.mockRejectedValueOnce(new Error("RESEND_INVALID_IDEMPOTENT_REQUEST"));

    await expect(retryPresenceInvitation(retryInput)).resolves.toEqual({ kind: "DELIVERY_UNCONFIRMED" });
    expect(mocks.prisma.presenceDelivery.updateMany).toHaveBeenLastCalledWith({
      where: { id: delivery.id, status: "SENDING", attemptCount: 1, lastErrorCode: "SEND_IN_FLIGHT" },
      data: { status: "FAILED", lastErrorCode: "DELIVERY_UNCONFIRMED", nextAttemptAt: null },
    });
    expect(mocks.prisma.presenceGuest.updateMany).not.toHaveBeenCalled();
  });

  it("keeps a provider-started claim fenced if acceptance cannot be persisted", async () => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({ id: "delivery-1" });
    mocks.prisma.presenceDelivery.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("write unavailable"));

    await expect(retryPresenceInvitation(retryInput)).resolves.toEqual({ kind: "DELIVERY_UNCONFIRMED" });
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.prisma.presenceDelivery.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: delivery.id, status: "SENDING", attemptCount: 1, lastErrorCode: "SEND_PREPARED" },
      data: { lastErrorCode: "SEND_IN_FLIGHT" },
    });
    expect(mocks.prisma.presenceGuest.updateMany).not.toHaveBeenCalled();
  });

  it("creates one idempotent reminder for each pending guest", async () => {
    const reminderAt = new Date("2026-08-13T11:00:00.000Z");
    mocks.prisma.presenceEvent.findMany.mockResolvedValue([
      { id: "event-1", reminderAt },
    ]);
    mocks.prisma.presenceGuest.findMany
      .mockResolvedValueOnce([{ id: "guest-1" }])
      .mockResolvedValueOnce([]);
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValue({
      ...delivery,
      kind: "REMINDER",
    });

    const result = await processDuePresenceReminders({
      baseUrl: "https://perfect.example.test",
      now: new Date("2026-08-13T12:00:00.000Z"),
    });

    expect(result).toEqual({ events: 1, sent: 1, failed: 0 });
    expect(mocks.prisma.presenceDelivery.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          kind: "REMINDER",
          idempotencyKey: `reminder:${reminderAt.toISOString()}:guest-1`,
        }),
      }),
    );
    expect(mocks.prisma.presenceEvent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { reminderProcessedAt: expect.any(Date) } }),
    );
  });

  it("paginates all pending guests before marking the reminder complete", async () => {
    const reminderAt = new Date("2026-08-13T11:00:00.000Z");
    mocks.prisma.presenceEvent.findMany.mockResolvedValue([
      { id: "event-1", reminderAt },
    ]);
    mocks.prisma.presenceGuest.findMany
      .mockReset()
      .mockResolvedValueOnce([{ id: "guest-1" }, { id: "guest-2" }])
      .mockResolvedValueOnce([{ id: "guest-3" }]);

    const result = await processDuePresenceReminders({
      baseUrl: "https://perfect.example.test",
      now: new Date("2026-08-13T12:00:00.000Z"),
      guestPageSize: 2,
    });

    expect(result).toEqual({ events: 1, sent: 3, failed: 0 });
    expect(mocks.prisma.presenceGuest.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        cursor: { id: "guest-2" },
        skip: 1,
        take: 2,
      }),
    );
    expect(mocks.prisma.presenceDelivery.upsert).toHaveBeenCalledTimes(3);
    expect(mocks.prisma.presenceEvent.updateMany).toHaveBeenCalledTimes(1);
  });
});
