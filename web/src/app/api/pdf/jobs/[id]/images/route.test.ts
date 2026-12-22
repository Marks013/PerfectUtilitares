import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  expectOriginRequired,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import {
  createPdfInputDatabase,
  pdfInputRequest,
  usePdfStorage,
} from "@/test/pdf-input-upload";
import { DELETE, GET, POST } from "./route";

const mocks = vi.hoisted(() => ({
  database: null as ReturnType<typeof createPdfInputDatabase> | null,
  refreshAccess: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/api/security", async (original) => ({
  ...await original<typeof import("@/lib/api/security")>(),
  enforceSharedRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/api/resource-capacity", () => ({
  requireResourceCapacity: vi.fn(async () => null),
}));
vi.mock("@/lib/pdf/access", () => ({
  getPdfOwnerContext: vi.fn(async () => ({ ownerSessionHash: "hash", session: null })),
  pdfJobAccessWhere: () => ({ ownerSessionHash: "hash" }),
  refreshPdfGuestAccess: mocks.refreshAccess,
}));
vi.mock("@/lib/pdf/capacity", () => ({ acquirePdfJobLock: vi.fn() }));
vi.mock("@/lib/pdf/serialization", () => ({
  serializePdfJob: ({ id }: { id: string }) => ({ id }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (run: (tx: unknown) => unknown) => run(mocks.database),
    get pdfJob() {
      return mocks.database?.pdfJob;
    },
  },
}));

const context = { params: Promise.resolve({ id: "job-12345678" }) };

const routePath = "/api/pdf/jobs/test-id/images";

describe("/api/pdf/jobs/test-id/images route", () => {
  it("rejects POST requests without a trusted origin", async () => {
    await expectOriginRequired(
      POST as unknown as TestRouteHandler,
      "POST",
      routePath,
    );
  });

  it.each([
    { method: "GET", handler: GET, allow: "POST" },
    { method: "DELETE", handler: DELETE, allow: "POST" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      allow,
    );
  });
});

describe("image upload for JPG_TO_PDF", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.database = createPdfInputDatabase("JPG_TO_PDF");
  });

  const jpeg = () =>
    sharp({ create: { background: "red", channels: 3, height: 8, width: 8 } })
      .jpeg()
      .toBuffer();

  it("stores a real image, attaches it and extends the draft", async () => {
    const body = await jpeg();
    await usePdfStorage(async (storedFiles) => {
      const response = await POST(
        pdfInputRequest("images", "image/jpeg", "foto.jpeg", body),
        context,
      );

      expect(response.status).toBe(201);
      const { artifactId } = (await response.json()) as { artifactId: string };
      expect(await storedFiles()).toEqual([`${artifactId}.jpg`]);
      expect(mocks.database?.pdfJob.update.mock.calls[0][0].data).toMatchObject({
        artifacts: { create: { id: artifactId, mimeType: "image/jpeg", originalName: "foto.jpg" } },
        expiresAt: expect.any(Date),
        inputBytes: BigInt(body.byteLength),
      });
      expect(mocks.refreshAccess).toHaveBeenCalledOnce();
    });
  });

  it("refuses and removes an image that only has a valid signature", async () => {
    const body = (await jpeg()).subarray(0, 24);
    await usePdfStorage(async (storedFiles) => {
      const response = await POST(
        pdfInputRequest("images", "image/jpeg", "foto.jpg", body),
        context,
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "INVALID_IMAGE" } });
      expect(await storedFiles()).toEqual([]);
      expect(mocks.database?.pdfJob.update).not.toHaveBeenCalled();
    });
  });

  it("removes the stored image when the draft was queued during the upload", async () => {
    const body = await jpeg();
    const job = mocks.database?.job;
    if (!job) throw new Error("Banco de teste ausente.");
    mocks.database?.pdfJob.findFirst
      .mockResolvedValueOnce(job)
      .mockResolvedValueOnce({ ...job, status: "QUEUED" });
    await usePdfStorage(async (storedFiles) => {
      const response = await POST(
        pdfInputRequest("images", "image/jpeg", "foto.jpg", body),
        context,
      );

      expect(response.status).toBe(409);
      expect(await storedFiles()).toEqual([]);
    });
  });
});
