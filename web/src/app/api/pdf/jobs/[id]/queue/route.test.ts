import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auditCreate: vi.fn(),
  captureException: vi.fn(),
  enqueue: vi.fn(),
  findFirst: vi.fn(),
  findUnique: vi.fn(),
  findUniqueOrThrow: vi.fn(),
  getOwner: vi.fn(),
  recordUsage: vi.fn(),
  reserve: vi.fn(),
  updateMany: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: mocks.captureException,
}));

vi.mock("@/lib/api/security", () => ({
  enforceSharedRateLimit: vi.fn().mockResolvedValue(null),
  jsonError: (status: number, code: string, message: string) =>
    Response.json({ error: { code, message } }, { status }),
  methodNotAllowed: vi.fn(),
  requireSameOrigin: vi.fn().mockReturnValue(null),
}));

vi.mock("@/lib/api/resource-capacity", () => ({
  resourceCapacityErrorResponse: vi.fn().mockReturnValue(null),
}));

vi.mock("@/lib/pdf/access", () => ({
  getPdfOwnerContext: mocks.getOwner,
  pdfJobAccessWhere: vi.fn().mockReturnValue({ userId: "user-1" }),
}));

vi.mock("@/lib/pdf/capacity", () => ({
  PdfPublicCapacityError: class PdfPublicCapacityError extends Error {},
  reservePdfJobForQueue: mocks.reserve,
}));

vi.mock("@/lib/pdf/queue", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/pdf/queue")>(),
  enqueuePdfJob: mocks.enqueue,
}));

vi.mock("@/lib/pdf/schema", () => ({
  jpgToPdfOptionsSchema: {
    safeParse: vi.fn().mockReturnValue({ success: true }),
  },
  pdfCompressionOptionsSchema: {
    safeParse: vi.fn().mockReturnValue({ success: true }),
  },
  pdfManifestSchema: { safeParse: vi.fn().mockReturnValue({ success: true }) },
}));

vi.mock("@/lib/pdf/serialization", () => ({
  serializePdfJob: (job: { inputBytes?: bigint }) => ({
    ...job,
    inputBytes: job.inputBytes?.toString(),
  }),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditLog: { create: mocks.auditCreate },
    pdfJob: {
      findFirst: mocks.findFirst,
      findUnique: mocks.findUnique,
      findUniqueOrThrow: mocks.findUniqueOrThrow,
      updateMany: mocks.updateMany,
    },
  },
}));

vi.mock("@/lib/usage/record", () => ({
  recordUserUsage: mocks.recordUsage,
}));

import { POST } from "@/app/api/pdf/jobs/[id]/queue/route";
import { PdfQueueUnavailableError } from "@/lib/pdf/queue";

const context = { params: Promise.resolve({ id: "job-12345678" }) };
const request = () =>
  new Request("https://example.com/api/pdf/jobs/job-12345678/queue", {
    method: "POST",
  });
const draftJob = {
  artifacts: [
    {
      id: "artifact-1",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
  ],
  id: "job-12345678",
  errorCode: null,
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
    mocks.getOwner.mockResolvedValue({
      session: { user: { id: "user-1" } },
    });
    mocks.findFirst.mockResolvedValue(draftJob);
    mocks.reserve.mockResolvedValue(true);
    mocks.enqueue.mockResolvedValue("queue-id");
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.auditCreate.mockResolvedValue({ id: "audit-1" });
    mocks.recordUsage.mockResolvedValue(undefined);
    mocks.findUniqueOrThrow.mockResolvedValue({
      ...draftJob,
      status: "QUEUED",
    });
  });

  it("keeps queue admission successful when audit and usage fail", async () => {
    mocks.auditCreate.mockRejectedValueOnce(new Error("audit unavailable"));
    mocks.recordUsage.mockRejectedValueOnce(new Error("usage unavailable"));

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    expect(mocks.reserve).toHaveBeenCalledExactlyOnceWith({
      isAuthenticated: true,
      jobId: draftJob.id,
      principalKey: draftJob.principalKey,
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledTimes(2);
  });

  it("returns an already admitted job when the queue is temporarily unavailable", async () => {
    const firstResponse = await POST(request(), context);
    expect(firstResponse.status).toBe(202);

    mocks.enqueue.mockRejectedValue(new Error("queue unavailable"));
    mocks.findFirst.mockResolvedValueOnce({ ...draftJob, status: "QUEUED" });
    mocks.findUnique.mockResolvedValueOnce({ ...draftJob, status: "QUEUED" });

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      job: { id: draftJob.id, status: "QUEUED", errorCode: null },
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.reserve).toHaveBeenCalledOnce();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.auditCreate).toHaveBeenCalledOnce();
  });

  it("repairs the explicit legacy publication error using the original job ID", async () => {
    const legacy = { ...draftJob, status: "QUEUED", errorCode: "QUEUE_UNAVAILABLE" };
    mocks.findFirst.mockResolvedValueOnce(legacy);
    mocks.findUnique.mockResolvedValueOnce({ ...legacy, errorCode: null });
    // pg-boss can decline a duplicate when a legacy delivery already exists.
    mocks.enqueue.mockResolvedValueOnce(null);

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(
      draftJob.id,
      { key: draftJob.principalKey, tier: "authenticated" },
    );
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: draftJob.id, status: "QUEUED", recoveryAttempt: 0, errorCode: "QUEUE_UNAVAILABLE" },
      data: { errorCode: null, errorMessage: null },
    });
    expect(mocks.reserve).not.toHaveBeenCalled();
  });

  it("leaves an existing legacy error intact if opportunistic repair fails", async () => {
    const legacy = { ...draftJob, status: "QUEUED", errorCode: "QUEUE_UNAVAILABLE" };
    mocks.findFirst.mockResolvedValueOnce(legacy);
    mocks.findUnique.mockResolvedValueOnce(legacy);
    const outage = new Error("queue unavailable");
    mocks.enqueue.mockRejectedValueOnce(outage);

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      job: { id: draftJob.id, status: "QUEUED", errorCode: "QUEUE_UNAVAILABLE" },
    });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledWith(
      outage, { tags: { pdfJobId: draftJob.id } },
    );
  });

  it("returns the queued recovery without publishing a second original delivery", async () => {
    const recovering = { ...draftJob, status: "QUEUED", recoveryAttempt: 1 };
    mocks.findFirst.mockResolvedValueOnce(recovering);
    mocks.findUnique.mockResolvedValueOnce(recovering);

    const response = await POST(request(), context);

    expect(response.status).toBe(202);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("returns the same job without republishing when two queue requests race", async () => {
    mocks.reserve.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mocks.findUnique.mockResolvedValue({ ...draftJob, status: "QUEUED" });

    const [first, second] = await Promise.all([
      POST(request(), context),
      POST(request(), context),
    ]);

    expect([first.status, second.status]).toEqual([202, 202]);
    expect(mocks.reserve).toHaveBeenCalledTimes(2);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.auditCreate).toHaveBeenCalledOnce();
    expect(mocks.recordUsage).toHaveBeenCalledOnce();
  });

  it("returns a retryable 503 when atomic admission fails to publish", async () => {
    mocks.reserve.mockRejectedValueOnce(new PdfQueueUnavailableError(new Error("queue connection lost")));

    const response = await POST(request(), context);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "PDF_QUEUE_UNAVAILABLE" } });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
  });
});
