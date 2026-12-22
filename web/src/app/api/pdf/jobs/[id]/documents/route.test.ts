import { strToU8, zipSync } from "fflate";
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

const routePath = "/api/pdf/jobs/test-id/documents";

describe("/api/pdf/jobs/test-id/documents route", () => {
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

const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

describe("office upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.database = createPdfInputDatabase("WORD_TO_PDF");
  });

  const docx = () =>
    zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "_rels/.rels": strToU8("<Relationships/>"),
      "word/document.xml": strToU8("<w:document/>"),
    });

  it("stores a real document, attaches it and extends the draft", async () => {
    await usePdfStorage(async (storedFiles) => {
      const response = await POST(
        pdfInputRequest("documents", DOCX, "contrato.docx", docx()),
        context,
      );

      expect(response.status).toBe(201);
      const { artifactId } = (await response.json()) as { artifactId: string };
      expect(await storedFiles()).toEqual([`${artifactId}.docx`]);
      expect(mocks.database?.pdfJob.update.mock.calls[0][0].data).toMatchObject({
        artifacts: { create: { id: artifactId, mimeType: DOCX, originalName: "contrato.docx" } },
        expiresAt: expect.any(Date),
      });
    });
  });

  it("refuses a Word file in the Excel tool before storing it", async () => {
    mocks.database = createPdfInputDatabase("EXCEL_TO_PDF");
    await usePdfStorage(async (storedFiles) => {
      const response = await POST(
        pdfInputRequest("documents", DOCX, "contrato.docx", docx()),
        context,
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "OFFICE_FORMAT_NOT_ALLOWED" },
      });
      expect(await storedFiles()).toEqual([]);
    });
  });

  it("answers a database failure in JSON and removes the stored document", async () => {
    mocks.database?.pdfJob.update.mockRejectedValueOnce(new Error("offline"));
    await usePdfStorage(async (storedFiles) => {
      const response = await POST(
        pdfInputRequest("documents", DOCX, "contrato.docx", docx()),
        context,
      );

      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: { code: "PDF_UPLOAD_FAILED" } });
      expect(await storedFiles()).toEqual([]);
    });
  });
});
