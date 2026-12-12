import { prisma } from "@/lib/prisma";

const DAY_MS = 86_400_000;
const BATCH_SIZE = 500;
const MAX_BATCHES = 4;
let nextRunAt = 0;

// Called by the worker's serialized retention tick, independent of dashboard traffic.
export async function runWebVitalsRetention(now = new Date()) {
  if (now.getTime() < nextRunAt) return;
  const expired = { lt: new Date(now.getTime() - 90 * DAY_MS) };
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const records = await prisma.seoWebVital.findMany({
      where: { createdAt: expired },
      select: { id: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: BATCH_SIZE,
    });
    if (records.length) {
      await prisma.seoWebVital.deleteMany({
        where: { id: { in: records.map(({ id }) => id) }, createdAt: expired },
      });
    }
    if (records.length < BATCH_SIZE) {
      nextRunAt = now.getTime() + DAY_MS;
      return;
    }
  }
  // A backlog still needs draining; retry on the next worker tick.
}
