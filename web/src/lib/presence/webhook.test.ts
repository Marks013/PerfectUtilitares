import { beforeEach, describe, expect, it, vi } from "vitest";
import { confirmPresenceProviderSend, recordPresenceResendEvent } from "@/lib/presence/webhook";
import { dbFake } from "@/test/db-fake";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const mocks = {
  findFirst: dbFake.models.PresenceDelivery.first,
  eventCreate: dbFake.models.PresenceWebhookEvent.createAndCount,
  pendingFind: dbFake.models.PresenceWebhookEvent.all,
  linkEvents: dbFake.models.PresenceWebhookEvent.updateAndCount,
  lock: dbFake.query,
  deliveryUpdateMany: dbFake.models.PresenceDelivery.updateAndCount,
};

describe("presence Resend webhook", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    mocks.findFirst.mockResolvedValue({ id: "delivery-1" });
    mocks.eventCreate.mockResolvedValue(1);
    mocks.pendingFind.mockResolvedValue([]);
    mocks.lock.mockResolvedValue([{ locked: "" }]);
    mocks.deliveryUpdateMany.mockResolvedValue(1);
  });

  it("records a delivered event without storing recipient payload", async () => {
    const result = await recordPresenceResendEvent({
      webhookId: "evt-webhook-1",
      event: {
        type: "email.delivered",
        created_at: "2026-08-13T12:00:00.000Z",
        data: { email_id: "provider-1" },
      },
    });

    expect(result).toEqual({ kind: "RECORDED" });
    expect(dbFake.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { isolationLevel: "ReadCommitted" });
    expect(mocks.eventCreate).toHaveBeenCalledWith({
      data: [
        {
          id: "evt-webhook-1",
          deliveryId: "delivery-1",
          providerMessageId: "provider-1",
          type: "email.delivered",
          occurredAt: new Date("2026-08-13T12:00:00.000Z"),
        },
      ],
      skipDuplicates: true,
    });
    expect(mocks.deliveryUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "DELIVERED",
          providerStatus: "delivered",
        }),
      }),
    );
  });

  it("queues metadata before confirmation and replays it on the same lock as confirmation", async () => {
    const occurredAt = new Date("2026-08-13T12:00:00Z");
    mocks.findFirst.mockResolvedValueOnce(null);
    const receipt = await recordPresenceResendEvent({
      webhookId: "early-1",
      event: { type: "email.delivered", created_at: occurredAt.toISOString(), data: { email_id: "provider-1" } },
    });
    expect(receipt).toEqual({ kind: "PENDING" });
    expect(mocks.eventCreate.mock.calls[0][0].data[0]).toMatchObject({ id: "early-1", deliveryId: null });
    expect(mocks.deliveryUpdateMany).not.toHaveBeenCalled();
    mocks.pendingFind.mockResolvedValueOnce([{ id: "early-1", occurredAt, type: "email.delivered" }]);
    await expect(
      confirmPresenceProviderSend({
        deliveryId: "delivery-1",
        providerMessageId: "provider-1",
        attemptCount: 1,
        sentAt: new Date("2026-08-13T12:00:01Z"),
      }),
    ).resolves.toBe(true);
    expect(mocks.lock.mock.calls[0]).toEqual(mocks.lock.mock.calls[1]);
    expect(mocks.lock.mock.calls[0]?.[0]).toEqual({ sql: expect.stringContaining("pg_advisory_xact_lock"), values: [1_379_930_436, "provider-1"] });
    expect(mocks.deliveryUpdateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({ status: "SENT", providerEventAt: null }),
      }),
    );
    expect(mocks.linkEvents).toHaveBeenCalledWith({
      where: { id: { in: ["early-1"] }, deliveryId: null },
      data: { deliveryId: "delivery-1" },
    });
    expect(mocks.deliveryUpdateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({ status: "DELIVERED", providerEventAt: occurredAt }),
      }),
    );
  });

  it("does not reapply duplicate events", async () => {
    mocks.eventCreate.mockResolvedValueOnce(0);
    await expect(
      recordPresenceResendEvent({
        webhookId: "duplicate",
        event: { type: "email.delivered", created_at: "2026-08-13T12:00:00Z", data: { email_id: "provider-1" } },
      }),
    ).resolves.toEqual({ kind: "DUPLICATE" });
    expect(mocks.deliveryUpdateMany).not.toHaveBeenCalled();
  });

  it("records clicks and late arrival of older delivery notices without allowing status regression", async () => {
    const earlier = "2026-08-13T11:00:00Z";
    const later = "2026-08-13T12:00:00Z";
    for (const [type, created_at] of [
      ["email.delivered", later],
      ["email.sent", earlier],
      ["email.clicked", later],
    ]) {
      await recordPresenceResendEvent({
        webhookId: type,
        event: { type, created_at, data: { email_id: "provider-1" } },
      });
    }
    expect(mocks.deliveryUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { id: "delivery-1", OR: [{ providerEventAt: null }, { providerEventAt: { lt: new Date(earlier) } }] },
      data: expect.objectContaining({ status: "SENT" }),
    });
    expect(mocks.deliveryUpdateMany).toHaveBeenNthCalledWith(3, {
      where: { id: "delivery-1", OR: [{ clickedAt: null }, { clickedAt: { lt: new Date(later) } }] },
      data: { clickedAt: new Date(later) },
    });
  });

  it("ignores events unrelated to email delivery", async () => {
    await expect(
      recordPresenceResendEvent({
        webhookId: "evt-webhook-2",
        event: {
          type: "contact.created",
          created_at: "2026-08-13T12:00:00.000Z",
          data: {},
        },
      }),
    ).resolves.toEqual({ kind: "IGNORED" });
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });
});
