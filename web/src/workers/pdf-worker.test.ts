import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  access: vi.fn().mockResolvedValue(undefined),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  cleanupExpired: vi.fn().mockResolvedValue(undefined),
  cleanupDeleted: vi.fn().mockResolvedValue(undefined),
  cleanupInvitations: vi.fn().mockResolvedValue(undefined),
  cleanupVitals: vi.fn().mockResolvedValue(undefined),
  cleanupInputs: vi.fn().mockResolvedValue(undefined),
  close: vi.fn().mockResolvedValue(undefined),
  disconnect: vi.fn().mockResolvedValue(undefined),
  flush: vi.fn().mockResolvedValue(undefined),
  processJob: vi.fn(),
  registerRecovery: vi.fn().mockResolvedValue(undefined),
  reconcile: vi.fn().mockResolvedValue(undefined),
  rename: vi.fn().mockResolvedValue(undefined),
  stopQueue: vi.fn().mockResolvedValue(undefined),
  work: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@sentry/node", () => ({
  captureException: mocks.captureException,
  captureMessage: mocks.captureMessage,
  close: mocks.close,
  flush: mocks.flush,
  init: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  access: mocks.access,
  rename: mocks.rename,
  writeFile: mocks.writeFile,
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));
// A recuperação de senha, a presença e outras rotinas ainda podem abrir o cliente do Prisma 7; o worker só o desconecta.
vi.mock("@/lib/prisma", () => ({ prisma: { $disconnect: mocks.disconnect } }));

vi.mock("@/lib/pdf/processor", () => ({
  processPdfJob: mocks.processJob,
}));
vi.mock("@/lib/auth/password-recovery-worker", () => ({
  registerPasswordRecoveryWorker: mocks.registerRecovery,
}));

vi.mock("@/lib/pdf/queue", () => ({
  getPdfQueue: vi.fn().mockResolvedValue({ work: mocks.work }),
  getPdfQueueJobId: (id: string, attempt: number) => `${id}-${attempt}`,
  PDF_PROCESSING_QUEUE: "perfect-pdf-processing",
  PDF_RECOVERY_ATTEMPT: 1,
  stopPdfQueue: mocks.stopQueue,
}));

vi.mock("@/lib/pdf/interrupted-jobs", () => ({
  reconcileInterruptedPdfJobs: mocks.reconcile,
}));

vi.mock("@/lib/pdf/retention", () => ({
  cleanupCompletedPdfJobInputs: mocks.cleanupInputs,
  cleanupDeletedPdfFiles: mocks.cleanupDeleted,
  cleanupExpiredPdfJobs: mocks.cleanupExpired,
}));

vi.mock("@/lib/escalas/operational-retention", () => ({
  cleanupExpiredEscalaOperations: vi.fn(),
}));

vi.mock("@/lib/auth/invitation-retention", () => ({
  cleanupExpiredAccountInvitations: mocks.cleanupInvitations,
}));

vi.mock("@/lib/seo/web-vitals-retention", () => ({
  runWebVitalsRetention: mocks.cleanupVitals,
}));

import { dbFake } from "@/test/db-fake";

const { PdfJob: jobs } = dbFake.models;

type QueueJob = {
  id: string;
  data: { jobId: string; recoveryAttempt?: number };
  retryCount: number;
  retryLimit: number;
  priority?: number;
  expireInSeconds?: number;
  signal?: AbortSignal;
};

let handleJobs: (jobs: QueueJob[]) => Promise<void>;
let handleOfficeJobs: typeof handleJobs;
let workRegistrations: typeof mocks.work.mock.calls;
let recoveryReadyBeforeHeartbeat = false;
let shutdownHandlers = new Map<string | symbol, () => void>();
let startupCleanup: { files: number; invitations: number; vitals: number };

