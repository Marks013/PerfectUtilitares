import { expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import { runWebVitalsRetention } from "./web-vitals-retention";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

it("bounds backlog cleanup per tick and returns to daily runs once it catches up", async () => {
  const day = 86_400_000;
  const now = new Date("2026-12-12T13:00:00Z");
  const expired = { lt: new Date(now.getTime() - 90 * day) };
  const records = Array.from({ length: 500 }, (_, index) => ({ id: `expired-${index}` }));
  const { all, deleteAndCount } = dbFake.models.SeoWebVital;
  all.mockResolvedValue(records);
  deleteAndCount.mockResolvedValue(500);
  await runWebVitalsRetention(now);
  expect(all).toHaveBeenCalledTimes(4);
  expect(deleteAndCount).toHaveBeenCalledTimes(4);
  expect(all).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { createdAt: expired },
      select: { id: true },
      take: 500,
    }),
  );
  expect(deleteAndCount).toHaveBeenCalledWith({
    where: { id: { in: records.map(({ id }) => id) }, createdAt: expired },
  });

  all.mockResolvedValue([{ id: "expired-tail" }]);
  await runWebVitalsRetention(new Date(now.getTime() + 1_000));
  await runWebVitalsRetention(new Date(now.getTime() + 2_000));
  expect(all).toHaveBeenCalledTimes(5);

  all.mockResolvedValue([]);
  await runWebVitalsRetention(new Date(now.getTime() + day + 1_000));
  expect(all).toHaveBeenCalledTimes(6);
  expect(deleteAndCount).toHaveBeenCalledTimes(5);
});
