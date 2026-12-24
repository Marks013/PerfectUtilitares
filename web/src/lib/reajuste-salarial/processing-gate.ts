import * as Sentry from "@sentry/nextjs";

import { db } from "@/lib/db";

const MAX_CONCURRENT_REAJUSTE_JOBS = 2;
const REAJUSTE_LOCK_NAMESPACE = 1_381_059_925;
const LOCK_TIMEOUT_MS = 15 * 60_000;

export type ReajusteProcessingResult<T> = { status: "acquired"; value: T } | { status: "busy" } | { status: "unavailable" };

export async function runWithReajusteProcessingSlot<T>(operation: () => Promise<T>): Promise<ReajusteProcessingResult<T>> {
  try {
    return await db.transaction(
      async tx => {
        for (let slot = 1; slot <= MAX_CONCURRENT_REAJUSTE_JOBS; slot += 1) {
          const [lock] = await tx.query(
            tx.raw.sql`SELECT pg_try_advisory_xact_lock(${REAJUSTE_LOCK_NAMESPACE}, ${slot}) AS "acquired"`.returnsRow({ acquired: "pg/bool@1" }).build(),
          );
          if (!lock?.acquired) continue;

          return { status: "acquired", value: await operation() } as const;
        }

        return { status: "busy" } as const;
      },
      { timeout: LOCK_TIMEOUT_MS },
    );
  } catch (error) {
    // Only the error type and code: the message may quote the processed data.
    const context = {
      errorType: error instanceof Error ? error.name : "UnknownError",
      // Erro de consulta do Prisma 8 traz o SQLSTATE no lugar de um código.
      code: (error as { code?: string } | null)?.code ?? (error as { sqlState?: string } | null)?.sqlState ?? "",
    };
    console.error("REAJUSTE_PROCESSING_GATE_FAILED", context);
    Sentry.captureException(new Error("Reajuste processing gate failed"), {
      tags: { component: "reajuste-processing-gate", ...context },
    });
    return { status: "unavailable" };
  }
}
