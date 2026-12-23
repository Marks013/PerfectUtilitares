import { beforeEach, describe, expect, it, vi } from "vitest";
import { deliverPresenceInvitations, processDuePresenceReminders, retryDuePresenceDeliveries, retryPresenceInvitation } from "@/lib/presence/delivery";

const mocks = vi.hoisted(() => {
  const prisma = {
    $executeRaw: vi.fn(),
    presenceEvent: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
    presenceDelivery: {
      createMany: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    presenceGuest: { update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
    presenceGuestSession: { updateMany: vi.fn() },
    presenceWebhookEvent: { findMany: vi.fn(), updateMany: vi.fn() },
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
const sendRequest = {
  eventId: "event-1",
  tenantId: "tenant-1",
  actorUserId: "admin-1",
  guestIds: ["guest-1"],
  requestId: "request-audit",
  baseUrl: "https://perfect.example.test",
};

describe("presence invitation delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AUTH_SECRET", "test-secret");
    mocks.prisma.presenceEvent.findFirst.mockResolvedValue(event);
    mocks.prisma.presenceEvent.findMany.mockResolvedValue([]);
    mocks.prisma.presenceGuest.findMany.mockResolvedValue([]);
    mocks.prisma.presenceEvent.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.presenceDelivery.createMany.mockResolvedValue({ count: 1 });
    mocks.prisma.presenceDelivery.findMany.mockImplementation(async ({ where }) =>
      (where.idempotencyKey?.in ?? []).map((idempotencyKey: string, index: number) => ({
        id: `delivery-${index + 1}`,
        idempotencyKey,
      })),
    );
    mocks.prisma.presenceDelivery.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValue(delivery);
    mocks.prisma.presenceDelivery.update.mockResolvedValue({});
    mocks.prisma.$executeRaw.mockResolvedValue(1);
    mocks.prisma.presenceWebhookEvent.findMany.mockResolvedValue([]);
    mocks.prisma.presenceGuest.update.mockReturnValue({ operation: "guest-update" });
    mocks.prisma.presenceGuestSession.updateMany.mockReturnValue({ operation: "session-update" });
    mocks.prisma.presenceGuest.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.$transaction.mockImplementation(async (operation: unknown) => {
      if (typeof operation === "function") {
        return operation(mocks.prisma);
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
    mocks.prisma.presenceDelivery.updateMany.mockResolvedValue({ count: 0 });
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
    expect(mocks.prisma.presenceDelivery.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [{ eventId: "event-1", guestId: "guest-1", idempotencyKey: "invite:request-1:guest-1" }],
      skipDuplicates: true,
    });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("mantém o envio confirmado quando somente a auditoria falha", async () => {
    mocks.prisma.presenceActivity.create.mockRejectedValueOnce(new Error("falha de auditoria"));
    const result = await deliverPresenceInvitations(sendRequest);
    expect(result).toMatchObject({ kind: "OK", results: [{ status: "SENT" }] });
    expect(mocks.prisma.presenceDelivery.updateMany.mock.calls.map(([update]) => update.data.status)).toEqual(["SENDING", "SENT"]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("reconcilia a confirmação pendente com a mesma chave e os mesmos dados", async () => {
    mocks.prisma.presenceDelivery.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("banco indisponível após o envio"));
    const result = await deliverPresenceInvitations(sendRequest);
    expect(result).toMatchObject({ kind: "OK", results: [{ status: "SENDING" }] });
    mocks.prisma.presenceDelivery.findMany.mockResolvedValue([{ id: "delivery-1" }]);
    const now = new Date("2026-12-02T20:00:00Z");
    expect(await retryDuePresenceDeliveries({ now, baseUrl: sendRequest.baseUrl })).toEqual({ processed: 1, sent: 1, failed: 0 });
    expect(mocks.prisma.presenceDelivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            { status: "SENDING", createdAt: { gte: new Date("2026-12-01T21:00:00Z") }, lastAttemptAt: { lte: new Date("2026-12-02T19:55:00Z") } },
          ]),
        }),
      }),
    );
    expect(mocks.send.mock.calls[1]).toEqual(mocks.send.mock.calls[0]);
    expect(mocks.prisma.presenceDelivery.updateMany.mock.calls.map(([update]) => update.data.status)).toEqual(["SENDING", "SENT", "SENDING", "SENT"]);
  });

  it("bloqueia o reenvio manual depois que a garantia de idempotência expira", async () => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({
      id: delivery.id,
      status: "FAILED",
      createdAt: new Date("2024-01-01T00:00:00Z"),
      event,
    });
    const { eventId, tenantId, actorUserId, baseUrl } = sendRequest;
    expect(await retryPresenceInvitation({ eventId, tenantId, actorUserId, baseUrl, deliveryId: delivery.id })).toEqual({ kind: "DELIVERY_UNCONFIRMED" });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.prisma.presenceDelivery.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    { status: "ARCHIVED", confirmationDeadline: event.confirmationDeadline },
    {
      status: "PUBLISHED",
      confirmationDeadline: new Date(0),
    },
  ])("does not reserve a manual retry when the event is closed: %j", async closed => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({
      id: delivery.id,
      status: "FAILED",
      createdAt: new Date(),
      event: closed,
    });
    const { eventId, tenantId, actorUserId, baseUrl } = sendRequest;
    await expect(retryPresenceInvitation({ eventId, tenantId, actorUserId, baseUrl, deliveryId: delivery.id })).resolves.toEqual({ kind: "EVENT_CLOSED" });
    expect(mocks.prisma.presenceDelivery.updateMany).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rechecks the event state and pending RSVP when reserving a retry", async () => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({
      id: delivery.id,
      status: "FAILED",
      createdAt: new Date(),
      event,
      providerMessageId: null,
    });
    mocks.prisma.presenceDelivery.updateMany.mockResolvedValueOnce({ count: 0 });
    const { eventId, tenantId, actorUserId, baseUrl } = sendRequest;
    await expect(retryPresenceInvitation({ eventId, tenantId, actorUserId, baseUrl, deliveryId: delivery.id })).resolves.toEqual({ kind: "DELIVERY_BUSY" });
    expect(mocks.prisma.presenceDelivery.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          event: { tenantId, status: "PUBLISHED", confirmationDeadline: { gt: expect.any(Date) } },
          AND: [{ OR: [{ kind: { not: "REMINDER" } }, { guest: { rsvpStatus: "PENDING" } }] }],
        }),
      }),
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("does not call the provider when the event closes after the link was prepared", async () => {
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValueOnce(delivery).mockResolvedValueOnce({ id: delivery.id }).mockResolvedValueOnce(null);
    const result = await deliverPresenceInvitations(sendRequest);
    expect(result).toMatchObject({ kind: "OK", results: [{ status: "FAILED" }] });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.prisma.presenceGuest.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tokenHash: delivery.guest.tokenHash, accessVersion: delivery.guest.accessVersion }),
      }),
    );
  });

  it("records a retryable failure without leaking the provider payload", async () => {
    mocks.send.mockRejectedValue(new Error("sensitive provider detail"));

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
          lastErrorCode: "DELIVERY_FAILED",
          nextAttemptAt: expect.any(Date),
        }),
      }),
    );
    expect(mocks.captureMessage).toHaveBeenCalledWith(
      "Presence email delivery failed",
      expect.objectContaining({
        tags: expect.objectContaining({ errorCode: "DELIVERY_FAILED" }),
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

  it("não reusa um envio cancelado por mudança de destinatário", async () => {
    mocks.prisma.presenceDelivery.findFirst.mockResolvedValue({
      id: delivery.id,
      status: "FAILED",
      createdAt: new Date(),
      lastErrorCode: "RECIPIENT_CHANGED",
      providerMessageId: null,
      event,
    });
    const { eventId, tenantId, actorUserId, baseUrl } = sendRequest;
    await expect(retryPresenceInvitation({ eventId, tenantId, actorUserId, baseUrl, deliveryId: delivery.id })).resolves.toEqual({
      kind: "DELIVERY_RECIPIENT_CHANGED",
    });
    expect(mocks.prisma.presenceDelivery.updateMany).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("não envia ao endereço antigo se a revisão da credencial mudar antes da preparação", async () => {
    mocks.prisma.presenceGuest.updateMany.mockResolvedValueOnce({ count: 0 });
    const result = await deliverPresenceInvitations(sendRequest);
    expect(result).toMatchObject({ kind: "OK", results: [{ status: "SKIPPED" }] });
    expect(mocks.prisma.presenceGuest.updateMany).toHaveBeenCalledWith({
      where: { id: delivery.guest.id, email: delivery.guest.email, accessVersion: delivery.guest.accessVersion },
      data: expect.objectContaining({ accessVersion: { increment: 1 } }),
    });
    expect(mocks.send).not.toHaveBeenCalled();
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

  it("retries the invitation and the reminder of one guest in turn, losing neither", async () => {
    let accessVersion = 4;
    mocks.prisma.presenceDelivery.findMany.mockResolvedValue([
      { id: "delivery-1", guestId: "guest-1" },
      { id: "delivery-2", guestId: "guest-1" },
    ]);
    mocks.prisma.presenceDelivery.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      ...delivery,
      id: where.id,
      guest: { ...delivery.guest, accessVersion },
    }));
    mocks.prisma.presenceGuest.updateMany.mockImplementation(async ({ where }: { where: { accessVersion: number } }) => {
      if (where.accessVersion !== accessVersion) return { count: 0 };
      accessVersion += 1;
      return { count: 1 };
    });

    const result = await retryDuePresenceDeliveries({ baseUrl: "https://perfect.example.test" });

    expect(result).toEqual({ processed: 2, sent: 2, failed: 0 });
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.prisma.presenceDelivery.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastErrorCode: "INVITATION_CHANGED" }),
      }),
    );
  });

  it("creates one idempotent reminder for each pending guest", async () => {
    const reminderAt = new Date("2026-08-13T11:00:00.000Z");
    mocks.prisma.presenceEvent.findMany.mockResolvedValue([{ id: "event-1", reminderAt }]);
    mocks.prisma.presenceGuest.findMany.mockResolvedValueOnce([{ id: "guest-1" }]).mockResolvedValueOnce([]);
    mocks.prisma.presenceDelivery.findUnique.mockResolvedValue({
      ...delivery,
      kind: "REMINDER",
    });

    const result = await processDuePresenceReminders({
      baseUrl: "https://perfect.example.test",
      now: new Date("2026-08-13T12:00:00.000Z"),
    });

    expect(result).toEqual({ events: 1, sent: 1, failed: 0 });
    expect(mocks.prisma.presenceDelivery.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [
        {
          eventId: "event-1",
          guestId: "guest-1",
          kind: "REMINDER",
          idempotencyKey: `reminder:${reminderAt.toISOString()}:guest-1`,
        },
      ],
      skipDuplicates: true,
    });
    expect(mocks.prisma.presenceEvent.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { reminderProcessedAt: expect.any(Date) } }));
  });

  it("paginates all pending guests before marking the reminder complete", async () => {
    const reminderAt = new Date("2026-08-13T11:00:00.000Z");
    mocks.prisma.presenceEvent.findMany.mockResolvedValue([{ id: "event-1", reminderAt }]);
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
    // One batched write per page, not one per guest.
    expect(mocks.prisma.presenceDelivery.createMany).toHaveBeenCalledTimes(2);
    expect(mocks.prisma.presenceDelivery.createMany.mock.calls.flatMap(([args]) => args.data)).toHaveLength(3);
    expect(mocks.prisma.presenceEvent.updateMany).toHaveBeenCalledTimes(1);
  });
});
