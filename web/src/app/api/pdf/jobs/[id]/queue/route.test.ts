import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureException: vi.fn(),
  publisher: vi.fn(),
  publish: vi.fn(),
  compatibility: vi.fn(),
  getOwner: vi.fn(),
  refreshGuest: vi.fn(),
  recordUsage: vi.fn(),
  reserve: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: mocks.captureException,
}));

vi.mock("@/lib/api/security", () => ({
  enforceSharedRateLimit: vi.fn().mockResolvedValue(null),
  jsonError: (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status }),
  methodNotAllowed: vi.fn(),
  requireSameOrigin: vi.fn().mockReturnValue(null),
}));

vi.mock("@/lib/api/resource-capacity", () => ({
  resourceCapacityErrorResponse: vi.fn().mockReturnValue(null),
}));

vi.mock("@/lib/pdf/access", () => ({
  getPdfOwnerContext: mocks.getOwner,
  pdfJobAccessWhere: vi.fn().mockReturnValue({ userId: "user-1" }),
  refreshPdfGuestAccess: mocks.refreshGuest,
}));

vi.mock("@/lib/pdf/capacity", () => ({
  PdfPublicCapacityError: class PdfPublicCapacityError extends Error {},
  reservePdfJobForQueue: mocks.reserve,
}));

vi.mock("@/lib/pdf/queue", () => ({
  createPdfQueuePublisher: mocks.publisher,
  PdfQueueUnavailableError: class PdfQueueUnavailableError extends Error {},
}));

vi.mock("@/lib/pdf/compression-worker-revision", () => ({
  readPdfWorkerCompatibility: mocks.compatibility,
}));

vi.mock("@/lib/pdf/schema", () => ({
  jpgToPdfOptionsSchema: {
    safeParse: vi.fn().mockReturnValue({ success: true }),
  },
  pdfCompressionOptionsSchema: {
    safeParse: (options: unknown) => ({ success: true, data: options }),
  },
  pdfManifestSchema: { safeParse: vi.fn().mockReturnValue({ success: true }) },
}));

