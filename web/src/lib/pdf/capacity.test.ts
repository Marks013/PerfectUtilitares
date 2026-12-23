import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPdfDraftWithCapacity, PdfPublicCapacityError, reservePdfJobForQueue } from "@/lib/pdf/capacity";
import { ResourceCapacityError } from "@/lib/system/resource-capacity";
import { and, dbFake, or } from "@/test/db-fake";

const mocks = vi.hoisted(() => ({ assertResourceCapacity: vi.fn() }));

vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/system/resource-capacity", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/system/resource-capacity")>();
  return { ...original, assertResourceCapacity: mocks.assertResourceCapacity };
});

const jobs = dbFake.models.PdfJob;
const lockedKeys = () => dbFake.query.mock.calls.map(([statement]) => statement.values[0]);
const draftJob = (operation: string) => ({ inputBytes: 1024n, operation, status: "DRAFT" });
/** Contagem global e do principal; a soma de bytes é outra chamada de `aggregate`. */
function activeJobs(global: number, principal = 0, bytes: bigint | null = null) {
  jobs.aggregate.mockImplementation(async args => (args.aggregate.bytes ? { bytes } : { n: args.where.principalKey ? principal : global }));
}

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  dbFake.query.mockResolvedValue([{ lock: "" }]);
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
    jobs.aggregate.mockResolvedValue({ n: 2 });

    await expect(createPdfDraftWithCapacity(draftRequest)).rejects.toBeInstanceOf(PdfPublicCapacityError);
    expect(jobs.create).not.toHaveBeenCalled();
    expect(jobs.aggregate).toHaveBeenCalledWith({
      where: and(
        { principalKey: draftRequest.principalKey },
        or(and({ status: "DRAFT" }, { expiresAt: { gt: expect.any(Date) } }), { status: { in: ["QUEUED", "RUNNING"] } }),
      ),
      aggregate: { n: "count" },
    });
    expect(lockedKeys()).toEqual([`pdf:principal:${draftRequest.principalKey}`]);
    expect(dbFake.transaction.mock.calls[0]?.[1]).toEqual({ timeout: 15_000 });
  });

  it("does not apply the public quota to an authenticated principal", async () => {
    const created = { id: "job-1" };
    jobs.create.mockResolvedValue(created);

    await expect(
      createPdfDraftWithCapacity({
        ...draftRequest,
        isAuthenticated: true,
        ownerSessionHash: null,
        principalKey: `user:${"b".repeat(64)}`,
        userId: "user-1",
      }),
    ).resolves.toBe(created);
    expect(jobs.aggregate).not.toHaveBeenCalled();
    expect(dbFake.calls.every(call => call.inTransaction)).toBe(true);
  });
});

describe("reservePdfJobForQueue", () => {
  const publish = vi.fn<(tx: unknown, operation: string) => Promise<void>>();
  const request = { isAuthenticated: false, jobId: "job-1", principalKey: draftRequest.principalKey };

  it("locks global, principal and job before claiming capacity", async () => {
    jobs.first.mockResolvedValue(draftJob("COMPRESS"));
    activeJobs(0);
    jobs.updateAndCount.mockResolvedValue(1);

    await expect(reservePdfJobForQueue(request, publish)).resolves.toBe(true);

    expect(lockedKeys()).toEqual(["pdf:admission:global", `pdf:principal:${draftRequest.principalKey}`, "pdf:job:job-1"]);
    expect(jobs.updateAndCount).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ orm: expect.anything() }), "COMPRESS");
    expect(publish.mock.invocationCallOrder.at(-1)).toBeGreaterThan(jobs.updateAndCount.mock.invocationCallOrder[0] ?? 0);
    const claim = jobs.updateAndCount.mock.calls[0]?.[0];
    expect(claim.where).toEqual({ id: "job-1", status: "DRAFT", expiresAt: { gt: expect.any(Date) } });
    expect(claim.data.expiresAt.getTime() - claim.where.expiresAt.gt.getTime()).toBe(24 * 60 * 60_000);
  });

  it.each([
    [12, 0n],
    [1, 4n * 1024n ** 3n],
  ])("does not claim a job when the global queue is full (%i jobs, %s bytes)", async (count, bytes) => {
    jobs.first.mockResolvedValue(draftJob("COMPRESS"));
    activeJobs(count, 0, bytes);

    await expect(reservePdfJobForQueue(request, publish)).rejects.toBeInstanceOf(ResourceCapacityError);
    expect(jobs.updateAndCount).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not publish when the draft was claimed or expired meanwhile", async () => {
    jobs.first.mockResolvedValue(draftJob("COMPRESS"));
    activeJobs(0);
    jobs.updateAndCount.mockResolvedValue(0);

    await expect(reservePdfJobForQueue(request, publish)).resolves.toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });

  it("propagates delivery failure through the transaction instead of committing admission", async () => {
    jobs.first.mockResolvedValue(draftJob("WORD_TO_PDF"));
    activeJobs(0);
    jobs.updateAndCount.mockResolvedValue(1);
    const failure = new Error("delivery unavailable");
    publish.mockRejectedValueOnce(failure);
    await expect(reservePdfJobForQueue(request, publish)).rejects.toBe(failure);
    expect(publish).toHaveBeenCalledWith(expect.anything(), "WORD_TO_PDF");
  });
});
