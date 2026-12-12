import JSZip from "jszip";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  expectOriginRequired,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import { GET, POST } from "./route";
import { reservePhotoProcessing } from "@/lib/photos/processing-slots";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), record: vi.fn(), auditLog: vi.fn(), checkLimit: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/prisma", () => ({ prisma: { auditLog: { create: mocks.auditLog } } }));
vi.mock("@/lib/usage/record", () => ({ recordUserUsage: mocks.record }));
vi.mock("@/lib/api/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/rate-limit")>()),
  checkSharedRateLimit: mocks.checkLimit,
}));
vi.mock("@/lib/api/resource-capacity", () => ({ requireResourceCapacity: vi.fn(async () => null) }));

const routePath = "/api/fotos/lote";

async function requestBatch(valid = true) {
  const form = new FormData();
  if (valid) {
    const bytes = await sharp({ create: { width: 60, height: 80, channels: 3, background: "white" } }).png().toBuffer();
    form.set("files", new File([bytes], "foto-pessoa-ficticia.png", { type: "image/png" }));
  }
  form.set("format", "png");
  return new Request(`http://localhost${routePath}`, { method: "POST", headers: { origin: "http://localhost" }, body: form });
}

describe("/api/fotos/lote route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue(null);
    mocks.checkLimit.mockResolvedValue({ limited: false, resetAt: Date.now() + 30_000 });
  });

  it.each([false, true])("builds a ZIP using the applicable account or public quota (%s)", async (authenticated) => {
    if (authenticated) mocks.auth.mockResolvedValue({ user: { id: "operator-1", status: "ACTIVE" } });
    const response = await POST(await requestBatch());
    expect(response.status).toBe(200);
    expect(response.headers.get("x-processed-count")).toBe("1");
    const zip = await JSZip.loadAsync(await response.arrayBuffer());
    expect(Object.keys(zip.files)).toHaveLength(1);
    expect(mocks.checkLimit).toHaveBeenNthCalledWith(1, expect.stringContaining(authenticated ? ":user:" : ":ip:"), expect.objectContaining({
      limit: authenticated ? 10 : 5,
    }));
    if (authenticated) {
      expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
        metadata: { total: 1, imported: 1, errors: 0, format: "png" },
      }) }));
    } else {
      expect(mocks.auditLog).not.toHaveBeenCalled();
    }
  });

  it("blocks a batch while a single photo runs and releases capacity after a failing request", async () => {
    const single = reservePhotoProcessing("single");
    if (!single.ok) throw new Error("single slot not available");
    try {
      const response = await POST(await requestBatch());
      expect(response.status).toBe(429);
      expect((await response.json()).error.code).toBe("PHOTO_PROCESSING_BUSY");
    } finally {
      single.release();
    }
    expect((await POST(await requestBatch(false))).status).toBe(400);
    expect((await POST(await requestBatch())).status).toBe(200);
  });

  it("rejects POST requests without a trusted origin", async () => {
    await expectOriginRequired(
      POST as unknown as TestRouteHandler,
      "POST",
      routePath,
    );
  });

  it.each([
    { method: "GET", handler: GET, allow: "POST" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      allow,
    );
  });
});
