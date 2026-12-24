import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";

const { auth, persistentLimit } = vi.hoisted(() => ({
  auth: vi.fn(),
  persistentLimit: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth }));
vi.mock("@/lib/api/security", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: persistentLimit,
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
import { GET, POST } from "./route";

const { create, first: findFirst, aggregate } = dbFake.models.PresenceCoverPhoto;
const url = "http://localhost/api/admin/presencas/capas";
const id = "cqlwjwfj9000008l4koflatch";
const tenantId = "tenant-1";
const adminSession = {
  user: { id: "admin-1", role: "ADMIN", status: "ACTIVE", tenantId },
};

function upload(body: BodyInit, type = "image/jpeg", origin = "http://localhost") {
  const init = {
    method: "POST",
    headers: { origin, "content-type": type },
    body,
    duplex: "half",
  } as const;
  return new Request(url, init);
}

function syntheticImage() {
  return sharp({ create: { width: 10, height: 10, channels: 3, background: "#5276ab" } });
}

describe("administrative invitation cover route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dbFake.reset();
    auth.mockResolvedValue(adminSession);
    persistentLimit.mockResolvedValue(null);
    aggregate.mockResolvedValue({ total: 0, unlinked: 0 });
    create.mockResolvedValue({ id });
  });

  it("normalizes a real JPEG and saves only the sanitized cover under the admin tenant", async () => {
    const jpeg = await sharp({
      create: { width: 2100, height: 100, channels: 3, background: "#5276ab" },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();

    const response = await POST(upload(Uint8Array.from(jpeg)));

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ id });
    expect(dbFake.query).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sql: expect.stringContaining("pg_advisory_xact_lock"), values: [943023, tenantId] }),
    );
    expect(dbFake.query.mock.invocationCallOrder[0]).toBeLessThan(aggregate.mock.invocationCallOrder[0] ?? 0);
    expect(aggregate).toHaveBeenLastCalledWith({
      where: { tenantId, events: { none: {} }, templates: { none: {} } },
      aggregate: { unlinked: "count" },
    });
    expect(create).toHaveBeenCalledWith({
      data: { tenantId, bytes: expect.any(Uint8Array) },
      select: { id: true },
    });
    const normalized = await sharp(Buffer.from(create.mock.calls[0][0].data.bytes)).metadata();
    expect(normalized).toMatchObject({ format: "webp", width: 91, height: 1920 });
    expect(normalized.exif).toBeUndefined();
    expect(normalized.orientation).toBeUndefined();
  });

  it.each(["png", "webp"] as const)("also accepts a static %s", async format => {
    const bytes = await syntheticImage().toFormat(format).toBuffer();
    const response = await POST(upload(Uint8Array.from(bytes), `image/${format}`));
    expect(response.status).toBe(201);
  });

  it("returns a private image scoped to the administrator tenant", async () => {
    const webp = await syntheticImage().webp().toBuffer();
    findFirst.mockResolvedValue({ bytes: webp });

    const response = await GET(new Request(`${url}?id=${id}`));

    expect(response.status).toBe(200);
    expect(findFirst).toHaveBeenCalledWith({ where: { id, tenantId }, select: { bytes: true } });
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(webp);
  });

  it("does not permit another tenant's cover to be downloaded", async () => {
    findFirst.mockResolvedValue(null);
    const response = await GET(new Request(`${url}?id=${id}`));
    expect(response.status).toBe(404);
    expect(findFirst).toHaveBeenCalledWith({ where: { id, tenantId }, select: { bytes: true } });
  });

  it("requires an administrator", async () => {
    auth.mockResolvedValue(null);
    const response = await POST(upload("invalid"));
    expect(response.status).toBe(401);
    expect(persistentLimit).not.toHaveBeenCalled();
  });

  it("requires a tenant for reads", async () => {
    auth.mockResolvedValue({ user: { ...adminSession.user, tenantId: null } });
    const response = await GET(new Request(`${url}?id=${id}`));
    expect(response.status).toBe(403);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("requires the upload to be same-origin", async () => {
    const response = await POST(upload("invalid", "image/jpeg", "https://outside.example"));
    expect(response.status).toBe(403);
    expect(persistentLimit).not.toHaveBeenCalled();
  });

  it("honors the persistent rate limit before processing the upload", async () => {
    persistentLimit.mockResolvedValue(new Response(null, { status: 429 }));
    const response = await POST(upload("invalid"));
    expect(response.status).toBe(429);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects SVG before attempting to decode", async () => {
    const response = await POST(upload("<svg/>", "image/svg+xml"));
    expect(response.status).toBe(415);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects a PNG disguised as a JPEG", async () => {
    const png = await syntheticImage().png().toBuffer();
    const response = await POST(upload(Uint8Array.from(png)));
    expect(response.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects the APNG animation marker even when decoding a PNG would only return a still", async () => {
    const png = await syntheticImage().png().toBuffer();
    const animationChunk = Buffer.from("000000086163544c000000010000000000000000", "hex");
    const input = Buffer.concat([png.subarray(0, 33), animationChunk, png.subarray(33)]);
    const response = await POST(upload(Uint8Array.from(input), "image/png"));
    expect(response.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects corrupt image bytes", async () => {
    const response = await POST(upload(new Uint8Array([255, 216, 255, 0])));
    expect(response.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it("bounds the streamed upload even without a content length", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(6 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    });
    const response = await POST(upload(body));
    expect(response.status).toBe(413);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    { counts: [256], code: "COVER_STORAGE_LIMIT" },
    { counts: [50, 24], code: "COVER_PENDING_LIMIT" },
  ])("enforces the tenant quota ($code)", async ({ counts, code }) => {
    for (const value of counts) aggregate.mockResolvedValueOnce({ total: value, unlinked: value });
    const png = await syntheticImage().png().toBuffer();
    const response = await POST(upload(Uint8Array.from(png), "image/png"));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code } });
    expect(create).not.toHaveBeenCalled();
  });
});
