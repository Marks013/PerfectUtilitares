import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";

const session = vi.hoisted(() => ({ auth: vi.fn() }));

vi.mock("@/auth", () => ({ auth: session.auth }));
vi.mock("@/lib/api/security", async () => ({
  ...(await vi.importActual<typeof import("@/lib/api/security")>("@/lib/api/security")),
  enforcePersistentRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { DELETE, PATCH } from "./route";

// A conferência de posse e a leitura sob bloqueio usam o mesmo `first`: só a segunda traz as escolhas.
const owned = vi.fn();
const current = vi.fn();
const db = {
  auth: session.auth,
  owned,
  current,
  lock: dbFake.query,
  update: dbFake.models.PresenceGift.updateFirst,
  remove: dbFake.models.PresenceGift.deleteFirst,
};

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
  reservations,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  owned.mockReset();
  current.mockReset();
  dbFake.models.PresenceGift.first.mockImplementation(async args => (args.select.reservations ? current(args) : owned(args)));
  dbFake.models.PresenceEvent.updateAll.mockResolvedValue([{ publicRevision: 2 }]);
  db.remove.mockResolvedValue({ id: "gift-1" });
  db.auth.mockResolvedValue({ user: { id: "admin-1", tenantId: "tenant-1", role: "ADMIN", status: "ACTIVE" }, expires: "2099-01-01T00:00:00.000Z" });
  db.owned.mockResolvedValue({ id: "gift-1" });
  db.lock.mockResolvedValue([{ id: "gift-1" }]);
});

describe("admin presence gift route", () => {
  it("updates the gift from the count read under the lock", async () => {
    db.current.mockResolvedValue(gift(1));
    db.update.mockResolvedValue({ ...gift(1), quantity: 1, title: "Pratos" });
    const response = await PATCH(request("PATCH", { quantity: 1 }), context);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ title: "Pratos", reservedCount: 1, availableCount: 0 });
    expect(db.lock.mock.invocationCallOrder[0]).toBeLessThan(db.current.mock.invocationCallOrder[0]);
    expect(db.current).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "gift-1", eventId: "event-1", event: { some: { tenantId: "tenant-1" } } } }),
    );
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
    expect(db.remove).toHaveBeenCalledExactlyOnceWith({ where: { id: "gift-1" }, select: { id: true } });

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
