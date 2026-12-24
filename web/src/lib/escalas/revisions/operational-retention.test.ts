import { afterEach, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import { cleanupExpiredEscalaOperations } from "./operational-retention";

vi.mock("@/lib/db", () => import("@/test/db-fake"));
const tables = { solves: dbFake.models.EscalaSolveOperation, sessions: dbFake.models.EscalaModuleSession };

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  dbFake.reset();
});
it("previews both counts without reading session tokens or deleting data", async () => {
  tables.solves.aggregate.mockResolvedValue({ n: 120 });
  tables.sessions.aggregate.mockResolvedValue({ n: 9 });
  expect(await cleanupExpiredEscalaOperations({ dryRun: true })).toEqual({ solves: 120, sessions: 9 });
  for (const model of Object.values(tables)) {
    expect(model.deleteAndCount).not.toHaveBeenCalled();
    expect(model.all).not.toHaveBeenCalled();
  }
});

it("bounds each pass across owners, rechecks expiry and final states and is safe to repeat", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-31T00:00:00Z"));
  for (const table of Object.values(tables)) {
    table.all.mockResolvedValueOnce([{ id: "a" }, { id: "b" }]).mockResolvedValue([]);
    table.deleteAndCount.mockResolvedValue(1);
  }
  expect(await cleanupExpiredEscalaOperations()).toEqual({ solves: 1, sessions: 1 });
  expect(await cleanupExpiredEscalaOperations()).toEqual({ solves: 0, sessions: 0 });
  for (const [model, table] of Object.entries(tables)) {
    const where =
      model === "solves"
        ? {
            state: { in: ["CANCELLED", "COMPLETED", "FAILED", "TIMED_OUT"] },
            expiresAt: { lt: new Date("2027-01-30T00:00:00Z") },
          }
        : { expiresAt: { lt: new Date("2027-01-01T00:00:00Z") } };
    expect(table.all).toHaveBeenCalledWith({ where, orderBy: [{ expiresAt: "asc" }, { id: "asc" }], select: { id: true }, take: 100 });
    expect(table.deleteAndCount).toHaveBeenCalledExactlyOnceWith({ where: { ...where, id: { in: ["a", "b"] } } });
  }
});
