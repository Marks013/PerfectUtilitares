import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake, uniqueViolation } from "@/test/db-fake";

const session = vi.hoisted(() => ({ auth: vi.fn() }));

vi.mock("@/auth", () => ({ auth: session.auth }));
vi.mock("@/lib/api/security", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { PATCH } from "./route";
import { GET as shortLink } from "@/app/p/[code]/route";
import { exchangePresenceAccess } from "@/lib/presence/access";
import { resolvePresenceSession } from "@/lib/presence/session";
import { getPresenceCookieName, hashPresenceSecret } from "@/lib/presence/tokens";

const mocks = {
  auth: session.auth,
  guestFind: dbFake.models.PresenceGuest.first,
  guestUpdate: dbFake.models.PresenceGuest.updateAll,
  eventUpdate: dbFake.models.PresenceEvent.updateAll,
  sessionUpdateMany: dbFake.models.PresenceGuestSession.updateAndCount,
  deliveryUpdateMany: dbFake.models.PresenceDelivery.updateAndCount,
  sessionFind: dbFake.models.PresenceGuestSession.first,
  sessionCreate: dbFake.models.PresenceGuestSession.create,
};
const writes = () => dbFake.calls.filter(call => call.inTransaction).map(call => `${call.model}.${call.terminal}`);

const context = {
  params: Promise.resolve({ eventId: "event-1", guestId: "guest-1" }),
};

describe("admin presence guest route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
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
    mocks.guestUpdate.mockResolvedValue([
      {
        id: "guest-1",
        name: "Ana",
        email: "ana@example.com",
        guestSlug: "ana",
        rsvpStatus: "CONFIRMED",
        adultCount: 0,
        childCount: 0,
      },
    ]);
    mocks.eventUpdate.mockResolvedValue([{ publicRevision: 6 }]);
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
    expect(writes()).toEqual([
      "PresenceGuest.updateAll",
      "PresenceActivity.create",
      "PresenceEvent.updateAll",
      "PresenceGuestSession.updateAndCount",
      "PresenceDelivery.updateAndCount",
    ]);
    expect(mocks.guestUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "guest-1", eventId: "event-1", email: "ana@example.com" },
        data: expect.objectContaining({
          email,
          tokenHash: expect.any(String),
          shortCodeHash: null,
          accessVersion: expect.objectContaining({ RAW: "? + 1", values: [{ column: "accessVersion" }] }),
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
    // Conferência de posse, troca do token e link curto leem o mesmo `first` de convidado.
    mocks.guestFind
      .mockResolvedValueOnce({ ...guest, email: "ana@example.com", rsvpStatus: "PENDING", adultCount: 0, childCount: 0 })
      .mockImplementation(async ({ where }) => {
        if (where.shortCodeHash) return where.shortCodeHash === guest.shortCodeHash ? guest : null;
        return where.tokenHash === guest.tokenHash && !guest.tokenRevokedAt ? guest : null;
      });
    mocks.guestUpdate.mockImplementation(async ({ data }) => {
      guest = {
        ...guest,
        tokenHash: data.tokenHash,
        shortCodeHash: data.shortCodeHash,
        accessVersion: guest.accessVersion + 1,
        tokenRevokedAt: data.tokenRevokedAt,
      };
      revokedAt = data.tokenRevokedAt;
      return [guest];
    });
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
    expect(writes()).toEqual(["PresenceGuest.updateAll", "PresenceActivity.create", "PresenceEvent.updateAll"]);
    expect(mocks.guestUpdate.mock.calls[0]?.[0].where).toEqual({ id: "guest-1", eventId: "event-1" });
    expect(mocks.eventUpdate).toHaveBeenCalledWith({
      where: { id: "event-1" },
      select: { publicRevision: true },
      data: { publicRevision: expect.objectContaining({ RAW: "? + 1" }) },
    });
  });

  it("avisa quando o convite muda entre a leitura e a gravação, e quando o e-mail já existe", async () => {
    const patch = (body: unknown) =>
      PATCH(
        new Request("http://localhost/api/admin/presencas/event-1/convidados/guest-1", {
          method: "PATCH",
          headers: { Origin: "http://localhost", "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        context,
      );
    mocks.guestUpdate.mockResolvedValueOnce([]);
    const changed = await patch({ email: "novo@example.com" });
    expect([changed.status, (await changed.json()).error.code]).toEqual([409, "GUEST_CHANGED"]);
    expect(writes()).toEqual(["PresenceGuest.updateAll"]);
    mocks.guestUpdate.mockRejectedValueOnce(uniqueViolation("PresenceGuest_eventId_email_key"));
    expect((await (await patch({ name: "Ana Maria" })).json()).error.code).toBe("GUEST_EXISTS");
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
    expect(dbFake.transaction).not.toHaveBeenCalled();
  });
});
