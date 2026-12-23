import { strFromU8, unzipSync } from "fflate";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectOriginRequired, type TestRouteHandler } from "@/test/api-route-contract";
import { GET, POST } from "./route";
import { POST as processOne } from "../processar/route";
import { reservePhotoProcessing } from "@/lib/photos/processing-slots";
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

const routePath = "/api/fotos/lote";

async function requestBatch(valid = true) {
  const form = new FormData();
  if (valid) {
    const bytes = await sharp({ create: { width: 60, height: 80, channels: 3, background: "white" } })
      .png()
      .toBuffer();
    form.set("files", new File([bytes], "foto-pessoa-ficticia.png", { type: "image/png" }));
  }
  form.set("format", "png");
  return new Request(`http://localhost${routePath}`, { method: "POST", headers: { origin: "http://localhost" }, body: form });
}

describe("/api/fotos/lote route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    mocks.auth.mockResolvedValue(null);
    mocks.checkLimit.mockResolvedValue({ limited: false, resetAt: Date.now() + 30_000 });
  });

  it.each([false, true])("builds a ZIP using the applicable account or public quota (%s)", async authenticated => {
    if (authenticated) mocks.auth.mockResolvedValue({ user: { id: "operator-1", status: "ACTIVE" } });
    const response = await POST(await requestBatch());
    expect(response.status).toBe(200);
    expect(response.headers.get("x-processed-count")).toBe("1");
    const zip = unzipSync(new Uint8Array(await response.arrayBuffer()));
    expect(Object.keys(zip)).toHaveLength(1);
    expect(mocks.checkLimit).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining(authenticated ? ":user:" : ":ip:"),
      expect.objectContaining({
        limit: authenticated ? 10 : 5,
      }),
    );
    if (authenticated) {
      expect(auditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            metadata: { total: 1, imported: 1, errors: 0, format: "png" },
          }),
        }),
      );
    } else {
      expect(auditLog).not.toHaveBeenCalled();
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

  it("applies each photo's brightness, contrast and crop exactly as the individual route", async () => {
    const bytes = await sharp({ create: { width: 80, height: 100, channels: 3, background: "#7189a1" } })
      .composite([{ input: { create: { width: 20, height: 30, channels: 3, background: "#d47c54" } }, left: 0, top: 0 }])
      .png()
      .toBuffer();
    const files = ["primeira.png", "segunda.png"].map(name => new File([bytes], name, { type: "image/png" }));
    const edits = [
      { brightness: 0.7, contrast: 1.35, crop: { x: 0, y: 0, width: 48, height: 64 } },
      { brightness: 1.3, contrast: 0.8, crop: { x: 10, y: 24, width: 48, height: 64 } },
    ];
    const send = (path: string, body: FormData) =>
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { origin: "http://localhost" },
        body,
      });
    const batch = new FormData();
    for (const file of files) batch.append("files", file);
    batch.set("format", "png");
    batch.set("photoEdits", JSON.stringify(edits));
    const response = await POST(send(routePath, batch));
    expect(response.status).toBe(200);
    const zip = unzipSync(new Uint8Array(await response.arrayBuffer()));
    const pixels: Buffer[] = [];
    for (const [index, edit] of edits.entries()) {
      const file = files[index];
      const form = new FormData();
      form.set("file", file);
      form.set("format", "png");
      form.set("brightness", String(edit.brightness));
      form.set("contrast", String(edit.contrast));
      form.set("crop", JSON.stringify(edit.crop));
      const individual = await processOne(send("/api/fotos/processar", form));
      expect(individual.status).toBe(200);
      const entry = zip[file.name];
      expect(entry).toBeDefined();
      const individualPixels = await sharp(Buffer.from(await individual.arrayBuffer()))
        .raw()
        .toBuffer();
      const batchPixels = await sharp(entry).raw().toBuffer();
      expect(batchPixels.equals(individualPixels)).toBe(true);
      pixels.push(batchPixels);
    }
    expect(pixels[0].equals(pixels[1])).toBe(false);
  });

  it("includes a safe, actionable failure report in a partial ZIP", async () => {
    const form = await (await requestBatch()).formData();
    form.append("files", new File(["not a PNG"], "foto-inválida.png", { type: "image/png" }));
    const response = await POST(
      new Request(`http://localhost${routePath}`, {
        method: "POST",
        headers: { origin: "http://localhost" },
        body: form,
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-error-count")).toBe("1");
    const zip = unzipSync(new Uint8Array(await response.arrayBuffer()));
    expect(strFromU8(zip["falhas.txt"])).toContain("2. foto-inválida.png: O conteúdo não corresponde ao formato informado.");
    expect(Object.keys(zip)).toHaveLength(2);
  });

  it("rejects an incomplete or shifted edit mapping", async () => {
    const form = await (await requestBatch()).formData();
    form.append("files", "not a file");
    form.set("photoEdits", JSON.stringify([{ brightness: 1, contrast: 1 }]));
    const response = await POST(
      new Request(`http://localhost${routePath}`, {
        method: "POST",
        headers: { origin: "http://localhost" },
        body: form,
      }),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("INVALID_PHOTO_EDITS");
  });

  it("rejects POST requests without a trusted origin", async () => {
    await expectOriginRequired(POST as unknown as TestRouteHandler, "POST", routePath);
  });

  it.each([{ method: "GET", handler: GET, allow: "POST" }])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, allow);
  });
});
