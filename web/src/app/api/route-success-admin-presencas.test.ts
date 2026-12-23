import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  photo: vi.fn(),
  eventFindFirst: vi.fn(),
  eventUpdate: vi.fn(),
  eventDelete: vi.fn(),
  guestFindFirst: vi.fn(),
  guestUpdate: vi.fn(),
  guestDelete: vi.fn(),
  sessionUpdateMany: vi.fn(),
  giftAggregate: vi.fn(),
  giftCreate: vi.fn(),
  giftCount: vi.fn(),
  giftUpdate: vi.fn(),
  giftFindFirst: vi.fn(),
  giftDelete: vi.fn(),
  activityCreate: vi.fn(),
  transaction: vi.fn(),
  deliveryGroupBy: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/api/security", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    presenceCoverPhoto: { findFirst: mocks.photo },
    presenceEvent: { findFirst: mocks.eventFindFirst, update: mocks.eventUpdate, delete: mocks.eventDelete },
    presenceGuest: { findFirst: mocks.guestFindFirst, update: mocks.guestUpdate, delete: mocks.guestDelete },
    presenceGuestSession: { updateMany: mocks.sessionUpdateMany },
    presenceGift: {
      aggregate: mocks.giftAggregate,
      create: mocks.giftCreate,
      count: mocks.giftCount,
      update: mocks.giftUpdate,
      findFirst: mocks.giftFindFirst,
      delete: mocks.giftDelete,
    },
    presenceActivity: { create: mocks.activityCreate },
    presenceDelivery: { groupBy: mocks.deliveryGroupBy },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/presence/tokens", () => ({
  generatePresenceInvitationToken: () => `c_${"a".repeat(43)}`,
  generatePresenceShortCode: () => `p_${"b".repeat(16)}`,
  hashPresenceSecret: () => "token-hash",
}));

import * as eventRoute from "./admin/presencas/[eventId]/route";
import * as guestRoute from "./admin/presencas/[eventId]/convidados/[guestId]/route";
import * as linkRoute from "./admin/presencas/[eventId]/convidados/[guestId]/renovar-link/route";
import * as giftsRoute from "./admin/presencas/[eventId]/presentes/route";
import * as giftRoute from "./admin/presencas/[eventId]/presentes/[giftId]/route";

const session = { user: { id: "admin-1", tenantId: "tenant-1", role: "ADMIN", status: "ACTIVE", email: "admin@example.com", name: "Admin" } };
const context = { params: Promise.resolve({ eventId: "event-1", guestId: "guest-1", giftId: "gift-1" }) };

