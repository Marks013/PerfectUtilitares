import { describe, expect, it } from "vitest";
import { presenceEventAnalytics, withGiftAvailability } from "./event-analytics";

const gift = (patch: Partial<Parameters<typeof withGiftAvailability>[0][number]>) => ({
  active: true,
  quantity: 3 as number | null,
  reservedManually: false,
  _count: { reservations: 0 },
  ...patch,
});

describe("presence event totals", () => {
  it("counts manual and guest reservations and never reports negative stock", () => {
    const rows = withGiftAvailability([
      gift({ reservedManually: true, _count: { reservations: 1 } }),
      gift({ quantity: 1, _count: { reservations: 4 } }),
      gift({ quantity: null }),
    ]);

    expect(rows.map(row => [row.reservedCount, row.availableCount])).toEqual([
      [2, 1],
      [4, 0],
      [0, null],
    ]);
    expect(rows[0]).not.toHaveProperty("_count");
  });

  it("adds up answers, expected people and active gifts", () => {
    const analytics = presenceEventAnalytics(
      [
        { rsvpStatus: "PENDING", _count: { _all: 1 }, _sum: { adultCount: 9, childCount: 9 } },
        { rsvpStatus: "CONFIRMED", _count: { _all: 2 }, _sum: { adultCount: 3, childCount: 1 } },
        { rsvpStatus: "DECLINED", _count: { _all: 1 }, _sum: { adultCount: null, childCount: null } },
      ],
      [{ status: "SENT", _count: { _all: 3 } }],
      [
        { active: true, reservedCount: 2 },
        { active: true, reservedCount: 0 },
        { active: false, reservedCount: 1 },
      ],
    );

    expect(analytics).toEqual({
      rsvp: { PENDING: 1, CONFIRMED: 2, DECLINED: 1, expectedAttendance: 4, adultsExpected: 3, childrenExpected: 1 },
      responseRate: 75,
      gifts: { active: 2, reserved: 1 },
      deliveries: { SENT: 3 },
    });
  });

  it("reports a zero response rate for an event without guests", () => {
    expect(presenceEventAnalytics([], [], []).responseRate).toBe(0);
  });
});
