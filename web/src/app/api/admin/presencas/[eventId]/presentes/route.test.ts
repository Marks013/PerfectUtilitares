import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";

const mocks = vi.hoisted(() => ({ auth: vi.fn() }));

vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/api/security", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));

import { PATCH, POST } from "./route";

const { PresenceEvent, PresenceGift, PresenceActivity } = dbFake.models;
const context = { params: Promise.resolve({ eventId: "cm00000000000000000000001" }) };
const request = (method: "POST" | "PATCH", body: unknown) =>
  new Request("http://localhost/api/admin/presencas/event/presentes", {
    method,
    headers: { "Content-Type": "application/json", Origin: "http://localhost" },
    body: JSON.stringify(body),
  });

describe("admin presence gifts route", () => {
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
    PresenceEvent.first.mockResolvedValue({ id: "cm00000000000000000000001" });
    PresenceEvent.updateAll.mockResolvedValue([{ publicRevision: 1 }]);
    PresenceGift.aggregate.mockResolvedValue({ position: 4, total: 0 });
    PresenceGift.updateFirst.mockResolvedValue({ id: "cm00000000000000000000002" });
    PresenceGift.create.mockResolvedValue({
      id: "cm00000000000000000000002",
      categoryId: null,
      emoji: "🎁",
      title: "Jogo de taças",
      description: null,
      externalUrl: null,
      position: 5,
      active: true,
      reservedManually: false,
      reservedAt: null,
    });
  });

  it("creates the gift, activity and revision in one transaction", async () => {
    const response = await POST(request("POST", { emoji: "🍷", title: "Jogo de taças", active: true }), context);

    expect(response.status).toBe(201);
    expect(dbFake.transaction).toHaveBeenCalledTimes(1);
    expect(PresenceActivity.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "CREATE" }) }));
    // A revisão vem primeiro: ela bloqueia o evento antes da contagem.
    expect(dbFake.calls.filter(call => call.inTransaction).map(call => `${call.model}.${call.terminal}`)).toEqual([
      "PresenceEvent.updateAll",
      "PresenceGift.aggregate",
      "PresenceGift.create",
      "PresenceActivity.create",
    ]);
    expect(PresenceGift.create.mock.calls[0]?.[0].data).toMatchObject({ position: 5 });
  });

  it("rejects partial ordering lists", async () => {
    PresenceGift.aggregate.mockResolvedValueOnce({ ownedCount: 1 }).mockResolvedValueOnce({ totalCount: 2 });

    const response = await PATCH(request("PATCH", { orderedIds: ["cm00000000000000000000002"] }), context);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "INVALID_GIFT_ORDER" },
    });
    expect(dbFake.transaction).not.toHaveBeenCalled();
  });

  it("reorders a list with more than 500 gifts", async () => {
    const orderedIds = Array.from({ length: 1_000 }, (_, index) => `cm${String(index).padStart(23, "0")}`);
    PresenceGift.aggregate.mockResolvedValue({ ownedCount: orderedIds.length, totalCount: orderedIds.length });

    const response = await PATCH(request("PATCH", { orderedIds }), context);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ reordered: 1_000 });
    expect(PresenceGift.updateFirst).toHaveBeenCalledTimes(1_000);
    expect(PresenceGift.updateFirst).toHaveBeenLastCalledWith({ where: { id: orderedIds.at(-1) }, select: { id: true }, data: { position: 999 } });
    expect(dbFake.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { timeout: 30_000 });
  });

  it("refuses a gift beyond the number that can be listed and reordered", async () => {
    PresenceGift.aggregate.mockResolvedValue({ position: 999, total: 1_000 });

    const response = await POST(request("POST", { title: "Mais um" }), context);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "GIFT_LIMIT_REACHED" } });
    expect(PresenceGift.create).not.toHaveBeenCalled();
  });
});
