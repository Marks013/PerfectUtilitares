import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  captureException: vi.fn(),
  cleanupDeleted: vi.fn(),
  cleanupExpired: vi.fn(),
  cleanupEscalas: vi.fn(),
  cleanupInputs: vi.fn(),
  cleanupPresence: vi.fn(),
  cleanupVitals: vi.fn(),
  init: vi.fn(),
  processJob: vi.fn(),
  reconcile: vi.fn(),
  reminders: vi.fn(),
  rename: vi.fn(),
  retries: vi.fn(),
  work: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("@sentry/node", () => ({
  init: mocks.init,
  captureException: mocks.captureException,
}));
vi.mock("node:fs/promises", () => ({
  access: mocks.access,
  rename: mocks.rename,
  writeFile: mocks.writeFile,
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
// A recuperação de senha, a presença e outras rotinas ainda podem abrir o cliente do Prisma 7; o worker só o desconecta.
vi.mock("@/lib/prisma", () => ({ prisma: { $disconnect: vi.fn() } }));
vi.mock("@/lib/pdf/processor", () => ({ processPdfJob: mocks.processJob }));
vi.mock("@/lib/auth/password-recovery-worker", () => ({
  registerPasswordRecoveryWorker: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/pdf/queue", () => ({
  getPdfQueue: async () => ({ work: mocks.work }),
  getPdfQueueJobId: (id: string) => id,
  PDF_PROCESSING_QUEUE: "perfect-pdf-processing",
  PDF_RECOVERY_ATTEMPT: 1,
  stopPdfQueue: vi.fn(),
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
  cleanupExpiredEscalaOperations: mocks.cleanupEscalas,
}));
vi.mock("@/lib/auth/invitation-retention", () => ({
  cleanupExpiredAccountInvitations: vi.fn(),
}));
vi.mock("@/lib/seo/web-vitals-retention", () => ({
  runWebVitalsRetention: mocks.cleanupVitals,
}));
vi.mock("@/lib/presence/delivery", () => ({
  processDuePresenceReminders: mocks.reminders,
  retryDuePresenceDeliveries: mocks.retries,
}));
vi.mock("@/lib/presence/retention", () => ({
  cleanupPresenceData: mocks.cleanupPresence,
}));

const privateError = new Error("PRIVATE payload /data/private.pdf token=secret");
/** O dublê que o worker recarregado a cada teste vai importar. */
let dbFake: typeof import("@/test/db-fake").dbFake;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  ({ dbFake } = (await import("@/lib/db")) as unknown as typeof import("@/test/db-fake"));
  dbFake.reset();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-05T12:00:00Z"));
  vi.stubEnv("APP_URL", "https://example.test");
  vi.stubEnv("EVENTS_ENABLED", "false");
  vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
  for (const mock of [
    mocks.access,
    mocks.cleanupDeleted,
    mocks.cleanupExpired,
    mocks.cleanupEscalas,
    mocks.cleanupInputs,
    mocks.cleanupPresence,
    mocks.cleanupVitals,
    mocks.processJob,
    mocks.reconcile,
    mocks.reminders,
    mocks.rename,
    mocks.retries,
    mocks.work,
    mocks.writeFile,
  ])
    mock.mockResolvedValue(undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  // The imported worker must not register shutdown handlers on the test process.
  vi.spyOn(process, "once").mockReturnValue(process);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function expectLocalFailure(event: string, count = 1) {
  expect(console.error).toHaveBeenCalledTimes(count);
  for (const call of vi.mocked(console.error).mock.calls) {
    expect(call).toHaveLength(1);
    expect(JSON.parse(String(call[0]))).toEqual({
      timestamp: expect.any(String),
      level: "error",
      event,
    });
    expect(String(call[0])).not.toMatch(/PRIVATE|private\.pdf|secret|job-12345678/);
  }
  expect(mocks.captureException).toHaveBeenCalledWith(privateError, expect.any(Object));
  expect(mocks.init).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
}

describe("PDF worker local failure reporting", () => {
  it("does not announce readiness after a failed heartbeat and retries normally", async () => {
    dbFake.query.mockRejectedValueOnce(privateError);

    await import("@/workers/pdf-worker");

    expectLocalFailure("pdf_worker_heartbeat_failed");
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(mocks.rename).not.toHaveBeenCalled();
    expect(console.info).not.toHaveBeenCalledWith("[pdf-worker] pronto para processar documentos");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(dbFake.query).toHaveBeenCalledTimes(2);
    expect(mocks.rename).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledOnce();
  });

  it("limits repeated heartbeat logs without suppressing retries or Sentry reports", async () => {
    dbFake.query.mockRejectedValue(privateError);
    await import("@/workers/pdf-worker");

    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expectLocalFailure("pdf_worker_heartbeat_failed");
    expect(mocks.captureException.mock.calls.length).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(1);
    expectLocalFailure("pdf_worker_heartbeat_failed", 2);
  });

  it("reports retention failures locally and still runs the next scheduled cleanup", async () => {
    mocks.cleanupExpired.mockRejectedValueOnce(privateError);
    await import("@/workers/pdf-worker");
    await vi.advanceTimersByTimeAsync(0);

    expectLocalFailure("pdf_worker_retention_failed");
    await vi.dynamicImportSettled();
    expect(mocks.reconcile).toHaveBeenCalledOnce();
    expect(mocks.cleanupEscalas).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mocks.cleanupExpired).toHaveBeenCalledTimes(2);
    expect(mocks.reconcile).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledOnce();
  });

  it("holds the retention slot until a sibling cleanup settles after expiry fails", async () => {
    let finishRemoval = () => {};
    const removal = new Promise<void>(resolve => {
      finishRemoval = resolve;
    });
    mocks.cleanupDeleted.mockReturnValueOnce(removal);
    mocks.cleanupExpired.mockRejectedValueOnce(privateError);
    await import("@/workers/pdf-worker");
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mocks.cleanupExpired).toHaveBeenCalledOnce();
    expect(mocks.cleanupDeleted).toHaveBeenCalledOnce();
    expect(mocks.reconcile).toHaveBeenCalledOnce();

    finishRemoval();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mocks.cleanupExpired).toHaveBeenCalledTimes(2);
    expect(mocks.cleanupDeleted).toHaveBeenCalledTimes(2);
  });

  it("reports failed presence maintenance without marking its cleanup as complete", async () => {
    vi.stubEnv("EVENTS_ENABLED", "true");
    mocks.cleanupPresence.mockRejectedValueOnce(privateError);
    await import("@/workers/pdf-worker");
    await vi.advanceTimersByTimeAsync(0);

    expectLocalFailure("pdf_worker_presence_maintenance_failed");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.cleanupPresence).toHaveBeenCalledTimes(2);
    expect(mocks.reminders).toHaveBeenCalledTimes(2);
    expect(mocks.retries).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledOnce();
  });

  it("keeps a completed PDF successful when input cleanup fails and reports only the event", async () => {
    await import("@/workers/pdf-worker");
    dbFake.models.PdfJob.updateAndCount.mockResolvedValue(1);
    dbFake.models.PdfJob.first.mockResolvedValue({
      status: "SUCCEEDED",
      artifacts: [{ sha256: "abc", sizeBytes: 10n }],
    });
    mocks.cleanupInputs.mockRejectedValueOnce(privateError);
    const handleJobs = mocks.work.mock.calls[0]?.[2] as (
      jobs: { id: string; data: { jobId: string }; retryCount: number; retryLimit: number }[],
    ) => Promise<void>;

    await expect(
      handleJobs([
        {
          id: "job-12345678",
          data: { jobId: "job-12345678" },
          retryCount: 0,
          retryLimit: 2,
        },
      ]),
    ).resolves.toBeUndefined();

    expectLocalFailure("pdf_worker_input_cleanup_failed");
    expect(mocks.processJob).toHaveBeenCalledWith({ id: "job-12345678", startedAt: expect.any(Date), recoveryAttempt: 0 }, expect.any(AbortSignal));
    expect(mocks.cleanupInputs).toHaveBeenCalledWith("job-12345678");
    expect(dbFake.models.PdfJob.updateAndCount).toHaveBeenCalledOnce();
  });
});
