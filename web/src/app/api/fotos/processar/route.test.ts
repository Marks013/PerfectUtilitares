import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectOriginRequired, type TestRouteHandler } from "@/test/api-route-contract";
import { GET, POST } from "./route";
import { dbFake } from "@/test/db-fake";

const { create: auditLog } = dbFake.models.AuditLog;

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  record: vi.fn(),
  checkLimit: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/usage/record", () => ({ recordUserUsage: mocks.record }));
vi.mock("@/lib/api/rate-limit", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/rate-limit")>()),
  checkSharedRateLimit: mocks.checkLimit,
}));
vi.mock("@/lib/api/resource-capacity", () => ({ requireResourceCapacity: vi.fn(async () => null) }));

const routePath = "/api/fotos/processar";

async function requestPhoto() {
  const bytes = await sharp({ create: { width: 60, height: 80, channels: 3, background: "white" } })
    .png()
    .toBuffer();
  const form = new FormData();
  form.set("file", new File([bytes], "foto-pessoa-ficticia.png", { type: "image/png" }));
  form.set("format", "png");
  return new Request(`http://localhost${routePath}`, { method: "POST", headers: { origin: "http://localhost" }, body: form });
}

describe("/api/fotos/processar route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    mocks.auth.mockResolvedValue(null);
    mocks.checkLimit.mockResolvedValue({ limited: false, resetAt: Date.now() + 30_000 });
  });

  it.each([false, true])("processes a PNG and uses the quota of the effective session (%s)", async authenticated => {
    if (authenticated) mocks.auth.mockResolvedValue({ user: { id: "operator-1", status: "ACTIVE" } });
    const response = await POST(await requestPhoto());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toContain("foto-pessoa-ficticia");
    expect((await sharp(Buffer.from(await response.arrayBuffer())).metadata()).format).toBe("png");
    expect(mocks.checkLimit).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining(authenticated ? ":user:" : ":ip:"),
      expect.objectContaining({
        limit: authenticated ? 30 : 15,
      }),
    );
    if (authenticated) {
      expect(auditLog).toHaveBeenCalledWith({
        data: {
          userId: "operator-1",
          action: "PHOTO_3X4_PROCESSED",
          entity: "Foto3x4",
          metadata: { format: "png", total: 1, processed: 1 },
        },
      });
    } else {
      expect(auditLog).not.toHaveBeenCalled();
    }
  });

  it("limits an authenticated account without a misleading login hint", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "operator-1", status: "ACTIVE" } });
    mocks.checkLimit.mockResolvedValue({ limited: true, resetAt: Date.now() + 30_000 });
    const response = await POST(await requestPhoto());
    expect(response.status).toBe(429);
    const error = (await response.json()).error;
    expect(error.code).toBe("ACCOUNT_LIMIT_REACHED");
    expect(error.details).not.toHaveProperty("action");
    expect(response.headers.get("retry-after")).toBe("30");
    expect(auditLog).not.toHaveBeenCalled();
  });

  it("rejects POST requests without a trusted origin", async () => {
    await expectOriginRequired(POST as unknown as TestRouteHandler, "POST", routePath);
  });

  it.each([{ method: "GET", handler: GET, allow: "POST" }])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
  });
});
