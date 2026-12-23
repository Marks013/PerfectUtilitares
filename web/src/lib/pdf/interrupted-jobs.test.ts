import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findJobs: vi.fn(),
  send: vi.fn(),
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/pdf/queue", () => ({
  getPdfQueueJobId: (id: string, attempt: number) => `delivery-${id}-${attempt}`,
  PDF_PROCESSING_QUEUE: "perfect-pdf-processing",
  PDF_RECOVERY_ATTEMPT: 1,
}));

import { dbFake } from "@/test/db-fake";
import { reconcileInterruptedPdfJobs } from "./interrupted-jobs";

const jobs = dbFake.models.PdfJob;
/** Escritas separadas pelo lado da transação: recuperação dentro, encerramento fora. */
const writes = (inTransaction: boolean) =>
  dbFake.calls.filter(call => call.terminal === "updateAndCount" && call.inTransaction === inTransaction).map(call => call.args);

const now = new Date("2026-11-05T18:00:00Z");
const older = new Date("2026-11-05T17:55:00Z");
const snapshot = { id: "job-1", status: "RUNNING", updatedAt: older, recoveryAttempt: 0 };
const row = {
  ...snapshot,
  expiresAt: new Date("2026-11-05T18:10:00Z"),
  operation: "COMPRESS",
  principalKey: "principal-key",
  artifacts: [{ id: "input-1" }],
};
const failedDelivery = {
  state: "failed",
  completedOn: older,
  data: { jobId: row.id },
  groupId: row.principalKey,
  groupTier: "authenticated",
};
const queue = { findJobs: mocks.findJobs, send: mocks.send };
const run = () => reconcileInterruptedPdfJobs(queue, undefined, now);

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  jobs.all.mockResolvedValue([row]);
  mocks.findJobs.mockResolvedValue([failedDelivery]);
  jobs.updateAndCount.mockResolvedValue(1);
  mocks.send.mockResolvedValue("delivery-job-1-1");
});

