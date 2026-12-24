import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";

const { checkRateLimit, resolvePresenceSession } = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  resolvePresenceSession: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/api/rate-limit", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/rate-limit")>()),
  checkRateLimit,
}));
vi.mock("@/lib/presence/session", () => ({ resolvePresenceSession }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { GET } from "./route";

const findFirst = dbFake.models.PresenceEvent.first;
const id = "cqlwjwfj9000008l4koflatch";
const params = Promise.resolve({ eventSlug: "formatura", guestSlug: "convidado" });
const url = "http://localhost/api/presenca/formatura/convidado/capa";

describe("guest invitation cover route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbFake.reset();
    resolvePresenceSession.mockResolvedValue({ sessionId: "session-1", eventId: "event-1" });
    checkRateLimit.mockReturnValue({ limited: false });
  });

  it("serves the currently linked cover from the guest session event and tenant", async () => {
    const bytes = await sharp({
      create: { width: 10, height: 10, channels: 3, background: "#5276ab" },
    })
      .webp()
      .toBuffer();
    findFirst.mockResolvedValue({ tenantId: "tenant-1", coverPhoto: { tenantId: "tenant-1", bytes } });
    const request = new Request(`${url}?id=${id}`);

    const response = await GET(request, { params });

    expect(response.status).toBe(200);
    expect(resolvePresenceSession).toHaveBeenCalledWith(request, "formatura", "convidado");
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "event-1", coverPhotoId: id, status: { in: ["PUBLISHED", "CLOSED"] } },
      select: { tenantId: true, coverPhoto: { select: { tenantId: true, bytes: true } } },
    });
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });

  it("does not query the photo without a guest session", async () => {
    resolvePresenceSession.mockResolvedValue(null);
    const response = await GET(new Request(`${url}?id=${id}`), { params });
    expect(response.status).toBe(404);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("rejects a duplicate id", async () => {
    const response = await GET(new Request(`${url}?id=${id}&id=${id}`), { params });
    expect(response.status).toBe(404);
    expect(resolvePresenceSession).not.toHaveBeenCalled();
  });

  it("does not serve a valid id that is no longer linked to the session event", async () => {
    findFirst.mockResolvedValue(null);
    const response = await GET(new Request(`${url}?id=${id}`), { params });
    expect(response.status).toBe(404);
  });

  it("checks the cover tenant even if an inconsistent cross-tenant relation exists", async () => {
    findFirst.mockResolvedValue({
      tenantId: "tenant-1",
      coverPhoto: { tenantId: "tenant-2", bytes: Buffer.from("foreign") },
    });
    const response = await GET(new Request(`${url}?id=${id}`), { params });
    expect(response.status).toBe(404);
  });

  it("honors the session rate limit before reading the image", async () => {
    checkRateLimit.mockReturnValue({ limited: true });
    const response = await GET(new Request(`${url}?id=${id}`), { params });
    expect(response.status).toBe(429);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
