import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  guestFind: vi.fn(),
  guestUpdate: vi.fn(),
  eventUpdate: vi.fn(),
  activityCreate: vi.fn(),
  transaction: vi.fn(),
  sessionUpdateMany: vi.fn(),
  deliveryUpdateMany: vi.fn(),
  guestFindUnique: vi.fn(),
  sessionFind: vi.fn(),
  sessionCreate: vi.fn(),
  sessionDelete: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/api/security", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    presenceGuest: {
      findFirst: mocks.guestFind,
      findUnique: mocks.guestFindUnique,
      update: mocks.guestUpdate,
      delete: vi.fn(),
    },
    presenceEvent: { update: mocks.eventUpdate },
    presenceActivity: { create: mocks.activityCreate },
    presenceGuestSession: {
      updateMany: mocks.sessionUpdateMany,
      findUnique: mocks.sessionFind,
      create: mocks.sessionCreate,
      deleteMany: mocks.sessionDelete,
    },
    presenceDelivery: { updateMany: mocks.deliveryUpdateMany },
    $transaction: mocks.transaction,
  },
}));

import { PATCH } from "./route";
import { GET as shortLink } from "@/app/p/[code]/route";
import { exchangePresenceAccess } from "@/lib/presence/access";
import { resolvePresenceSession } from "@/lib/presence/session";
import { getPresenceCookieName, hashPresenceSecret } from "@/lib/presence/tokens";

const context = {
  params: Promise.resolve({ eventId: "event-1", guestId: "guest-1" }),
};

