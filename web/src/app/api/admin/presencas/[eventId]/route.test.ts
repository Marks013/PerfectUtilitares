import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";

const session = vi.hoisted(() => ({ auth: vi.fn() }));

vi.mock("@/auth", () => ({ auth: session.auth }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

vi.mock("@/lib/api/security", async () => ({
  ...(await vi.importActual<typeof import("@/lib/api/security")>("@/lib/api/security")),
  enforcePersistentRateLimit: vi.fn().mockResolvedValue(null),
}));

import { GET, PATCH } from "./route";

const mocks = {
  auth: session.auth,
  findFirst: dbFake.models.PresenceEvent.first,
  groupBy: dbFake.models.PresenceDelivery.aggregate,
  guestGroupBy: dbFake.models.PresenceGuest.aggregate,
  update: dbFake.models.PresenceEvent.updateAll,
  updateGuests: dbFake.models.PresenceGuest.updateAndCount,
};
const context = { params: Promise.resolve({ eventId: "event-1" }) };

describe("/api/admin/presencas/[eventId] route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    mocks.auth.mockResolvedValue({
      user: {
        id: "admin-1",
        tenantId: "tenant-1",
        role: "ADMIN",
        status: "ACTIVE",
      },
      expires: "2026-09-01T00:00:00.000Z",
    });
    mocks.findFirst.mockResolvedValue({
      id: "event-1",
      eventSlug: "formatura",
      title: "Formatura",
      description: null,
      startsAt: new Date("2026-12-20T22:00:00.000Z"),
      confirmationDeadline: new Date("2026-12-01T02:59:59.000Z"),
      venueName: null,
      venueAddress: null,
      timeZone: "America/Sao_Paulo",
      status: "PUBLISHED",
      theme: null,
      publicRevision: 1,
      reminderAt: null,
      reminderProcessedAt: null,
      retentionUntil: null,
      createdAt: new Date("2026-08-01T00:00:00.000Z"),
      updatedAt: new Date("2026-08-01T00:00:00.000Z"),
      guests: [
        {
          id: "guest-1",
          name: "Ana",
          email: null,
          guestSlug: "ana",
          rsvpStatus: "CONFIRMED",
          adultCount: 2,
          childCount: 1,
          accessExpiresAt: null,
          tokenRevokedAt: null,
          respondedAt: new Date("2026-08-10T00:00:00.000Z"),
          createdAt: new Date("2026-08-01T00:00:00.000Z"),
          deliveries: [],
          reservedGifts: 1,
        },
      ],
      giftCategories: [{ id: "category-1", name: "Cozinha", emoji: "🏠", position: 0, gifts: 1 }],
      deliveries: 1,
      gifts: {
        total: 1,
        rows: [
          {
            id: "gift-1",
            title: "Pratos",
            description: null,
            externalUrl: null,
            position: 0,
            active: true,
            quantity: 1,
            reservedManually: false,
            reservedAt: new Date("2026-08-10T00:00:00.000Z"),
            reservedByGuest: { id: "guest-1", name: "Ana" },
            reservations: 1,
          },
        ],
      },
    });
    mocks.groupBy.mockResolvedValue([{ status: "DELIVERED", total: 1 }]);
    mocks.guestGroupBy.mockResolvedValue([{ rsvpStatus: "CONFIRMED", total: 1, adultCount: 2, childCount: 1 }]);
  });

  it("returns tenant-scoped event analytics and a safe legacy theme", async () => {
    const response = await GET(new Request("http://localhost/api/admin/presencas/event-1"), context);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.analytics).toEqual(
      expect.objectContaining({
        responseRate: 100,
        rsvp: expect.objectContaining({
          expectedAttendance: 3,
          adultsExpected: 2,
          childrenExpected: 1,
        }),
        gifts: { active: 1, reserved: 1 },
        deliveries: { DELIVERED: 1 },
      }),
    );
    expect(body.theme).toEqual(expect.objectContaining({ preset: "CELEBRATION", accent: "CORAL" }));
    expect(body._count).toEqual({ guests: 1, gifts: 1, deliveries: 1 });
    expect(body.guests[0]._count).toEqual({ reservedGifts: 1 });
    expect(body.giftCategories[0]._count).toEqual({ gifts: 1 });
    expect(body.gifts[0]).toMatchObject({ reservedCount: 1, availableCount: 0 });
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "event-1", tenantId: "tenant-1" } }));
  });

  it("totals every guest in the database and returns the whole list for editing", async () => {
    mocks.guestGroupBy.mockResolvedValue([
      { rsvpStatus: "CONFIRMED", total: 800, adultCount: 1_100, childCount: 250 },
      { rsvpStatus: "DECLINED", total: 100, adultCount: 0, childCount: 0 },
      { rsvpStatus: "PENDING", total: 300, adultCount: 0, childCount: 0 },
    ]);

    const response = await GET(new Request("http://localhost/api/admin/presencas/event-1"), context);
    const body = await response.json();

    expect(body.analytics.rsvp).toEqual({
      CONFIRMED: 800,
      DECLINED: 100,
      PENDING: 300,
      adultsExpected: 1_100,
      childrenExpected: 250,
      expectedAttendance: 1_350,
    });
    expect(body.analytics.responseRate).toBe(75);
    expect(mocks.guestGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["rsvpStatus"],
        where: { eventId: "event-1" },
      }),
    );
    expect(mocks.findFirst.mock.calls.at(-1)?.[0].select.guests).not.toHaveProperty("take");
  });

  it("moves the guest links with the event date and leaves them alone otherwise", async () => {
    mocks.update.mockResolvedValue([{ id: "event-1", title: "Formatura" }]);
    const patch = (body: unknown) =>
      PATCH(
        new Request("http://localhost/api/admin/presencas/event-1", {
          method: "PATCH",
          headers: { origin: "http://localhost", "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        context,
      );
    const moved = await patch({ startsAt: "2027-01-20T22:00:00.000Z" });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await moved.json()).toMatchObject({ id: "event-1" });
    expect(mocks.updateGuests).toHaveBeenCalledExactlyOnceWith({
      where: { eventId: "event-1", accessExpiresAt: new Date("2026-12-21T22:00:00.000Z") },
      data: { accessExpiresAt: new Date("2027-01-21T22:00:00.000Z") },
    });
    expect((await patch({ title: "Formatura 2026" })).status).toBe(200);
    expect(mocks.updateGuests).toHaveBeenCalledOnce();
  });
});
