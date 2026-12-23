import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPdfDraftWithCapacity, PdfPublicCapacityError, reservePdfJobForQueue } from "@/lib/pdf/capacity";
import { ResourceCapacityError } from "@/lib/system/resource-capacity";

const mocks = vi.hoisted(() => {
  const tx = {
    $queryRaw: vi.fn(),
    pdfJob: {
      aggregate: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
  };
  return {
    assertResourceCapacity: vi.fn(),
    prisma: {
      $transaction: vi.fn(async (callback: (value: typeof tx) => unknown) => callback(tx)),
      pdfJob: { findUnique: vi.fn() },
    },
    tx,
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/system/resource-capacity", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/system/resource-capacity")>();
  return { ...original, assertResourceCapacity: mocks.assertResourceCapacity };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tx.$queryRaw.mockResolvedValue([{ pg_advisory_xact_lock: null }]);
});

const draftRequest = {
  expiresAt: new Date("2026-08-01T12:00:00Z"),
  isAuthenticated: false,
  operation: "COMPRESS" as const,
  ownerSessionHash: "owner-hash",
  principalKey: `ip:${"a".repeat(64)}`,
  tenantId: null,
  userId: null,
};

describe("createPdfDraftWithCapacity", () => {
  it("serializes and rejects a third open public job", async () => {
    mocks.tx.pdfJob.count.mockResolvedValue(2);

    await expect(createPdfDraftWithCapacity(draftRequest)).rejects.toBeInstanceOf(PdfPublicCapacityError);
    expect(mocks.tx.pdfJob.create).not.toHaveBeenCalled();
    expect(mocks.tx.pdfJob.count).toHaveBeenCalledWith({
      where: {
        principalKey: draftRequest.principalKey,
        OR: [{ status: "DRAFT", expiresAt: { gt: expect.any(Date) } }, { status: { in: ["QUEUED", "RUNNING"] } }],
      },
    });
    expect(mocks.tx.$queryRaw.mock.calls[0]?.[1]).toBe(`pdf:principal:${draftRequest.principalKey}`);
  });

  it("does not apply the public quota to an authenticated principal", async () => {
    const created = { id: "job-1" };
    mocks.tx.pdfJob.create.mockResolvedValue(created);

    await expect(
      createPdfDraftWithCapacity({
        ...draftRequest,
        isAuthenticated: true,
        ownerSessionHash: null,
        principalKey: `user:${"b".repeat(64)}`,
        userId: "user-1",
      }),
    ).resolves.toBe(created);
    expect(mocks.tx.pdfJob.count).not.toHaveBeenCalled();
  });
});

describe("reservePdfJobForQueue", () => {
  const publish = vi.fn<(tx: unknown, operation: string) => Promise<void>>();
  it("locks global, principal and job before claiming capacity", async () => {
    mocks.prisma.pdfJob.findUnique.mockResolvedValue({
      inputBytes: 1024n,
      operation: "COMPRESS",
    });
    mocks.tx.pdfJob.findUnique.mockResolvedValue({
      inputBytes: 1024n,
      operation: "COMPRESS",
      status: "DRAFT",
    });
    mocks.tx.pdfJob.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    mocks.tx.pdfJob.aggregate.mockResolvedValue({ _sum: { inputBytes: 0n } });
    mocks.tx.pdfJob.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      reservePdfJobForQueue(
        {
          isAuthenticated: false,
          jobId: "job-1",
          principalKey: draftRequest.principalKey,
        },
        publish,
      ),
    ).resolves.toBe(true);

    expect(mocks.tx.$queryRaw.mock.calls.map(call => call[1])).toEqual(["pdf:admission:global", `pdf:principal:${draftRequest.principalKey}`, "pdf:job:job-1"]);
    expect(mocks.tx.pdfJob.updateMany).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith(mocks.tx, "COMPRESS");
    expect(publish.mock.invocationCallOrder.at(-1)).toBeGreaterThan(mocks.tx.pdfJob.updateMany.mock.invocationCallOrder[0] ?? 0);
    expect(mocks.tx.pdfJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "job-1",
          status: "DRAFT",
          expiresAt: { gt: expect.any(Date) },
        },
      }),
    );
    const claim = mocks.tx.pdfJob.updateMany.mock.calls[0]?.[0];
    expect(claim.data.expiresAt.getTime() - claim.where.expiresAt.gt.getTime()).toBe(24 * 60 * 60_000);
  });

  it("does not claim a job when the global queue is full", async () => {
    mocks.prisma.pdfJob.findUnique.mockResolvedValue({
      inputBytes: 1024n,
      operation: "COMPRESS",
    });
    mocks.tx.pdfJob.findUnique.mockResolvedValue({
      inputBytes: 1024n,
      operation: "COMPRESS",
      status: "DRAFT",
    });
    mocks.tx.pdfJob.count.mockResolvedValueOnce(12).mockResolvedValueOnce(0);
    mocks.tx.pdfJob.aggregate.mockResolvedValue({ _sum: { inputBytes: 0n } });

    await expect(
      reservePdfJobForQueue(
        {
          isAuthenticated: false,
          jobId: "job-1",
          principalKey: draftRequest.principalKey,
        },
        publish,
      ),
    ).rejects.toBeInstanceOf(ResourceCapacityError);
    expect(mocks.tx.pdfJob.updateMany).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("propagates delivery failure through the transaction instead of committing admission", async () => {
    mocks.prisma.pdfJob.findUnique.mockResolvedValue({ inputBytes: 1024n, operation: "WORD_TO_PDF" });
    mocks.tx.pdfJob.findUnique.mockResolvedValue({ inputBytes: 1024n, operation: "WORD_TO_PDF", status: "DRAFT" });
    mocks.tx.pdfJob.count.mockResolvedValue(0);
    mocks.tx.pdfJob.aggregate.mockResolvedValue({ _sum: { inputBytes: 0n } });
    mocks.tx.pdfJob.updateMany.mockResolvedValue({ count: 1 });
    const failure = new Error("delivery unavailable");
    publish.mockRejectedValueOnce(failure);
    await expect(
      reservePdfJobForQueue(
        {
          isAuthenticated: false,
          jobId: "job-1",
          principalKey: draftRequest.principalKey,
        },
        publish,
      ),
    ).rejects.toBe(failure);
    expect(publish).toHaveBeenCalledWith(mocks.tx, "WORD_TO_PDF");
  });
});
