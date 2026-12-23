import type { DatabaseExecutor } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";

/** Avança a revisão pública do evento (o convidado recarrega a tela) e bloqueia a linha na transação. */
export async function bumpPublicRevision(executor: DatabaseExecutor, eventId: string) {
  const [event] = await executor.orm.public.PresenceEvent.where({ id: eventId })
    .select("publicRevision")
    .updateAll((row, { fns }) => ({ publicRevision: fns.raw`${row.publicRevision} + 1`.returns("pg/int4@1") }));
  return requireRecord(event).publicRevision;
}