vi.mock("@/lib/pdf/serialization", () => ({
  serializePdfJob: (job: { inputBytes?: bigint }) => ({
    ...job,
    inputBytes: job.inputBytes?.toString(),
  }),
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

vi.mock("@/lib/usage/record", () => ({
  recordUserUsage: mocks.recordUsage,
}));

import { POST } from "@/app/api/pdf/jobs/[id]/queue/route";
import { PdfQueueUnavailableError } from "@/lib/pdf/queue";
import { dbFake } from "@/test/db-fake";

const { AuditLog: audit, PdfJob: jobs } = dbFake.models;

const context = { params: Promise.resolve({ id: "job-12345678" }) };
const request = () =>
  new Request("https://example.com/api/pdf/jobs/job-12345678/queue", {
    method: "POST",
  });
const draftJob = {
  artifacts: [
    {
      id: "artifact-1",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
  ],
  id: "job-12345678",
  inputBytes: 100n,
  operation: "WORD_TO_PDF",
  options: null,
  principalKey: "principal-1",
  recoveryAttempt: 0,
  status: "DRAFT",
};

describe("POST /api/pdf/jobs/:id/queue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    mocks.getOwner.mockResolvedValue({
      session: { user: { id: "user-1" } },
    });
    jobs.first.mockResolvedValue(draftJob);
    mocks.reserve.mockImplementation(async (_request, publish) => {
      await publish();
      return true;
    });
    mocks.publisher.mockResolvedValue(mocks.publish);
    mocks.publish.mockResolvedValue(undefined);
    mocks.compatibility.mockResolvedValue({ ok: true, expectedRevision: "current" });
    audit.create.mockResolvedValue({ id: "audit-1" });
    mocks.recordUsage.mockResolvedValue(undefined);
    jobs.firstOrThrow.mockResolvedValue({
      ...draftJob,
      status: "QUEUED",
    });
  });

  it("keeps queue admission successful when audit and usage fail", async () => {
    audit.create.mockRejectedValueOnce(new Error("audit unavailable"));
    mocks.recordUsage.mockRejectedValueOnce(new Error("usage unavailable"));

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(mocks.captureException).toHaveBeenCalledTimes(2);
    expect(audit.create).toHaveBeenCalledExactlyOnceWith({
      data: { action: "PDF_JOB_QUEUED", entity: "PdfJob", entityId: draftJob.id, metadata: { operation: "WORD_TO_PDF", pages: 0 }, userId: "user-1" },
    });
    expect(jobs.first).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: draftJob.id, userId: "user-1" },
        include: { artifacts: { where: { kind: "INPUT" }, select: { id: true, mimeType: true } } },
      }),
    );
  });

  it("returns an accepted job for a 20-file Office batch", async () => {
    const workbook = {
      ...draftJob,
      operation: "EXCEL_TO_PDF",
      artifacts: Array.from({ length: 20 }, (_, index) => ({
        id: `input-${index}`,
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      })),
    };
    jobs.first.mockResolvedValueOnce(workbook);
    jobs.firstOrThrow.mockResolvedValueOnce({ ...workbook, status: "QUEUED" });

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ job: { id: workbook.id, status: "QUEUED" } });
    expect(mocks.publisher).toHaveBeenCalledExactlyOnceWith(workbook.id, { key: workbook.principalKey, tier: "authenticated" });
    expect(mocks.publish).toHaveBeenCalledOnce();
  });

  it("renews guest access after a new conversion is admitted", async () => {
    const owner = { session: null, ownerSessionHash: "guest-owner" };
    mocks.getOwner.mockResolvedValueOnce(owner);

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ job: { id: draftJob.id, status: "QUEUED" } });
    expect(mocks.refreshGuest).toHaveBeenCalledExactlyOnceWith(owner, "QUEUED");
    expect(mocks.refreshGuest.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.publish.mock.invocationCallOrder[0] ?? 0);
  });

  it("does not renew guest access when the owner lookup cannot find the job", async () => {
    mocks.getOwner.mockResolvedValueOnce({ session: null, ownerSessionHash: "other-owner" });
    jobs.first.mockResolvedValueOnce(null);

    const response = await POST(request(), context);

    expect(response.status).toBe(404);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.refreshGuest).not.toHaveBeenCalled();
  });

  it("returns the current job for an idempotent queued request", async () => {
    jobs.first.mockResolvedValueOnce({ ...draftJob, status: "QUEUED" }).mockResolvedValueOnce({ ...draftJob, status: "QUEUED" });

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    expect(mocks.publisher).not.toHaveBeenCalled();
    expect(mocks.reserve).not.toHaveBeenCalled();
  });

  it.each(["PDF_TO_WORD", "PDF_TO_EXCEL"])("publishes five PDFs for %s and rejects six before making a reservation", async operation => {
    const draft = {
      ...draftJob,
      operation,
      artifacts: Array.from({ length: 5 }, (_, index) => ({
        id: `input-${index}`,
        mimeType: "application/pdf",
      })),
    };
    const oversizedDraft = {
      ...draft,
      artifacts: [...draft.artifacts, { id: "input-5", mimeType: "application/pdf" }],
    };
    jobs.first.mockResolvedValueOnce(draft).mockResolvedValueOnce(oversizedDraft);
    jobs.firstOrThrow.mockResolvedValueOnce({ ...draft, status: "QUEUED" });

    const accepted = await POST(request(), context);
    const rejected = await POST(request(), context);

    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ job: { status: "QUEUED", operation } });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: { code: "PDF_OFFICE_BATCH_LIMIT" } });
    expect(mocks.reserve).toHaveBeenCalledOnce();
    expect(mocks.publish).toHaveBeenCalledOnce();
  });

  it("returns the queued recovery without publishing a second original delivery", async () => {
    const recovering = { ...draftJob, status: "QUEUED", recoveryAttempt: 1 };
    jobs.first.mockResolvedValueOnce(recovering).mockResolvedValueOnce(recovering);

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    expect(mocks.publisher).not.toHaveBeenCalled();
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("accepts two racing requests but only publishes from the winning reservation", async () => {
    mocks.reserve
      .mockImplementationOnce(async (_request, publish) => {
        await publish();
        return true;
      })
      .mockResolvedValueOnce(false);
    // Os dois pedidos leem o rascunho; a releitura de quem perdeu já o vê na fila.
    jobs.first
      .mockResolvedValueOnce(draftJob)
      .mockResolvedValueOnce(draftJob)
      .mockResolvedValue({ ...draftJob, status: "QUEUED" });

    const [first, second] = await Promise.all([POST(request(), context), POST(request(), context)]);

    expect([first.status, second.status]).toEqual([202, 202]);
    expect(mocks.reserve).toHaveBeenCalledTimes(2);
    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(audit.create).toHaveBeenCalledOnce();
    expect(mocks.recordUsage).toHaveBeenCalledOnce();
  });

  it("keeps the uploaded draft retryable when atomic publication fails", async () => {
    mocks.publish.mockRejectedValueOnce(new PdfQueueUnavailableError());
    const firstResponse = await POST(request(), context);
    expect(firstResponse.status).toBe(503);
    expect(audit.create).not.toHaveBeenCalled();
    const secondResponse = await POST(request(), context);
    expect(secondResponse.status).toBe(202);
    expect(mocks.publish).toHaveBeenCalledTimes(2);
  });

  it("returns an already completed job successfully without resending it", async () => {
    const completed = { ...draftJob, status: "SUCCEEDED" };
    jobs.first.mockResolvedValueOnce(completed).mockResolvedValueOnce(completed);
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ job: { id: draftJob.id, status: "SUCCEEDED" } });
    expect(mocks.publisher).not.toHaveBeenCalled();
  });

  it("rejects a draft made before the synchronized app and worker release changed", async () => {
    jobs.first.mockResolvedValueOnce({
      ...draftJob,
      operation: "COMPRESS",
      options: { sourceRevision: "previous" },
      artifacts: [{ id: "artifact-1", mimeType: "application/pdf" }],
    });
    const response = await POST(request(), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "PDF_JOB_REVISION_OUTDATED" } });
    expect(mocks.publisher).not.toHaveBeenCalled();
    expect(mocks.reserve).not.toHaveBeenCalled();
  });
});
