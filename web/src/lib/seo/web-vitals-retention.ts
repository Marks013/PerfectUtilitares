import { and, db } from "@/lib/db";

const DAY_MS = 86_400_000;
const BATCH_SIZE = 500;
const MAX_BATCHES = 4;
let nextRunAt = 0;

// Called by the worker's serialized retention tick, independent of dashboard traffic.
export async function runWebVitalsRetention(now = new Date()) {
  if (now.getTime() < nextRunAt) return;
  const cutoff = new Date(now.getTime() - 90 * DAY_MS);
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const records = await db.orm.public.SeoWebVital.where(vital => vital.createdAt.lt(cutoff))
      .select("id")
      .orderBy([vital => vital.createdAt.asc(), vital => vital.id.asc()])
      .limit(BATCH_SIZE)
      .all();
    if (records.length) {
      const ids = records.map(({ id }) => id);
      await db.orm.public.SeoWebVital.where(vital => and(vital.id.in(ids), vital.createdAt.lt(cutoff))).deleteAndCount();
    }
    if (records.length < BATCH_SIZE) {
      nextRunAt = now.getTime() + DAY_MS;
      return;
    }
  }
  // A backlog still needs draining; retry on the next worker tick.
}