describe("admin presence guest route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AUTH_SECRET", "synthetic-presence-test-secret");
    mocks.auth.mockResolvedValue({
      user: {
        id: "admin-1",
        tenantId: "tenant-1",
        role: "ADMIN",
        status: "ACTIVE",
      },
      expires: "2026-09-01T00:00:00.000Z",
    });
    mocks.guestFind.mockResolvedValue({
      id: "guest-1",
      eventId: "event-1",
      email: "ana@example.com",
      adultCount: 0,
      childCount: 0,
      rsvpStatus: "PENDING",
    });
    mocks.guestUpdate.mockReturnValue({ operation: "guest-update" });
    mocks.eventUpdate.mockReturnValue({ operation: "event-update" });
    mocks.sessionUpdateMany.mockReturnValue({ operation: "session-update" });
    mocks.deliveryUpdateMany.mockReturnValue({ operation: "delivery-update" });
    mocks.transaction.mockResolvedValue([
      {
        id: "guest-1",
        name: "Ana",
        email: "ana@example.com",
        guestSlug: "ana",
        rsvpStatus: "CONFIRMED",
        adultCount: 0,
        childCount: 0,
      },
      { id: "event-1" },
    ]);
  });

  it.each(["novo@example.com", null])("revoga link, código e sessões ao mudar ou remover o e-mail (%s)", async email => {
    const response = await PATCH(
      new Request("http://localhost/api/admin/presencas/event-1/convidados/guest-1", {
        method: "PATCH",
        headers: { Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      }),
      context,
    );
    expect(response.status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledWith([
      { operation: "guest-update" },
      { operation: "event-update" },
      { operation: "session-update" },
      { operation: "delivery-update" },
    ]);
    expect(mocks.guestUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "guest-1", eventId: "event-1", email: "ana@example.com" },
        data: expect.objectContaining({
          email,
          tokenHash: expect.any(String),
          shortCodeHash: null,
          accessVersion: { increment: 1 },
          tokenRevokedAt: expect.any(Date),
        }),
      }),
    );
    expect(mocks.sessionUpdateMany).toHaveBeenCalledWith({
      where: { guestId: "guest-1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(mocks.deliveryUpdateMany).toHaveBeenCalledWith({
      where: { guestId: "guest-1", providerMessageId: null, status: { in: ["PENDING", "SENDING", "FAILED"] } },
      data: { nextAttemptAt: null, status: "FAILED", lastErrorCode: "RECIPIENT_CHANGED" },
    });
  });

  it("preserva credenciais quando o e-mail é igual após normalização", async () => {
    const response = await PATCH(
      new Request("http://localhost/api/admin/presencas/event-1/convidados/guest-1", {
        method: "PATCH",
        headers: { Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify({ email: " ANA@EXAMPLE.COM " }),
      }),
      context,
    );
    expect(response.status).toBe(200);
    expect(mocks.guestUpdate.mock.calls[0][0].data.email).toBe("ana@example.com");
    expect(mocks.guestUpdate.mock.calls[0][0].data).not.toHaveProperty("accessVersion");
    expect(mocks.sessionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.deliveryUpdateMany).not.toHaveBeenCalled();
  });

  it("recusa sessão, link e código anteriores e aceita um código explicitamente renovado", async () => {
    const oldToken = `c_${"o".repeat(43)}`;
    const oldCode = `p_${"o".repeat(16)}`;
    const sessionToken = `s_${"o".repeat(43)}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60_000);
    let guest = {
      id: "guest-1",
      guestSlug: "ana",
      tokenHash: hashPresenceSecret(oldToken),
      shortCodeHash: hashPresenceSecret(oldCode) as string | null,
      tokenRevokedAt: null as Date | null,
      accessVersion: 1,
      accessExpiresAt: expiresAt,
      event: { id: "event-1", eventSlug: "evento", status: "PUBLISHED", publicRevision: 5, confirmationDeadline: expiresAt },
    };
    let revokedAt: Date | null = null;
    let update: { tokenHash: string; tokenRevokedAt: Date; shortCodeHash: null; accessVersion: { increment: number } };
    mocks.guestFind
      .mockResolvedValueOnce({ ...guest, email: "ana@example.com", rsvpStatus: "PENDING", adultCount: 0, childCount: 0 })
      .mockImplementation(async ({ where }) => (where.tokenHash === guest.tokenHash && !guest.tokenRevokedAt ? guest : null));
    mocks.guestUpdate.mockImplementation(({ data }) => {
      update = data;
      return { operation: "guest-update" };
    });
    mocks.transaction.mockImplementation(async operation => {
      if (typeof operation === "function") {
        return operation({ presenceGuestSession: { deleteMany: mocks.sessionDelete, create: mocks.sessionCreate } });
      }
      guest = {
        ...guest,
        tokenHash: update.tokenHash,
        shortCodeHash: update.shortCodeHash,
        accessVersion: guest.accessVersion + update.accessVersion.increment,
        tokenRevokedAt: update.tokenRevokedAt,
      };
      revokedAt = update.tokenRevokedAt;
      return [guest];
    });
    mocks.guestFindUnique.mockImplementation(async ({ where }) => (where.shortCodeHash === guest.shortCodeHash ? guest : null));
    mocks.sessionFind.mockImplementation(async () => ({
      id: "old-session",
      accessVersion: 1,
      expiresAt,
      lastSeenAt: now,
      revokedAt,
      guest,
    }));
    const response = await PATCH(
      new Request("http://localhost/api/admin/presencas/event-1/convidados/guest-1", {
        method: "PATCH",
        headers: { Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify({ email: "novo@example.com" }),
      }),
      context,
    );
    expect(response.status).toBe(200);
    const cookie = new Request("http://localhost/presenca/evento/ana", {
      headers: { cookie: `${getPresenceCookieName("evento", "ana")}=${sessionToken}` },
    });
    await expect(resolvePresenceSession(cookie, "evento", "ana", now)).resolves.toBeNull();
    await expect(exchangePresenceAccess({ eventSlug: "evento", guestSlug: "ana", token: oldToken }, now)).resolves.toBeNull();
    async function enter(code: string) {
      return shortLink(new Request(`http://localhost/p/${code}`), { params: Promise.resolve({ code }) });
    }
    expect((await enter(oldCode)).headers.get("location")).toBe("/presenca/convite/indisponivel");
    const newCode = `p_${"n".repeat(16)}`;
    guest = { ...guest, tokenRevokedAt: null, shortCodeHash: hashPresenceSecret(newCode), accessVersion: guest.accessVersion + 1 };
    const renewed = await enter(newCode);
    expect(renewed.headers.get("location")).toBe("/presenca/evento/ana");
    expect(renewed.headers.get("set-cookie")).toContain(getPresenceCookieName("evento", "ana"));
    expect(mocks.sessionCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ accessVersion: 3 }) }));
  });

  it("updates the guest and public revision atomically", async () => {
    const response = await PATCH(
      new Request("http://localhost/api/admin/presencas/event-1/convidados/guest-1", {
        method: "PATCH",
        headers: { Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Ana Maria" }),
      }),
      context,
    );

    expect(response.status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledWith([{ operation: "guest-update" }, { operation: "event-update" }]);
    expect(mocks.eventUpdate).toHaveBeenCalledWith({
      where: { id: "event-1" },
      data: { publicRevision: { increment: 1 } },
    });
  });

  it("does not let the host confirm without quantities supplied by the guest", async () => {
    const response = await PATCH(
      new Request("http://localhost/api/admin/presencas/event-1/convidados/guest-1", {
        method: "PATCH",
        headers: { Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify({ rsvpStatus: "CONFIRMED" }),
      }),
      context,
    );

    expect(response.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
