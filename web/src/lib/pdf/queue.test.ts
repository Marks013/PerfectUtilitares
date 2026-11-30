import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createQueue: vi.fn().mockResolvedValue(undefined),
  getQueue: vi.fn().mockResolvedValue({ name: "perfect-pdf-processing" }),
  on: vi.fn(),
  send: vi.fn(),
  fromPrisma: vi.fn().mockReturnValue({ executeSql: vi.fn() }),
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("pg-boss", () => ({
  fromPrisma: mocks.fromPrisma,
  PgBoss: class {
    createQueue = mocks.createQueue;
    getQueue = mocks.getQueue;
    on = mocks.on;
    send = mocks.send;
    start = mocks.start;
    stop = mocks.stop;
  },
}));

import {
  createPdfQueuePublisher,
  getPdfQueueJobId,
  PdfQueueUnavailableError,
  stopPdfQueue,
} from "@/lib/pdf/queue";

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
    const transaction = {} as Parameters<Awaited<ReturnType<typeof createPdfQueuePublisher>>>[0];
    const expectedId = getPdfQueueJobId("job-12345678");
    mocks.send.mockResolvedValueOnce(expectedId).mockResolvedValueOnce(null);
    const publish = await createPdfQueuePublisher("job-12345678", principal);
    await expect(publish(transaction)).resolves.toBeUndefined();
    await expect(publish(transaction)).rejects.toBeInstanceOf(PdfQueueUnavailableError);
    expect(mocks.fromPrisma).toHaveBeenCalledWith(transaction);
    expect(expectedId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const recoveryId = getPdfQueueJobId("job-12345678", 1);
    expect(recoveryId).not.toBe(expectedId);
    expect(getPdfQueueJobId("job-12345678", 1)).toBe(recoveryId);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.send.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({ db: { executeSql: expect.any(Function) }, id: expectedId, singletonKey: "job-12345678" }),
    );
    expect(mocks.send.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({ id: expectedId, singletonKey: "job-12345678" }),
    );
  });
});
