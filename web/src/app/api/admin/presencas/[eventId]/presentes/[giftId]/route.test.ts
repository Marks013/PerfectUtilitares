import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  auth: vi.fn(),
  owned: vi.fn(),
  lock: vi.fn(),
  current: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  reservation: vi.fn(),
  upsert: vi.fn(),
  clear: vi.fn(),
  activity: vi.fn(),
  event: vi.fn(),
  guest: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: db.auth }));
vi.mock("@/lib/api/security", async () => ({
  ...(await vi.importActual<typeof import("@/lib/api/security")>("@/lib/api/security")),
  enforcePersistentRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/prisma", () => {
  const tx = {
    $queryRaw: db.lock,
    presenceGift: { findFirst: db.current, update: db.update, delete: db.remove },
    presenceGiftReservation: { findUnique: db.reservation, upsert: db.upsert, deleteMany: db.clear },
    presenceActivity: { create: db.activity },
    presenceEvent: { update: db.event },
  };
  return {
    prisma: {
      presenceGift: { findFirst: db.owned },
      presenceGuest: { findFirst: db.guest },
      $transaction: (run: (client: typeof tx) => unknown) => run(tx),
    },
  };
});

import { DELETE, PATCH } from "./route";

const context = { params: Promise.resolve({ eventId: "event-1", giftId: "gift-1" }) };
const request = (method: string, body?: unknown) =>
  new Request("http://localhost/api/admin/presencas/event-1/presentes/gift-1", {
    method,
    headers: { origin: "http://localhost", "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const gift = (reservations: number, extra = {}) => ({
  id: "gift-1",
  quantity: 2,
  reservedManually: false,
  reservedByGuestId: null,
  _count: { reservations },
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  db.auth.mockResolvedValue({ user: { id: "admin-1", tenantId: "tenant-1", role: "ADMIN", status: "ACTIVE" }, expires: "2099-01-01T00:00:00.000Z" });
  db.owned.mockResolvedValue({ id: "gift-1" });
  db.lock.mockResolvedValue([{ id: "gift-1" }]);
  db.reservation.mockResolvedValue(null);
});

describe("admin presence gift route", () => {
  it("updates the gift from the count read under the lock", async () => {
    db.current.mockResolvedValue(gift(1));
    db.update.mockResolvedValue({ ...gift(1), quantity: 1, title: "Pratos" });
    const response = await PATCH(request("PATCH", { quantity: 1 }), context);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ title: "Pratos", reservedCount: 1, availableCount: 0 });
    expect(db.lock.mock.invocationCallOrder[0]).toBeLessThan(db.current.mock.invocationCallOrder[0]);
    expect(db.current).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "gift-1", eventId: "event-1", event: { tenantId: "tenant-1" } } }));
  });

  it("refuses a quantity below the choices already made", async () => {
    db.current.mockResolvedValue(gift(2));
    const response = await PATCH(request("PATCH", { quantity: 1 }), context);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "GIFT_CAPACITY_TOO_SMALL" } });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("deletes a free gift and keeps one chosen just before the deletion", async () => {
    db.current.mockResolvedValueOnce(gift(0));
    const deleted = await DELETE(request("DELETE"), context);
    expect(deleted.status).toBe(200);
    expect(db.remove).toHaveBeenCalledExactlyOnceWith({ where: { id: "gift-1" } });

    db.current.mockResolvedValueOnce(gift(1));
    const refused = await DELETE(request("DELETE"), context);
    expect(refused.status).toBe(409);
    expect(db.remove).toHaveBeenCalledOnce();
  });

  it("does not reach a gift of another company", async () => {
    db.owned.mockResolvedValue(null);
    expect((await PATCH(request("PATCH", { quantity: 1 }), context)).status).toBe(404);
    db.current.mockResolvedValue(null);
    expect((await DELETE(request("DELETE"), context)).status).toBe(404);
    expect(db.update).not.toHaveBeenCalled();
    expect(db.remove).not.toHaveBeenCalled();
  });
});
