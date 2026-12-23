import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupPresenceData } from "@/lib/presence/retention";
import { dbFake } from "@/test/db-fake";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const mocks = {
  deleteSessions: dbFake.models.PresenceGuestSession.deleteAndCount,
  deleteWebhooks: dbFake.models.PresenceWebhookEvent.deleteAndCount,
  deleteEvents: dbFake.models.PresenceEvent.deleteAndCount,
  deletePhotos: dbFake.models.PresenceCoverPhoto.deleteAndCount,
  transaction: dbFake.transaction,
};

describe("presence retention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    mocks.deleteSessions.mockResolvedValue(3);
    mocks.deleteWebhooks.mockResolvedValue(4);
    mocks.deleteEvents.mockResolvedValue(1);
    mocks.deletePhotos.mockResolvedValue(2);
  });

  it("deletes only expired sessions, old webhook events and archived events", async () => {
    const now = new Date("2026-08-13T12:00:00.000Z");
    await expect(cleanupPresenceData(now)).resolves.toEqual({
      sessions: 3,
      webhookEvents: 4,
      events: 1,
      photos: 2,
    });
    expect(mocks.deletePhotos).toHaveBeenCalledWith({
      where: {
        createdAt: { lt: new Date("2026-08-12T12:00:00.000Z") },
        events: { none: {} },
        templates: { none: {} },
      },
    });
    expect(mocks.deleteEvents).toHaveBeenCalledWith({
      where: { status: "ARCHIVED", retentionUntil: { lte: now } },
    });
    expect(mocks.deleteWebhooks).toHaveBeenCalledWith({
      where: {
        OR: [
          { createdAt: { lte: new Date(now.getTime() - 180 * 86_400_000) } },
          { deliveryId: null, createdAt: { lte: new Date(now.getTime() - 86_400_000) } },
        ],
      },
    });
    expect(mocks.deleteSessions).toHaveBeenCalledWith({
      where: { OR: [{ expiresAt: { lte: now } }, { revokedAt: { not: null, lte: new Date(now.getTime() - 7 * 86_400_000) } }] },
    });
    expect(mocks.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { timeout: 60_000 });
    expect(dbFake.calls.map(call => [call.model, call.inTransaction])).toEqual([
      ["PresenceGuestSession", true],
      ["PresenceWebhookEvent", true],
      ["PresenceEvent", true],
      ["PresenceCoverPhoto", true],
    ]);
  });
});
