import { randomBytes } from "node:crypto";
import { enqueuePasswordRecovery, PASSWORD_RECOVERY_QUEUE } from "@/lib/auth/password-recovery";
import { processPasswordRecovery } from "@/lib/auth/password-recovery-worker";
import { db } from "@/lib/db";
import { getWorkQueue } from "@/lib/jobs/queue";

// A rota de recuperação só enfileira; quem cria o link e envia o e-mail é o worker.
const secret = randomBytes(32);

/** O `pg-boss` cria as próprias tabelas, mas o schema é provisionado à parte. */
export async function createQueueSchema() {
  await db.execute(db.raw.sql`CREATE SCHEMA IF NOT EXISTS pgboss`.affectedCount().build());
}

/** Faz o papel do worker com o pedido que a rota deixou na fila. */
export async function deliverPasswordRecovery() {
  const boss = await getWorkQueue();
  const jobs = await boss.fetch<Parameters<typeof enqueuePasswordRecovery>[0]>(PASSWORD_RECOVERY_QUEUE);
  if (jobs.length !== 1) throw new Error(`Esperado um pedido de recuperação na fila, há ${jobs.length}`);
  await processPasswordRecovery(jobs[0]!.data, secret);
  await boss.complete(PASSWORD_RECOVERY_QUEUE, jobs[0]!.id);
}
