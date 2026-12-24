import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ captureException: vi.fn() }));

vi.mock("@sentry/nextjs", () => ({
  captureException: mocks.captureException,
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

vi.mock("@/lib/usage/period", () => ({
  getUsageDate: () => new Date("2026-08-08T00:00:00.000Z"),
}));

import { dbFake } from "@/test/db-fake";
import { recordUserUsage } from "./record";

describe("usage recording", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
  });

  it("normalizes operation, byte counters and persists an atomic upsert", async () => {
    await recordUserUsage({
      userId: "user-1",
      module: "PDF",
      operation: "  merge pdf  ",
      inputBytes: 12.9,
      outputBytes: -3,
      count: 2,
    });

    expect(dbFake.execute).toHaveBeenCalledTimes(1);
    const statement = dbFake.execute.mock.calls[0]?.[0];
    expect(statement?.sql).toContain('ON CONFLICT ("userId", "date", "module", "operation") DO UPDATE SET');
    expect(statement?.sql).toContain('"count" = "UserUsageDaily"."count" + EXCLUDED."count"');
    expect(statement?.values).toEqual([expect.any(String), "user-1", "2026-08-08", "PDF", "MERGE PDF", 2, "12", "0", expect.any(Date), expect.any(Date)]);
  });

  it("supports bigint counters and truncates operation length", async () => {
    await recordUserUsage({
      userId: "user-1",
      module: "FOTOS",
      operation: "x".repeat(100),
      inputBytes: 4n,
      outputBytes: 8n,
    });

    const values = dbFake.execute.mock.calls[0]?.[0].values ?? [];
    expect(values[4]).toHaveLength(80);
    expect(values[6]).toBe("4");
    expect(values[7]).toBe("8");
  });

  it("does nothing without user, positive count or operation", async () => {
    await recordUserUsage({
      userId: null,
      module: "PDF",
      operation: "MERGE",
    });
    await recordUserUsage({
      userId: "user-1",
      module: "PDF",
      operation: "MERGE",
      count: 0,
    });
    await recordUserUsage({
      userId: "user-1",
      module: "PDF",
      operation: "   ",
    });

    expect(dbFake.execute).not.toHaveBeenCalled();
  });

  it("does not fail the request when metric persistence is unavailable", async () => {
    const failure = new Error("database unavailable");
    dbFake.execute.mockRejectedValueOnce(failure);

    await expect(
      recordUserUsage({
        userId: "user-1",
        module: "JORNADA",
        operation: "VALIDAR",
        inputBytes: Number.NaN,
      }),
    ).resolves.toBeUndefined();
    expect(mocks.captureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        tags: expect.objectContaining({ component: "usage-metrics" }),
      }),
    );
  });
});
