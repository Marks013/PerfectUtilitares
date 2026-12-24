import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  removeJobFiles: vi.fn(),
  removeStorageKey: vi.fn(),
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@sentry/node", () => ({
  captureException: mocks.captureException,
  captureMessage: mocks.captureMessage,
}));

vi.mock("@/lib/pdf/storage", () => ({
  removePdfJobFiles: mocks.removeJobFiles,
  removePdfStorageKey: mocks.removeStorageKey,
}));

import { cleanupCompletedPdfJobInputs, cleanupDeletedPdfFiles, cleanupExpiredPdfJobs } from "@/lib/pdf/retention";
import { and, dbFake, or } from "@/test/db-fake";

const { PdfArtifact: artifacts, PdfFileDeletion: deletions, PdfJob: jobs } = dbFake.models;

describe("PDF storage cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    artifacts.deleteAndCount.mockResolvedValue(2);
    jobs.deleteAndCount.mockResolvedValue(1);
    jobs.updateAndCount.mockResolvedValue(1);
    mocks.removeJobFiles.mockResolvedValue(undefined);
    mocks.removeStorageKey.mockResolvedValue(undefined);
  });

  it("retries failed physical deletions while settling successful jobs in the same batch", async () => {
    const now = new Date("2026-12-02T12:00:00Z");
    const nextAttempt = new Date("2026-12-02T12:05:00Z");
    deletions.all.mockResolvedValueOnce([{ jobId: "locked" }, { jobId: "removable" }]);
    mocks.removeJobFiles.mockRejectedValueOnce(new Error("locked"));

    await cleanupDeletedPdfFiles(now);
    expect(deletions.all).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { availableAt: { lte: now } },
        orderBy: [{ availableAt: "asc" }, { jobId: "asc" }],
        take: 100,
      }),
    );
    expect(deletions.deleteAndCount).toHaveBeenCalledExactlyOnceWith({ where: { jobId: "removable" } });
    expect(deletions.updateAndCount).toHaveBeenCalledExactlyOnceWith({
      where: { jobId: "locked", availableAt: { lte: now } },
      data: { availableAt: nextAttempt },
    });

    deletions.all.mockResolvedValueOnce([{ jobId: "locked" }]);
    await cleanupDeletedPdfFiles(nextAttempt);
    expect(mocks.removeJobFiles.mock.calls).toEqual([["locked"], ["removable"], ["locked"]]);
    expect(deletions.deleteAndCount).toHaveBeenLastCalledWith({ where: { jobId: "locked" } });
  });

  it("removes consumed inputs after a successful job", async () => {
    jobs.first.mockResolvedValue({
      artifacts: [
        {
          id: "input-1",
          kind: "INPUT",
          storageKey: "job/input/one.pdf",
          sizeBytes: BigInt(1_000),
        },
        {
          id: "preview-1",
          kind: "PREVIEW",
          storageKey: "job/preview/one.png",
          sizeBytes: BigInt(200),
        },
      ],
    });

    await expect(cleanupCompletedPdfJobInputs("job-1")).resolves.toEqual({
      removed: 2,
    });
    expect(mocks.removeStorageKey).toHaveBeenCalledTimes(2);
    expect(artifacts.deleteAndCount).toHaveBeenCalledWith({
      where: {
        id: { in: ["input-1", "preview-1"] },
        jobId: "job-1",
        kind: { in: ["INPUT", "PREVIEW"] },
      },
    });
    expect(jobs.updateAndCount).toHaveBeenCalledWith({
      where: { id: "job-1", status: "SUCCEEDED" },
      data: { inputBytes: BigInt(0) },
    });
    expect(dbFake.calls.filter(call => call.inTransaction).map(call => call.terminal)).toEqual(["deleteAndCount", "updateAndCount"]);
  });

  it("keeps failed file metadata so retention can retry cleanup", async () => {
    jobs.first.mockResolvedValue({
      artifacts: [
        {
          id: "input-failed",
          kind: "INPUT",
          storageKey: "job/input/failed.pdf",
          sizeBytes: BigInt(1_500),
        },
        {
          id: "preview-removed",
          kind: "PREVIEW",
          storageKey: "job/preview/removed.png",
          sizeBytes: BigInt(300),
        },
      ],
    });
    mocks.removeStorageKey.mockRejectedValueOnce(new Error("disk busy")).mockResolvedValueOnce(undefined);

    await expect(cleanupCompletedPdfJobInputs("job-1")).resolves.toEqual({
      removed: 1,
    });
    expect(artifacts.deleteAndCount).toHaveBeenCalledWith({
      where: {
        id: { in: ["preview-removed"] },
        jobId: "job-1",
        kind: { in: ["INPUT", "PREVIEW"] },
      },
    });
    expect(jobs.updateAndCount).toHaveBeenCalledWith({
      where: { id: "job-1", status: "SUCCEEDED" },
      data: { inputBytes: BigInt(1_500) },
    });
    expect(mocks.captureException).toHaveBeenCalledOnce();
  });

  it("deletes expired files and database records permanently", async () => {
    jobs.all.mockResolvedValue([{ id: "job-expired", status: "SUCCEEDED" }]);

    await expect(cleanupExpiredPdfJobs(new Date("2026-07-29T12:00:00.000Z"))).resolves.toEqual({ cleaned: 1, scanned: 1 });
    expect(mocks.removeJobFiles).toHaveBeenCalledWith("job-expired");
    expect(jobs.deleteAndCount).toHaveBeenCalledWith({
      where: { id: "job-expired", status: "EXPIRED" },
    });
  });

  it("reschedules an expired record when filesystem cleanup fails", async () => {
    const now = new Date("2026-07-29T12:00:00.000Z");
    jobs.all.mockResolvedValue([{ id: "job-retry", status: "EXPIRED" }]);
    mocks.removeJobFiles.mockRejectedValueOnce(new Error("disk busy"));

    await expect(cleanupExpiredPdfJobs(now)).resolves.toEqual({ cleaned: 0, scanned: 1 });

    expect(jobs.deleteAndCount).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledOnce();
    expect(jobs.updateAndCount).toHaveBeenCalledWith({
      where: { id: "job-retry", status: "EXPIRED", expiresAt: { lte: now } },
      data: { expiresAt: new Date("2026-07-29T12:05:00.000Z") },
    });
  });

  it("reconciles only running jobs without activity for six hours", async () => {
    jobs.all.mockResolvedValue([{ id: "job-stale", status: "RUNNING" }]);
    const now = new Date("2026-07-29T12:00:00.000Z");
    const staleBefore = new Date("2026-07-29T06:00:00.000Z");

    await expect(cleanupExpiredPdfJobs(now)).resolves.toEqual({
      cleaned: 1,
      scanned: 1,
    });

    expect(jobs.all).toHaveBeenCalledWith({
      where: or(
        and({ expiresAt: { lte: now } }, { status: { notIn: ["QUEUED", "RUNNING"] } }),
        and({ startedAt: { lte: staleBefore } }, { status: "RUNNING" }, { updatedAt: { lte: staleBefore } }),
      ),
      orderBy: { expiresAt: "asc" },
      select: { id: true, status: true },
      take: 100,
    });
    expect(jobs.updateAndCount).toHaveBeenCalledWith({
      where: {
        id: "job-stale",
        startedAt: { lte: staleBefore },
        status: "RUNNING",
        updatedAt: { lte: staleBefore },
      },
      data: {
        completedAt: now,
        errorCode: "PDF_JOB_STALE",
        errorMessage: "O processamento foi interrompido e os arquivos expiraram.",
        expiresAt: now,
        status: "EXPIRED",
      },
    });
    expect(mocks.removeJobFiles).toHaveBeenCalledWith("job-stale");
  });
});