describe("reconcileInterruptedPdfJobs", () => {
  it("atomically reserves one recovery and sends it under a different delivery ID", async () => {
    await run();

    expect(mocks.findJobs).toHaveBeenCalledWith("perfect-pdf-processing", { id: "delivery-job-1-0" });
    expect(writes(true)).toEqual([expect.anything()]);
    expect(jobs.updateAndCount).toHaveBeenCalledExactlyOnceWith({
      where: { ...snapshot, expiresAt: { gt: now } },
      data: {
        status: "QUEUED",
        recoveryAttempt: 1,
        startedAt: null,
        completedAt: null,
        errorCode: null,
        errorMessage: null,
        progress: 0,
        expiresAt: new Date("2026-11-05T18:50:00Z"),
      },
    });
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      "perfect-pdf-processing",
      { jobId: "job-1", recoveryAttempt: 1 },
      {
        id: "delivery-job-1-1",
        retryLimit: 0,
        retentionSeconds: 3_000,
        group: { id: row.principalKey, tier: "authenticated" },
        db: { executeSql: expect.any(Function) },
      },
    );
    expect(writes(false)).toEqual([]);
  });

  it("never publishes when another reconciler or completion changed the job", async () => {
    jobs.updateAndCount.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    await Promise.all([run(), run()]);
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(writes(false)).toEqual([]);
  });

  it("recovers a long Office batch once with the same deadline and principal", async () => {
    const admitted = { ...row, operation: "WORD_TO_PDF", expiresAt: new Date("2026-11-05T18:26:00Z") };
    jobs.all.mockResolvedValue([admitted]);
    mocks.findJobs.mockResolvedValueOnce([{ ...failedDelivery, priority: 1, expireInSeconds: 2_400 }]);

    await run();

    expect(jobs.updateAndCount).toHaveBeenCalledExactlyOnceWith({
      where: { ...snapshot, expiresAt: { gt: now } },
      data: expect.objectContaining({ status: "QUEUED", recoveryAttempt: 1, expiresAt: new Date("2026-11-05T19:10:00Z") }),
    });
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      "perfect-pdf-processing",
      { jobId: row.id, recoveryAttempt: 1 },
      expect.objectContaining({
        priority: 1,
        expireInSeconds: 2_400,
        retryLimit: 0,
        retentionSeconds: 4_200,
        group: { id: row.principalKey, tier: "authenticated" },
      }),
    );
  });

  it("keeps a terminal Office interruption visible for the ordinary result window", async () => {
    jobs.all.mockResolvedValue([{ ...row, operation: "EXCEL_TO_PDF", recoveryAttempt: 1, expiresAt: older }]);
    mocks.findJobs.mockResolvedValueOnce([{ ...failedDelivery, priority: 1, expireInSeconds: 2_400 }]);

    await run();

    expect(mocks.send).not.toHaveBeenCalled();
    expect(writes(false)).toHaveLength(1);
    expect(jobs.updateAndCount).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED", expiresAt: new Date("2026-11-05T18:10:00Z") }),
      }),
    );
  });

  it("rejects the transaction if the recovery delivery was not created", async () => {
    mocks.send.mockResolvedValue(null);
    await expect(run()).rejects.toThrow("PDF_RECOVERY_NOT_ENQUEUED");
    expect(writes(false)).toEqual([]);
  });

  it.each(["cancelled", "completed"])("closes %s deliveries without recovery", async state => {
    mocks.findJobs.mockResolvedValue([{ ...failedDelivery, state }]);
    await run();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(jobs.updateAndCount).toHaveBeenCalledExactlyOnceWith({
      where: snapshot,
      data: expect.objectContaining({
        status: "FAILED",
        errorCode: "PDF_PROCESSING_INTERRUPTED",
        completedAt: now,
      }),
    });
  });

  it.each([{ recoveryAttempt: 1 }, { expiresAt: older }, { artifacts: [] }, { status: "QUEUED" }])("does not recover an ineligible job %o", async override => {
    jobs.all.mockResolvedValue([{ ...row, ...override }]);
    await run();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(writes(false)).toHaveLength(1);
  });

  it.each(["active", "retry", "created"])("keeps a delivery in state %s", async state => {
    mocks.findJobs.mockResolvedValue([{ ...failedDelivery, state }]);
    await run();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(jobs.updateAndCount).not.toHaveBeenCalled();
  });

  it("allows recent settlement and queue publication to finish", async () => {
    mocks.findJobs.mockResolvedValueOnce([{ ...failedDelivery, completedOn: now }]).mockResolvedValueOnce([]);
    await run();
    await run();
    expect(jobs.updateAndCount).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("closes a legacy stranded queued job after the settlement grace, before file expiry", async () => {
    const abandoned = { ...snapshot, status: "QUEUED", updatedAt: new Date(now.getTime() - 5 * 60_000) };
    jobs.all.mockResolvedValue([{ ...row, ...abandoned }]);
    mocks.findJobs.mockResolvedValue([]);
    await run();
    expect(jobs.updateAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: abandoned,
        data: expect.objectContaining({ status: "FAILED", errorCode: "PDF_PROCESSING_INTERRUPTED" }),
      }),
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("bounds the scan and advances beyond healthy queued jobs", async () => {
    jobs.all.mockResolvedValue(Array.from({ length: 50 }, (_, i) => ({ ...row, id: String(i) })));
    mocks.findJobs.mockResolvedValue([{ state: "retry" }]);
    await expect(reconcileInterruptedPdfJobs(queue, "cursor", now)).resolves.toBe("49");
    expect(jobs.all).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 50,
        orderBy: { id: "asc" },
        where: {
          status: { in: ["QUEUED", "RUNNING"] },
          updatedAt: { lte: new Date("2026-11-05T17:58:00Z") },
          id: { gt: "cursor" },
        },
        select: expect.objectContaining({ artifacts: { where: { kind: "INPUT" }, select: { id: true }, take: 1 } }),
      }),
    );
  });

  it("does not infer a missing delivery from a database error", async () => {
    const error = new Error("queue unavailable");
    mocks.findJobs.mockRejectedValue(error);
    await expect(run()).rejects.toBe(error);
    expect(jobs.updateAndCount).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
