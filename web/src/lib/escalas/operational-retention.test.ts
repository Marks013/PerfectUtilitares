import { afterEach, expect, it, vi } from "vitest";
import { cleanupExpiredEscalaOperations } from "./operational-retention";

const db = vi.hoisted(() => {
  const table = () => ({ findMany: vi.fn(), deleteMany: vi.fn(), count: vi.fn() });
  return { escalaSolveOperation: table(), escalaModuleSession: table() };
});
vi.mock("@/lib/prisma", () => ({ prisma: db }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});
it("previews both counts without reading session tokens or deleting data", async () => {
  db.escalaSolveOperation.count.mockResolvedValue(120);
  db.escalaModuleSession.count.mockResolvedValue(9);
  expect(await cleanupExpiredEscalaOperations({ dryRun: true })).toEqual({ solves: 120, sessions: 9 });
  for (const model of Object.values(db)) {
    expect(model.deleteMany).not.toHaveBeenCalled();
    expect(model.findMany).not.toHaveBeenCalled();
  }
});

it("bounds each pass across owners, rechecks expiry and final states and is safe to repeat", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-31T00:00:00Z"));
  for (const table of Object.values(db)) {
    table.findMany.mockResolvedValueOnce([{ id: "a" }, { id: "b" }]).mockResolvedValue([]);
    table.deleteMany.mockResolvedValue({ count: 1 });
  }
  expect(await cleanupExpiredEscalaOperations()).toEqual({ solves: 1, sessions: 1 });
  expect(await cleanupExpiredEscalaOperations()).toEqual({ solves: 0, sessions: 0 });
  for (const [model, table] of Object.entries(db)) {
    const where =
      model === "escalaSolveOperation"
        ? {
            state: { in: ["CANCELLED", "COMPLETED", "FAILED", "TIMED_OUT"] },
            expiresAt: { lt: new Date("2027-01-30T00:00:00Z") },
          }
        : { expiresAt: { lt: new Date("2027-01-01T00:00:00Z") } };
    expect(table.findMany).toHaveBeenCalledWith({ where, orderBy: [{ expiresAt: "asc" }, { id: "asc" }], select: { id: true }, take: 100 });
    expect(table.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { ...where, id: { in: ["a", "b"] } } });
  }
});