beforeAll(async () => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.stubEnv("PDF_WORKER_CONCURRENCY", "4");
  // O worker importado não pode registrar handlers de encerramento no processo do teste.
  const once = vi.spyOn(process, "once").mockReturnValue(process);
  try {
    await import("@/workers/pdf-worker");
  } finally {
    vi.unstubAllEnvs();
  }
  shutdownHandlers = new Map(once.mock.calls.map(([signal, handler]) => [signal, handler as () => void]));
  once.mockRestore();
  workRegistrations = [...mocks.work.mock.calls];
  handleJobs = workRegistrations.find(([, options]) => options.maxPriority === 0)?.[2] ?? workRegistrations[0]?.[2];
  handleOfficeJobs = workRegistrations.find(([, options]) => options.maxPriority === undefined)?.[2];
  recoveryReadyBeforeHeartbeat =
    mocks.registerRecovery.mock.calls.length === 1 &&
    mocks.registerRecovery.mock.calls[0]?.[0]?.work === mocks.work &&
    mocks.registerRecovery.mock.invocationCallOrder[0] < mocks.writeFile.mock.invocationCallOrder[0];
  await vi.waitFor(() => {
    expect(mocks.cleanupDeleted).toHaveBeenCalled();
    expect(mocks.cleanupInvitations).toHaveBeenCalled();
    expect(mocks.cleanupVitals).toHaveBeenCalled();
  });
  startupCleanup = {
    files: mocks.cleanupDeleted.mock.calls.length,
    invitations: mocks.cleanupInvitations.mock.calls.length,
    vitals: mocks.cleanupVitals.mock.calls.length,
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  mocks.processJob.mockResolvedValue(undefined);
});

const queueJob = (retryCount = 0, recoveryAttempt = 0): QueueJob => ({
  id: `job-12345678-${recoveryAttempt}`,
  data: { jobId: "job-12345678", recoveryAttempt },
  retryCount,
  retryLimit: 2,
});

