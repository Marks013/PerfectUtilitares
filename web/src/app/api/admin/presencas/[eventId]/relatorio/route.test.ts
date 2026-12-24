import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import { expectMethodNotAllowed, expectUnauthenticated, type TestRouteHandler } from "@/test/api-route-contract";

const session = vi.hoisted(() => ({ auth: vi.fn() }));

vi.mock("@/auth", () => ({ auth: session.auth }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { DELETE, GET, PATCH, POST } from "./route";

const mocks = { auth: session.auth, findFirst: dbFake.models.PresenceEvent.first };
const routePath = "/api/admin/presencas/event-1/relatorio";
const context = { params: Promise.resolve({ eventId: "event-1" }) };
const adminSession = {
  user: {
    id: "admin-1",
    tenantId: "tenant-1",
    role: "ADMIN",
    status: "ACTIVE",
  },
  expires: "2026-09-01T00:00:00.000Z",
};

describe(routePath, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    mocks.auth.mockResolvedValue(adminSession);
    mocks.findFirst.mockResolvedValue({
      eventSlug: "formatura-2026",
      guests: [
        {
          name: "=Ana",
          email: "ana@example.test",
          rsvpStatus: "CONFIRMED",
          adultCount: 2,
          childCount: 1,
          respondedAt: new Date("2026-08-13T12:00:00.000Z"),
          giftReservations: [{ gift: { title: "Jogo de pratos" } }, { gift: { title: "Copos" } }],
          deliveries: [],
        },
      ],
    });
  });

  it("does not return a silently truncated report beyond the supported limit", async () => {
    mocks.findFirst.mockResolvedValue({
      eventSlug: "large-event",
      guests: Array.from({ length: 10_001 }, () => ({
        name: "Guest",
        email: "guest@example.test",
        rsvpStatus: "PENDING",
        adultCount: 1,
        childCount: 0,
        respondedAt: null,
        giftReservations: [],
        deliveries: [],
      })),
    });
    const response = await GET(new Request(`http://localhost${routePath}`), context);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "EXPORT_LIMIT_EXCEEDED" } });
    expect(mocks.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ guests: expect.objectContaining({ take: 10_001 }) }) }),
    );
  });

  it("neutralizes spreadsheet formulas hidden behind whitespace", async () => {
    mocks.findFirst.mockResolvedValue({
      eventSlug: "event",
      guests: [
        {
          name: "\t=1+1",
          email: "guest@example.test",
          rsvpStatus: "CONFIRMED",
          adultCount: 1,
          childCount: 0,
          respondedAt: null,
          giftReservations: [],
          deliveries: [],
        },
      ],
    });
    const response = await GET(new Request(`http://localhost${routePath}`), context);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"\'\t=1+1"');
  });

  it("exports tenant-scoped guests as injection-safe CSV", async () => {
    const response = await GET(new Request(`http://localhost${routePath}?status=CONFIRMED`), context);
    const csv = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/csv");
    expect(response.headers.get("content-disposition")).toContain("presencas-formatura-2026.csv");
    expect(csv).toContain('"\'=Ana"');
    expect(csv).toContain('"Jogo de pratos | Copos"');
    expect(mocks.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "event-1", tenantId: "tenant-1" },
      }),
    );
  });

  it("reports engagement without replacing the recorded delivery status", async () => {
    mocks.findFirst.mockResolvedValue({
      eventSlug: "event",
      guests: [
        {
          name: "Ana",
          email: "guest@example.test",
          rsvpStatus: "CONFIRMED",
          adultCount: 1,
          childCount: 0,
          respondedAt: null,
          giftReservations: [],
          deliveries: [
            {
              kind: "INVITATION",
              status: "DELIVERED",
              providerStatus: "delivered",
              providerEventAt: new Date("2026-12-12T12:00:00Z"),
              clickedAt: new Date("2026-12-12T12:00:01Z"),
            },
          ],
        },
      ],
    });
    const response = await GET(new Request(`http://localhost${routePath}`), context);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"Entregue";"Link acessado"');
  });

  it("rejects unauthenticated exports", async () => {
    mocks.auth.mockResolvedValue(null);
    await expectUnauthenticated(((request: Request) => GET(request, context)) as TestRouteHandler, "GET", routePath);
  });

  it.each([
    { method: "POST", handler: POST },
    { method: "PATCH", handler: PATCH },
    { method: "DELETE", handler: DELETE },
  ])("returns 405 for unsupported $method", async ({ method, handler }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, "GET");
  });
});
