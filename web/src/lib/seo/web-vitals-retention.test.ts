import { expect, it, vi } from "vitest";
import { runWebVitalsRetention } from "./web-vitals-retention";

const { findMany, deleteMany } = vi.hoisted(() => ({
  findMany: vi.fn(),
  deleteMany: vi.fn().mockResolvedValue({ count: 500 }),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { seoWebVital: { findMany, deleteMany } } }));

it("bounds backlog cleanup per tick and returns to daily runs once it catches up", async () => {
  const day = 86_400_000;
  const now = new Date("2026-12-12T13:00:00Z");
  const expired = { lt: new Date(now.getTime() - 90 * day) };
  const records = Array.from({ length: 500 }, (_, index) => ({ id: `expired-${index}` }));
  findMany.mockResolvedValue(records);
  await runWebVitalsRetention(now);
  expect(findMany).toHaveBeenCalledTimes(4);
  expect(deleteMany).toHaveBeenCalledTimes(4);
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { createdAt: expired },
      select: { id: true },
      take: 500,
    }),
  );
  expect(deleteMany).toHaveBeenCalledWith({
    where: { id: { in: records.map(({ id }) => id) }, createdAt: expired },
  });

  findMany.mockResolvedValue([{ id: "expired-tail" }]);
  await runWebVitalsRetention(new Date(now.getTime() + 1_000));
  await runWebVitalsRetention(new Date(now.getTime() + 2_000));
  expect(findMany).toHaveBeenCalledTimes(5);

  findMany.mockResolvedValue([]);
  await runWebVitalsRetention(new Date(now.getTime() + day + 1_000));
  expect(findMany).toHaveBeenCalledTimes(6);
  expect(deleteMany).toHaveBeenCalledTimes(5);
});