describe("route-success: admin presencas fase 2", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue(session);
    mocks.transaction.mockImplementation(async (operations: Promise<unknown>[] | ((transaction: unknown) => Promise<unknown>)) => {
      if (typeof operations === "function") {
        return operations({
          $queryRaw: vi.fn(async () => []),
          presenceGift: {
            aggregate: mocks.giftAggregate,
            create: mocks.giftCreate,
            findFirst: mocks.giftFindFirst,
            update: mocks.giftUpdate,
          },
          presenceActivity: { create: mocks.activityCreate },
          presenceEvent: { update: mocks.eventUpdate },
        });
      }
      return Promise.all(operations);
    });
    mocks.activityCreate.mockResolvedValue({ id: "activity-1" });
    mocks.deliveryGroupBy.mockResolvedValue([]);
  });

  const routeCases = [
    { route: "src/app/api/admin/presencas/[eventId]/route.ts", expectedStatus: 200 },
    { route: "src/app/api/admin/presencas/[eventId]/convidados/[guestId]/route.ts", expectedStatus: 200 },
    { route: "src/app/api/admin/presencas/[eventId]/convidados/[guestId]/renovar-link/route.ts", expectedStatus: 200 },
    { route: "src/app/api/admin/presencas/[eventId]/presentes/route.ts", expectedStatus: 201 },
    { route: "src/app/api/admin/presencas/[eventId]/presentes/[giftId]/route.ts", expectedStatus: 200 },
  ] as const;

  it.each(routeCases)("returns 2xx for $route", async routeCase => {
    let response: Response;
    if (routeCase.route.endsWith("presencas/[eventId]/route.ts")) {
      mocks.eventFindFirst.mockResolvedValue({
        id: "event-1",
        eventSlug: "evento",
        title: "Evento",
        description: null,
        startsAt: new Date(),
        confirmationDeadline: new Date(),
        venueName: null,
        venueAddress: null,
        timeZone: "America/Sao_Paulo",
        status: "DRAFT",
        publicRevision: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        guests: [],
        gifts: [],
        _count: { guests: 0, gifts: 0, deliveries: 0 },
      });
      response = await eventRoute.GET(new Request("http://localhost/api/admin/presencas/event-1"), context);
    } else if (routeCase.route.includes("renovar-link")) {
      mocks.guestFindFirst.mockResolvedValue({ id: "guest-1", guestSlug: "ana", event: { eventSlug: "evento" } });
      mocks.guestUpdate.mockResolvedValue({});
      mocks.sessionUpdateMany.mockResolvedValue({ count: 1 });
      response = await linkRoute.POST(
        new Request("http://localhost/api/admin/presencas/event-1/convidados/guest-1/renovar-link", {
          method: "POST",
          headers: { origin: "http://localhost" },
        }),
        context,
      );
    } else if (routeCase.route.includes("convidados/[guestId]")) {
      mocks.guestFindFirst.mockResolvedValue({ id: "guest-1", eventId: "event-1", adultCount: 0, childCount: 0, rsvpStatus: "PENDING" });
      mocks.guestUpdate.mockResolvedValue({
        id: "guest-1",
        name: "Ana",
        email: null,
        guestSlug: "ana",
        rsvpStatus: "PENDING",
        adultCount: 0,
        childCount: 0,
        accessExpiresAt: null,
        tokenRevokedAt: null,
        respondedAt: new Date(),
      });
      response = await guestRoute.PATCH(
        new Request("http://localhost/api/admin/presencas/event-1/convidados/guest-1", {
          method: "PATCH",
          headers: { origin: "http://localhost", "content-type": "application/json" },
          body: JSON.stringify({ rsvpStatus: "PENDING" }),
        }),
        context,
      );
    } else if (routeCase.route.endsWith("presentes/route.ts")) {
      mocks.eventFindFirst.mockResolvedValue({ id: "event-1" });
      mocks.giftAggregate.mockResolvedValue({ _max: { position: 1 } });
      mocks.giftCreate.mockResolvedValue({ id: "gift-1", title: "Presente", description: null, externalUrl: null, position: 2, active: true });
      response = await giftsRoute.POST(
        new Request("http://localhost/api/admin/presencas/event-1/presentes", {
          method: "POST",
          headers: { origin: "http://localhost", "content-type": "application/json" },
          body: JSON.stringify({ title: "Presente", active: true }),
        }),
        context,
      );
    } else {
      mocks.giftFindFirst.mockResolvedValue({
        id: "gift-1",
        quantity: 1,
        reservedManually: false,
        reservedByGuestId: null,
        _count: { reservations: 0 },
      });
      mocks.giftUpdate.mockResolvedValue({
        id: "gift-1",
        categoryId: null,
        emoji: null,
        title: "Presente",
        description: null,
        externalUrl: null,
        position: 0,
        active: false,
        quantity: 1,
        reservedManually: false,
        reservedAt: null,
        reservedByGuest: null,
        _count: { reservations: 0 },
      });
      response = await giftRoute.PATCH(
        new Request("http://localhost/api/admin/presencas/event-1/presentes/gift-1", {
          method: "PATCH",
          headers: { origin: "http://localhost", "content-type": "application/json" },
          body: JSON.stringify({ active: false }),
        }),
        context,
      );
    }
    expect(response.status).toBe(routeCase.expectedStatus);
  });

  it("scopes event details to the administrator tenant", async () => {
    mocks.eventFindFirst.mockResolvedValue(null);
    const response = await eventRoute.GET(new Request("http://localhost/api/admin/presencas/event-other"), context);

    expect(response.status).toBe(404);
    expect(mocks.eventFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "event-1", tenantId: "tenant-1" },
      }),
    );
  });

  it("saves a custom invitation without rescheduling an existing reminder", async () => {
    const photoId = "ckv1234567891234567891234";
    mocks.photo.mockResolvedValue({ id: photoId });
    const theme = {
      coverPhotoId: photoId,
      focusX: 34,
      focusY: 52,
      zoom: 130,
      showMap: true,
      whatsappPhone: "5511999990000",
      preset: "NIGHT",
      cover: "BIRTHDAY",
      accent: "PLUM",
      welcomeTitle: "Vamos celebrar",
      layout: "POSTCARD",
      typography: "ITALIC",
      alignment: "CENTER",
      signature: "Com carinho",
      dressCode: "Esporte fino",
      directions: "Entrada lateral",
    };
    mocks.eventFindFirst.mockResolvedValue({
      id: "event-1",
      status: "PUBLISHED",
      startsAt: new Date("2027-02-15T21:00:00Z"),
      confirmationDeadline: new Date("2027-02-01T21:00:00Z"),
      reminderAt: new Date("2027-01-20T21:00:00Z"),
    });
    mocks.eventUpdate.mockResolvedValue({ id: "event-1", publicRevision: 5 });
    const response = await eventRoute.PATCH(
      new Request("http://localhost/api/admin/presencas/event-1", {
        method: "PATCH",
        headers: { origin: "http://localhost", "content-type": "application/json" },
        body: JSON.stringify({ theme }),
      }),
      context,
    );
    expect(response.status).toBe(200);
    expect(mocks.eventFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "event-1", tenantId: "tenant-1" },
      }),
    );
    expect(mocks.eventUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          theme,
          coverPhotoId: photoId,
          publicRevision: { increment: 1 },
          reminderAt: undefined,
          reminderProcessedAt: undefined,
        }),
      }),
    );
    expect(mocks.photo).toHaveBeenCalledWith({ where: { id: photoId, tenantId: "tenant-1" }, select: { id: true } });
  });

  it("rejects an unsafe archived-to-published transition", async () => {
    mocks.eventFindFirst.mockResolvedValue({
      id: "event-1",
      startsAt: new Date("2026-12-20T18:00:00-03:00"),
      confirmationDeadline: new Date("2026-12-10T18:00:00-03:00"),
      status: "ARCHIVED",
    });
    const response = await eventRoute.PATCH(
      new Request("http://localhost/api/admin/presencas/event-1", {
        method: "PATCH",
        headers: { origin: "http://localhost", "content-type": "application/json" },
        body: JSON.stringify({ status: "PUBLISHED" }),
      }),
      context,
    );

    expect(response.status).toBe(409);
    expect(mocks.eventUpdate).not.toHaveBeenCalled();
  });

  it("returns method contracts for unsupported operations", async () => {
    const responses = [
      eventRoute.POST(),
      guestRoute.GET(),
      guestRoute.POST(),
      linkRoute.GET(),
      linkRoute.PATCH(),
      linkRoute.DELETE(),
      giftsRoute.GET(),
      giftsRoute.DELETE(),
      giftRoute.GET(),
      giftRoute.POST(),
    ];

    for (const response of responses) expect(response.status).toBe(405);
  });
});