describe("PDF worker idempotency", () => {
  it("runs file, invitation, and Web Vitals cleanup at startup without dashboard traffic", () => {
    expect(startupCleanup).toEqual({ files: 1, invitations: 1, vitals: 1 });
  });

  it("registers recovery on the shared queue before publishing readiness", () => {
    expect(recoveryReadyBeforeHeartbeat).toBe(true);
  });

  it("does not acknowledge a redelivery while the persisted job is still running", async () => {
    jobs.updateAndCount.mockResolvedValueOnce(0);
    jobs.first.mockResolvedValueOnce({ status: "RUNNING" });
    await expect(handleJobs([queueJob(1)])).rejects.toThrow("PDF_PROCESSING_ALREADY_RUNNING");
    expect(mocks.processJob).not.toHaveBeenCalled();
    expect(mocks.cleanupInputs).not.toHaveBeenCalled();
  });

  it.each([
    "PDF_OFFICE_PAGE_LIMIT",
    "PDF_IMAGE_TOO_LARGE",
    "PDF_OFFICE_OCR_NO_TEXT",
    "INVALID_PDF",
    "INVALID_IMAGE_OPTIONS",
    "PDF_PAGE_NOT_FOUND",
    "PDF_OPEN_FAILED",
    "PDF_TOOL_UNAVAILABLE",
    "PDF_RENDERER_UNAVAILABLE",
    "PDF_ANALYZER_UNAVAILABLE",
    "PDF_WORKER_VERSION_MISMATCH",
    "PDF_SEMANTIC_INTEGRITY_FAILED",
    "OFFICE_TOOL_UNAVAILABLE",
    "OPERATION_NOT_READY",
    "PDF_STRUCTURAL_INTEGRITY_FAILED",
    "PDF_VISUAL_INTEGRITY_FAILED",
  ])("keeps %s terminal without repeating an unchanged conversion", async code => {
    jobs.updateAndCount.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    mocks.processJob.mockRejectedValueOnce(Object.assign(new Error("Confira o PDF."), { code }));

    await expect(handleJobs([queueJob()])).resolves.toBeUndefined();
    expect(mocks.processJob).toHaveBeenCalledOnce();

    expect(jobs.updateAndCount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED", errorCode: code, errorMessage: expect.any(String), completedAt: expect.any(Date) }),
      }),
    );
    expect(jobs.updateAndCount.mock.calls[1]?.[0].data.errorMessage).not.toBe("Confira o PDF.");
    expect(mocks.cleanupInputs).not.toHaveBeenCalled();
  });

  it.each([0, 2])("preserves transient timeout codes and retry policy at attempt %i", async retryCount => {
    jobs.updateAndCount.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    const error = Object.assign(new Error("Converter temporarily unavailable"), { code: "PDF_COMPRESSION_TIMEOUT" });
    mocks.processJob.mockRejectedValueOnce(error);

    await expect(handleJobs([queueJob(retryCount)])).rejects.toThrow(/excedeu o tempo/i);
    expect(mocks.processJob).toHaveBeenCalledOnce();

    expect(jobs.updateAndCount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: retryCount < 2 ? "QUEUED" : "FAILED",
          errorCode: "PDF_COMPRESSION_TIMEOUT",
          completedAt: retryCount < 2 ? null : expect.any(Date),
        }),
      }),
    );
  });

  it("completes the next delivery after one transient processing failure", async () => {
    const error = Object.assign(new Error("temporary resource pressure /private/client.pdf"), { code: "EAGAIN" });
    jobs.updateAndCount.mockResolvedValue(1);
    mocks.processJob.mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);
    jobs.first.mockResolvedValueOnce({
      artifacts: [{ sha256: "valid", sizeBytes: 10n }],
      status: "SUCCEEDED",
    });
    await expect(handleJobs([queueJob()])).rejects.toThrow(/referência job-12345678/);
    expect(jobs.updateAndCount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "QUEUED", errorCode: "PDF_PROCESSING_FAILED" }),
      }),
    );
    expect(JSON.stringify(mocks.captureMessage.mock.calls)).not.toContain("/private/client.pdf");
    expect(mocks.captureMessage).toHaveBeenCalledWith(
      "PDF_PROCESSING_FAILED",
      expect.objectContaining({
        tags: expect.objectContaining({ pdfNativeFailureCode: "EAGAIN" }),
      }),
    );
    expect(JSON.stringify(jobs.updateAndCount.mock.calls)).not.toContain("/private/client.pdf");
    await expect(handleJobs([queueJob(1)])).resolves.toBeUndefined();
    expect(mocks.processJob).toHaveBeenCalledTimes(2);
    expect(mocks.cleanupInputs).toHaveBeenCalledExactlyOnceWith("job-12345678");
  });

  it("ignores a duplicate delivery after the job left QUEUED", async () => {
    jobs.updateAndCount.mockResolvedValueOnce(0);
    await handleJobs([queueJob()]);

    expect(jobs.updateAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job-12345678", status: "QUEUED", recoveryAttempt: 0 },
      }),
    );
    expect(mocks.processJob).not.toHaveBeenCalled();
    expect(mocks.cleanupInputs).not.toHaveBeenCalled();
  });

  it("claims and completes one queued delivery", async () => {
    jobs.updateAndCount.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    jobs.first.mockResolvedValueOnce({
      artifacts: [{ sha256: "abc", sizeBytes: 10n }],
      status: "SUCCEEDED",
    });

    await handleJobs([queueJob()]);

    expect(jobs.first).toHaveBeenCalledWith({
      where: { id: "job-12345678", recoveryAttempt: 0, startedAt: expect.any(Date) },
      select: { status: true, artifacts: { where: { kind: "OUTPUT" }, select: { sha256: true, sizeBytes: true } } },
    });
    expect(mocks.processJob).toHaveBeenCalledExactlyOnceWith({ id: "job-12345678", startedAt: expect.any(Date), recoveryAttempt: 0 }, expect.any(AbortSignal));
    expect(mocks.cleanupInputs).toHaveBeenCalledWith("job-12345678");
  });

  it("does not let the original delivery claim a recovered job", async () => {
    jobs.updateAndCount.mockResolvedValueOnce(0);
    jobs.first.mockResolvedValueOnce(null);
    await handleJobs([queueJob()]);
    expect(jobs.updateAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "job-12345678", status: "QUEUED", recoveryAttempt: 0 },
      }),
    );
    expect(mocks.processJob).not.toHaveBeenCalled();
    expect(mocks.cleanupInputs).not.toHaveBeenCalled();
  });

  it("processes the distinct recovery delivery once under its own generation", async () => {
    jobs.updateAndCount.mockResolvedValueOnce(1);
    jobs.first.mockResolvedValueOnce({
      status: "SUCCEEDED",
      artifacts: [{ sha256: "valid", sizeBytes: 10n }],
    });
    await handleJobs([{ ...queueJob(0, 1), retryLimit: 0 }]);
    expect(mocks.processJob).toHaveBeenCalledExactlyOnceWith({ id: "job-12345678", startedAt: expect.any(Date), recoveryAttempt: 1 }, expect.any(AbortSignal));
    expect(mocks.cleanupInputs).toHaveBeenCalledOnce();
  });

  it("rejects a mismatched generation before claiming the job", async () => {
    await handleJobs([{ ...queueJob(0, 1), id: "job-12345678-0" }]);
    expect(jobs.updateAndCount).not.toHaveBeenCalled();
    expect(mocks.processJob).not.toHaveBeenCalled();
  });

  it("never overwrites a valid terminal success after a processing error", async () => {
    jobs.updateAndCount.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    mocks.processJob.mockRejectedValueOnce(new Error("duplicate delivery"));

    await expect(handleJobs([queueJob(2)])).rejects.toThrow(/referência job-12345678/);

    expect(jobs.updateAndCount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          id: "job-12345678",
          status: "RUNNING",
          startedAt: expect.any(Date),
          recoveryAttempt: 0,
        },
      }),
    );
  });

  it.each([{}, { priority: 1, expireInSeconds: 2_400 }])("does not let an expired callback requeue the application job (%o)", async delivery => {
    const controller = new AbortController();
    const error = new Error("queue delivery expired");
    jobs.updateAndCount.mockResolvedValueOnce(1);
    mocks.processJob.mockImplementationOnce(async () => {
      controller.abort(error);
      throw error;
    });
    await expect(handleJobs([{ ...queueJob(), ...delivery, signal: controller.signal }])).rejects.toThrow("PDF_PROCESSING_INTERRUPTED");
    expect(jobs.updateAndCount).toHaveBeenCalledOnce();
    expect(mocks.cleanupInputs).not.toHaveBeenCalled();
  });

  it("marks a success with missing output as failed", async () => {
    jobs.updateAndCount.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    jobs.first.mockResolvedValueOnce({ artifacts: [], status: "SUCCEEDED" });

    await expect(handleJobs([queueJob(2)])).rejects.toThrow("não gerou um arquivo válido");

    expect(jobs.updateAndCount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          id: "job-12345678",
          status: "SUCCEEDED",
          startedAt: expect.any(Date),
          recoveryAttempt: 0,
        },
      }),
    );
  });
});

