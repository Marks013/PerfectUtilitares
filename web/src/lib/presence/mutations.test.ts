import { beforeEach, describe, expect, it, vi } from "vitest";
import { releasePresenceGift, reservePresenceGift, updatePresenceConfirmation } from "@/lib/presence/mutations";
import { dbFake } from "@/test/db-fake";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const { PresenceEvent, PresenceGuest, PresenceGift, PresenceGiftReservation, PresenceActivity } = dbFake.models;

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  dbFake.query.mockResolvedValue([]);
  PresenceGuest.updateFirst.mockResolvedValue({ id: "guest-1" });
  PresenceGiftReservation.aggregate.mockResolvedValue({ reservationCount: 0 });
  PresenceGift.updateAll.mockResolvedValue([{ id: "gift-1" }]);
});

const context = { eventId: "event-1", guestId: "guest-1" };

describe("presence confirmation mutations", () => {
  it("accepts the attendance quantity supplied by the guest without a host limit", async () => {
    PresenceGuest.first.mockResolvedValue({
      event: {
        status: "PUBLISHED",
        confirmationDeadline: new Date("2026-09-01T00:00:00Z"),
      },
    });
    PresenceEvent.updateAll.mockResolvedValue([{ publicRevision: 3 }]);

    await expect(updatePresenceConfirmation(context, { status: "CONFIRMED", adultCount: 6, childCount: 4 }, new Date("2026-08-20T00:00:00Z"))).resolves.toEqual(
      {
        ok: true,
        value: {
          revision: 3,
          rsvpStatus: "CONFIRMED",
          adultCount: 6,
          childCount: 4,
        },
      },
    );

    expect(PresenceGuest.updateFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          adultCount: 6,
          childCount: 4,
          companionCount: 9,
          companionLimit: 9,
        }),
      }),
    );
  });

  it("updates confirmation, revision and audit atomically", async () => {
    PresenceGuest.first.mockResolvedValue({
      event: {
        status: "PUBLISHED",
        confirmationDeadline: new Date("2026-09-01T00:00:00Z"),
      },
    });
    PresenceEvent.updateAll.mockResolvedValue([{ publicRevision: 4 }]);

    await expect(updatePresenceConfirmation(context, { status: "CONFIRMED", adultCount: 2, childCount: 1 }, new Date("2026-08-20T00:00:00Z"))).resolves.toEqual(
      {
        ok: true,
        value: {
          revision: 4,
          rsvpStatus: "CONFIRMED",
          adultCount: 2,
          childCount: 1,
        },
      },
    );
    expect(PresenceGuest.updateFirst).toHaveBeenCalledOnce();
    expect(dbFake.calls.every(call => call.inTransaction)).toBe(true);
    expect(PresenceActivity.create).toHaveBeenCalledOnce();
  });
});

describe("presence gift mutations", () => {
  it("claims capacity on an active gift from the same event", async () => {
    PresenceEvent.first.mockResolvedValue({ status: "PUBLISHED" });
    PresenceGift.first.mockResolvedValue({
      id: "gift-1",
      quantity: 1,
      reservedManually: false,
      reservedByGuestId: null,
    });
    PresenceEvent.updateAll.mockResolvedValue([{ publicRevision: 5 }]);

    await expect(reservePresenceGift(context, "gift-1")).resolves.toEqual({ ok: true, value: { revision: 5 } });

    expect(dbFake.query).toHaveBeenCalledOnce();
    expect(PresenceGiftReservation.create).toHaveBeenCalledWith({
      data: {
        giftId: "gift-1",
        guestId: "guest-1",
        reservedAt: expect.any(Date),
      },
    });
    expect(PresenceGift.updateAll).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "gift-1" },
        data: expect.objectContaining({
          reservedByGuestId: "guest-1",
          version: expect.objectContaining({ RAW: "? + 1", values: [{ column: "version" }] }),
        }),
      }),
    );
    expect(dbFake.query.mock.calls[0]?.[0]).toEqual({ sql: expect.stringContaining("FOR UPDATE"), values: ["gift-1", "event-1"] });
  });

  it("returns conflict when the locked gift has no remaining capacity", async () => {
    PresenceEvent.first.mockResolvedValue({ status: "PUBLISHED" });
    PresenceGift.first.mockResolvedValue({
      id: "gift-1",
      quantity: 1,
      reservedManually: false,
      reservedByGuestId: "guest-2",
    });
    PresenceGiftReservation.aggregate.mockResolvedValue({ reservationCount: 1 });

    await expect(reservePresenceGift(context, "gift-1")).resolves.toEqual({ ok: false, code: "CONFLICT" });

    expect(dbFake.query).toHaveBeenCalledOnce();
    expect(PresenceGiftReservation.create).not.toHaveBeenCalled();
    expect(PresenceEvent.updateAll).not.toHaveBeenCalled();
  });

  it("treats releasing a gift not reserved by this guest as an idempotent no-op", async () => {
    PresenceEvent.first.mockResolvedValue({ status: "PUBLISHED" });
    PresenceGift.first.mockResolvedValue({
      id: "gift-1",
      reservedManually: false,
      reservedByGuestId: "guest-2",
      reservedAt: new Date("2026-08-10T00:00:00Z"),
    });
    PresenceGiftReservation.first.mockResolvedValue(null);
    PresenceEvent.firstOrThrow.mockResolvedValue({
      publicRevision: 7,
    });

    await expect(releasePresenceGift(context, "gift-1")).resolves.toEqual({ ok: true, value: { revision: 7 } });

    expect(dbFake.query).toHaveBeenCalledOnce();
    expect(PresenceGiftReservation.deleteFirst).not.toHaveBeenCalled();
    expect(PresenceGift.updateAll).not.toHaveBeenCalled();
    expect(PresenceEvent.updateAll).not.toHaveBeenCalled();
  });
});
