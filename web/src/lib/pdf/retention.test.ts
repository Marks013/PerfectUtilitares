import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  artifactDeleteMany: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  deletionFindMany: vi.fn(),
  deletionDeleteMany: vi.fn(),
  deletionUpdateMany: vi.fn(),
  jobDeleteMany: vi.fn(),
  jobFindFirst: vi.fn(),
  jobFindMany: vi.fn(),
  jobUpdateMany: vi.fn(),
  removeJobFiles: vi.fn(),
  removeStorageKey: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@sentry/node", () => ({
  captureException: mocks.captureException,
  captureMessage: mocks.captureMessage,
}));

vi.mock("@/lib/pdf/storage", () => ({
  removePdfJobFiles: mocks.removeJobFiles,
  removePdfStorageKey: mocks.removeStorageKey,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    pdfArtifact: {
      deleteMany: mocks.artifactDeleteMany,
    },
    pdfFileDeletion: {
      findMany: mocks.deletionFindMany,
      deleteMany: mocks.deletionDeleteMany,
      updateMany: mocks.deletionUpdateMany,
    },
    pdfJob: {
      deleteMany: mocks.jobDeleteMany,
      findFirst: mocks.jobFindFirst,
      findMany: mocks.jobFindMany,
      updateMany: mocks.jobUpdateMany,
    },
  },
}));

import {
  cleanupCompletedPdfJobInputs,
  cleanupDeletedPdfFiles,
  cleanupExpiredPdfJobs,
} from "@/lib/pdf/retention";

describe("PDF storage cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.artifactDeleteMany.mockResolvedValue({ count: 2 });
    mocks.jobDeleteMany.mockResolvedValue({ count: 1 });
    mocks.jobUpdateMany.mockResolvedValue({ count: 1 });
    mocks.removeJobFiles.mockResolvedValue(undefined);
    mocks.removeStorageKey.mockResolvedValue(undefined);
    mocks.transaction.mockImplementation((operations: Promise<unknown>[]) =>
      Promise.all(operations),
    );
  });

  it("retries failed physical deletions while settling successful jobs in the same batch", async () => {
    const now = new Date("2026-12-02T12:00:00Z");
    const nextAttempt = new Date("2026-12-02T12:05:00Z");
    mocks.deletionFindMany.mockResolvedValueOnce([{ jobId: "locked" }, { jobId: "removable" }]);
    mocks.removeJobFiles.mockRejectedValueOnce(new Error("locked"));

    await cleanupDeletedPdfFiles(now);
    expect(mocks.deletionFindMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { availableAt: { lte: now } }, take: 100,
    }));
    expect(mocks.deletionDeleteMany).toHaveBeenCalledExactlyOnceWith({ where: { jobId: "removable" } });
    expect(mocks.deletionUpdateMany).toHaveBeenCalledExactlyOnceWith({
      where: { jobId: "locked", availableAt: { lte: now } },
      data: { availableAt: nextAttempt },
    });

    mocks.deletionFindMany.mockResolvedValueOnce([{ jobId: "locked" }]);
    await cleanupDeletedPdfFiles(nextAttempt);
    expect(mocks.removeJobFiles.mock.calls).toEqual([["locked"], ["removable"], ["locked"]]);
    expect(mocks.deletionDeleteMany).toHaveBeenLastCalledWith({ where: { jobId: "locked" } });
  });

  it("removes consumed inputs after a successful job", async () => {
    mocks.jobFindFirst.mockResolvedValue({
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
    expect(mocks.artifactDeleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["input-1", "preview-1"] },
        jobId: "job-1",
        kind: { in: ["INPUT", "PREVIEW"] },
      },
    });
    expect(mocks.jobUpdateMany).toHaveBeenCalledWith({
      where: { id: "job-1", status: "SUCCEEDED" },
      data: { inputBytes: BigInt(0) },
    });
  });

  it("keeps failed file metadata so retention can retry cleanup", async () => {
    mocks.jobFindFirst.mockResolvedValue({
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
    mocks.removeStorageKey
      .mockRejectedValueOnce(new Error("disk busy"))
      .mockResolvedValueOnce(undefined);

    await expect(cleanupCompletedPdfJobInputs("job-1")).resolves.toEqual({
      removed: 1,
    });
    expect(mocks.artifactDeleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["preview-removed"] },
        jobId: "job-1",
        kind: { in: ["INPUT", "PREVIEW"] },
      },
    });
    expect(mocks.jobUpdateMany).toHaveBeenCalledWith({
      where: { id: "job-1", status: "SUCCEEDED" },
      data: { inputBytes: BigInt(1_500) },
    });
    expect(mocks.captureException).toHaveBeenCalledOnce();
  });

  it("deletes expired files and database records permanently", async () => {
    mocks.jobFindMany.mockResolvedValue([
      { id: "job-expired", status: "SUCCEEDED" },
    ]);

    await expect(
      cleanupExpiredPdfJobs(new Date("2026-07-29T12:00:00.000Z")),
    ).resolves.toEqual({ cleaned: 1, scanned: 1 });
    expect(mocks.removeJobFiles).toHaveBeenCalledWith("job-expired");
    expect(mocks.jobDeleteMany).toHaveBeenCalledWith({
      where: { id: "job-expired", status: "EXPIRED" },
    });
  });

  it("reschedules an expired record when filesystem cleanup fails", async () => {
    const now = new Date("2026-07-29T12:00:00.000Z");
    mocks.jobFindMany.mockResolvedValue([
      { id: "job-retry", status: "EXPIRED" },
    ]);
    mocks.removeJobFiles.mockRejectedValueOnce(new Error("disk busy"));

    await expect(
      cleanupExpiredPdfJobs(now),
    ).resolves.toEqual({ cleaned: 0, scanned: 1 });

    expect(mocks.jobDeleteMany).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledOnce();
    expect(mocks.jobUpdateMany).toHaveBeenCalledWith({
      where: { id: "job-retry", status: "EXPIRED", expiresAt: { lte: now } },
      data: { expiresAt: new Date("2026-07-29T12:05:00.000Z") },
    });
  });

  it("reconciles only running jobs without activity for six hours", async () => {
    mocks.jobFindMany.mockResolvedValue([
      { id: "job-stale", status: "RUNNING" },
    ]);
    const now = new Date("2026-07-29T12:00:00.000Z");
    const staleBefore = new Date("2026-07-29T06:00:00.000Z");

    await expect(cleanupExpiredPdfJobs(now)).resolves.toEqual({
      cleaned: 1,
      scanned: 1,
    });

    expect(mocks.jobFindMany).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            expiresAt: { lte: now },
            status: { notIn: ["QUEUED", "RUNNING"] },
          },
          {
            startedAt: { lte: staleBefore },
            status: "RUNNING",
            updatedAt: { lte: staleBefore },
          },
        ],
      },
      orderBy: { expiresAt: "asc" },
      select: { id: true, status: true },
      take: 100,
    });
    expect(mocks.jobUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "job-stale",
        startedAt: { lte: staleBefore },
        status: "RUNNING",
        updatedAt: { lte: staleBefore },
      },
      data: {
        completedAt: now,
        errorCode: "PDF_JOB_STALE",
        errorMessage:
          "O processamento foi interrompido e os arquivos expiraram.",
        expiresAt: now,
        status: "EXPIRED",
      },
    });
    expect(mocks.removeJobFiles).toHaveBeenCalledWith("job-stale");
  });
});
