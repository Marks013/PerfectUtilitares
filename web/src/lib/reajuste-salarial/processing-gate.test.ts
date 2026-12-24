import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ captureException: vi.fn() }));

vi.mock("@sentry/nextjs", () => ({ captureException: mocks.captureException }));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { dbFake, sqlError } from "@/test/db-fake";
import { runWithReajusteProcessingSlot } from "./processing-gate";

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
});

describe("salary adjustment distributed processing gate", () => {
  it("runs the operation after acquiring one of the two PostgreSQL slots", async () => {
    dbFake.query.mockResolvedValueOnce([{ acquired: false }]).mockResolvedValueOnce([{ acquired: true }]);
    const operation = vi.fn(async () => "done");

    await expect(runWithReajusteProcessingSlot(operation)).resolves.toEqual({
      status: "acquired",
      value: "done",
    });
    expect(operation).toHaveBeenCalledOnce();
    expect(dbFake.query.mock.calls.map(([statement]) => statement.values)).toEqual([
      [1_381_059_925, 1],
      [1_381_059_925, 2],
    ]);
    expect(dbFake.query.mock.calls[0]?.[0].sql).toContain("pg_try_advisory_xact_lock(?, ?)");
    expect(dbFake.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { timeout: 15 * 60_000 });
  });

  it("rejects excess work when both shared slots are occupied", async () => {
    dbFake.query.mockResolvedValue([{ acquired: false }]);
    const operation = vi.fn(async () => "not-run");

    await expect(runWithReajusteProcessingSlot(operation)).resolves.toEqual({
      status: "busy",
    });
    expect(operation).not.toHaveBeenCalled();
    expect(dbFake.query).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      failure: Object.assign(new Error("payload that must stay out of the logs"), { name: "RuntimeError", code: "RUNTIME.TRANSACTION_TIMEOUT" }),
      context: { errorType: "RuntimeError", code: "RUNTIME.TRANSACTION_TIMEOUT" },
    },
    { failure: sqlError("08006"), context: { errorType: "SqlQueryError", code: "08006" } },
  ])("fails closed when PostgreSQL cannot coordinate capacity, and records why: $context.code", async ({ failure, context }) => {
    dbFake.transaction.mockRejectedValueOnce(failure);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(runWithReajusteProcessingSlot(async () => "not-run")).resolves.toEqual({ status: "unavailable" });
    expect(log).toHaveBeenCalledExactlyOnceWith("REAJUSTE_PROCESSING_GATE_FAILED", context);
    expect(mocks.captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Reajuste processing gate failed" }), {
      tags: { component: "reajuste-processing-gate", ...context },
    });
    log.mockRestore();
  });
});