describe("Office batch deadlines", () => {
  const startedAt = new Date("2026-12-02T12:00:00Z");
  const failedAt = new Date("2026-12-02T12:21:00Z");
  const activeExpiry = new Date("2026-12-02T13:10:00Z");
  const officeJob = (retryCount = 0): QueueJob => ({
    ...queueJob(retryCount),
    priority: 1,
    expireInSeconds: 2_400,
  });

  it("reserves one Office-capable slot without increasing configured concurrency", () => {
    expect(workRegistrations).toHaveLength(2);
    expect(workRegistrations).toEqual(
      expect.arrayContaining([
        ["perfect-pdf-processing", expect.objectContaining({ maxPriority: 0, localConcurrency: 3 }), handleJobs],
        [
          "perfect-pdf-processing",
          expect.objectContaining({
            priority: true,
            localConcurrency: 1,
            includeMetadata: true,
          }),
          handleOfficeJobs,
        ],
      ]),
    );
    const [, flexibleOptions] = workRegistrations.find(([, options]) => options.maxPriority === undefined) ?? [];
    expect(flexibleOptions).toBeDefined();
    expect(flexibleOptions).not.toHaveProperty("minPriority");
  });

  it("keeps a long Office job recoverable through its budget plus 30 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(startedAt);
      jobs.updateAndCount.mockResolvedValueOnce(1);
      jobs.first.mockResolvedValueOnce(null);

      await handleOfficeJobs([officeJob()]);

      expect(jobs.updateAndCount).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "job-12345678",
            status: "QUEUED",
            recoveryAttempt: 0,
            operation: { in: ["WORD_TO_PDF", "EXCEL_TO_PDF"] },
          }),
          data: expect.objectContaining({ status: "RUNNING", startedAt, expiresAt: activeExpiry }),
        }),
      );
      expect(mocks.processJob).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { priority: 0, expireInSeconds: 2_400 },
    { priority: 1, expireInSeconds: 2_401 },
  ])("starts the standard recovery window without qualifying Office metadata (%o)", async metadata => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Delivery starts well after the original draft's 30-minute expiry.
      vi.setSystemTime(new Date("2026-12-02T13:00:00Z"));
      jobs.updateAndCount.mockResolvedValueOnce(1);
      jobs.first.mockResolvedValueOnce(null);

      await handleOfficeJobs([{ ...queueJob(), ...metadata }]);

      expect(jobs.updateAndCount.mock.calls[0]?.[0].data).toMatchObject({
        status: "RUNNING",
        expiresAt: new Date("2026-12-02T13:50:00Z"),
      });
      expect(jobs.updateAndCount.mock.calls[0]?.[0].where).not.toHaveProperty("operation");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a slow Office batch before queue expiry without retrying it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(startedAt);
    const queueController = new AbortController();
    let finishProcessing: ((reason: unknown) => void) | undefined;
    jobs.updateAndCount.mockResolvedValue(1);
    jobs.first.mockResolvedValue({ id: "job-12345678" });
    mocks.processJob.mockImplementationOnce(async (_attempt, signal: AbortSignal) => {
      signal.throwIfAborted();
      return new Promise<never>((_resolve, reject) => {
        finishProcessing = reject;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const processing = handleOfficeJobs([{ ...officeJob(), signal: queueController.signal }]);
    const settled = processing.catch(() => undefined);
    try {
      await vi.advanceTimersByTimeAsync(39 * 60_000 - 1);
      const signal = mocks.processJob.mock.calls[0]?.[1] as AbortSignal;
      expect(signal.aborted).toBe(false);
      expect(jobs.updateAndCount).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);

      expect(signal.aborted).toBe(true);
      expect(queueController.signal.aborted).toBe(false);
      await expect(processing).resolves.toBeUndefined();
      expect(jobs.updateAndCount).toHaveBeenCalledTimes(2);
      expect(jobs.updateAndCount).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: "RUNNING" }),
          data: expect.objectContaining({
            status: "FAILED",
            errorCode: "OFFICE_BATCH_TIMEOUT",
            errorMessage: expect.stringMatching(/divid/i),
            completedAt: new Date("2026-12-02T12:39:00Z"),
            expiresAt: new Date("2026-12-02T12:49:00Z"),
          }),
        }),
      );
      expect(mocks.cleanupInputs).not.toHaveBeenCalled();
    } finally {
      queueController.abort();
      finishProcessing?.(queueController.signal.reason);
      await settled;
      vi.useRealTimers();
    }
  });

  it.each([0, 2])("keeps active retention on retry and restores the normal TTL on terminal failure at attempt %i", async retryCount => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(startedAt);
      const error = Object.assign(new Error("Office timeout"), { code: "OFFICE_CONVERSION_TIMEOUT" });
      jobs.updateAndCount.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
      mocks.processJob.mockImplementationOnce(async () => {
        vi.setSystemTime(failedAt);
        throw error;
      });

      await expect(handleOfficeJobs([officeJob(retryCount)])).rejects.toThrow(/excedeu o tempo/i);

      const update = jobs.updateAndCount.mock.calls[1]?.[0].data;
      if (retryCount < 2) {
        expect(update).toMatchObject({ status: "QUEUED", completedAt: null });
        expect(update).not.toHaveProperty("expiresAt");
      } else {
        expect(update).toMatchObject({
          status: "FAILED",
          completedAt: failedAt,
          expiresAt: new Date("2026-12-02T12:31:00Z"),
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

// Por último: o encerramento desliga os temporizadores do worker importado.
describe("PDF worker shutdown", () => {
  it("stops the queue and closes both database clients before exiting on SIGTERM", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      expect([...shutdownHandlers.keys()]).toEqual(["SIGINT", "SIGTERM"]);
      shutdownHandlers.get("SIGTERM")?.();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      const order = [mocks.stopQueue, dbFake.close, mocks.disconnect, mocks.close, exit].map(mock => mock.mock.invocationCallOrder[0]);
      expect(order).toEqual([...order].sort((left, right) => Number(left) - Number(right)));
      expect(order).not.toContain(undefined);
    } finally {
      exit.mockRestore();
    }
  });
});
