import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createQueue: vi.fn().mockResolvedValue(undefined),
  getQueue: vi.fn().mockResolvedValue({ name: "perfect-pdf-processing" }),
  on: vi.fn(),
  send: vi.fn(),
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("pg-boss", () => ({
  PgBoss: class {
    createQueue = mocks.createQueue;
    getQueue = mocks.getQueue;
    on = mocks.on;
    send = mocks.send;
    start = mocks.start;
    stop = mocks.stop;
  },
}));

import { createPdfQueuePublisher, getPdfQueueJobId, PdfQueueUnavailableError, stopPdfQueue } from "@/lib/pdf/queue";
import { db, dbFake } from "@/test/db-fake";
import { getPdfOfficeBatchBudget } from "./office-queue-budget";
import { fromTransaction } from "./queue-transaction";

type Publisher = Awaited<ReturnType<typeof createPdfQueuePublisher>>;
const transaction = db as unknown as Parameters<Publisher>[0];
const countInputs = (n: number) => dbFake.models.PdfArtifact.aggregate.mockResolvedValue({ n });

const previousDatabaseUrl = process.env.DATABASE_URL;

beforeAll(() => {
  process.env.DATABASE_URL = "postgresql://queue-test.invalid/database";
});

afterAll(async () => {
  await stopPdfQueue();
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
});

describe("PDF queue publication", () => {
  it("sends under the admission transaction and requires its deterministic row id", async () => {
    const principal = { key: "principal-1", tier: "authenticated" } as const;
    const expectedId = getPdfQueueJobId("job-12345678");
    mocks.send.mockResolvedValueOnce(expectedId).mockResolvedValueOnce(null);
    const publish = await createPdfQueuePublisher("job-12345678", principal);
    await expect(publish(transaction, "COMPRESS")).resolves.toBeUndefined();
    await expect(publish(transaction, "COMPRESS")).rejects.toBeInstanceOf(PdfQueueUnavailableError);
    expect(expectedId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    const recoveryId = getPdfQueueJobId("job-12345678", 1);
    expect(recoveryId).not.toBe(expectedId);
    expect(getPdfQueueJobId("job-12345678", 1)).toBe(recoveryId);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.send.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({
        db: { executeSql: expect.any(Function) },
        id: expectedId,
        singletonKey: "job-12345678",
        group: { id: principal.key, tier: principal.tier },
      }),
    );
    expect(mocks.send.mock.calls[0]?.[2]).not.toHaveProperty("expireInSeconds");
    expect(mocks.send.mock.calls[0]?.[2]).not.toHaveProperty("priority");
    expect(mocks.send.mock.calls[0]?.[2]).toMatchObject({
      retentionSeconds: 86_400,
      retryBackoff: true,
      retryLimit: 2,
      retryDelayMax: 60,
    });
    expect(mocks.send.mock.calls[1]?.[2]).toEqual(expect.objectContaining({ id: expectedId, singletonKey: "job-12345678" }));
  });

  it.each(["WORD_TO_PDF", "EXCEL_TO_PDF"])("sets the deadline for the real admitted %s batch", async operation => {
    const principal = { key: "principal-2", tier: "public" } as const;
    const count = dbFake.models.PdfArtifact.aggregate;
    count.mockClear();
    countInputs(20);
    const id = getPdfQueueJobId("office-job");
    mocks.send.mockResolvedValueOnce(id);

    const publish = await createPdfQueuePublisher("office-job", principal);
    expect(count).not.toHaveBeenCalled();
    await publish(transaction, operation);

    expect(count).toHaveBeenCalledExactlyOnceWith({ where: { jobId: "office-job", kind: "INPUT" }, aggregate: { n: "count" } });
    expect(mocks.send).toHaveBeenLastCalledWith(
      "perfect-pdf-processing",
      { jobId: "office-job" },
      expect.objectContaining({
        id,
        group: { id: principal.key, tier: principal.tier },
        priority: 1,
        expireInSeconds: 2_400,
      }),
    );
  });

  it.each([
    [1, 1_200],
    [10, 2_220],
    [20, 2_400],
  ])("budgets %i Office files with a 40-minute ceiling", (files, seconds) => {
    expect(getPdfOfficeBatchBudget(files)).toBe(seconds);
  });

  it("does not publish an invalid Office batch if the locked artifact count exceeds the limit", async () => {
    countInputs(21);
    const before = mocks.send.mock.calls.length;
    const publish = await createPdfQueuePublisher("invalid-office-job", { key: "owner", tier: "authenticated" });
    await expect(publish(transaction, "WORD_TO_PDF")).rejects.toBeInstanceOf(PdfQueueUnavailableError);
    expect(mocks.send.mock.calls).toHaveLength(before);
  });
});

describe("delivery inside the Prisma 8 transaction", () => {
  it("turns the queue statement's positional parameters into bound values", async () => {
    dbFake.query.mockResolvedValueOnce([{ id: "delivery-1" }]);
    const adapter = fromTransaction(transaction);

    await expect(adapter.executeSql("SELECT $2::text AS id WHERE $1 = $2", ["a", "b"])).resolves.toEqual({ rows: [{ id: "delivery-1" }] });
    expect(dbFake.query).toHaveBeenLastCalledWith({ sql: "SELECT ?::text AS id WHERE ? = ?", values: ["b", "a", "b"] });
  });
});
