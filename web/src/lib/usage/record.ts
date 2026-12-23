import * as Sentry from "@sentry/nextjs";
import { createId, db, type ModelFields } from "@/lib/db";
import { timestampParam } from "@/lib/db-sql";
import { toDateOnly } from "@/lib/db-values";
import { getUsageDate } from "@/lib/usage/period";

type RecordUsageInput = {
  userId?: string | null;
  module: ModelFields["UserUsageDaily"]["module"];
  operation: string;
  inputBytes?: number | bigint;
  outputBytes?: number | bigint;
  count?: number;
};

function nonNegativeBigInt(value: number | bigint | undefined) {
  if (typeof value === "bigint") return value > 0n ? value : 0n;
  if (!Number.isFinite(value) || !value || value < 0) return 0n;
  return BigInt(Math.trunc(value));
}

export async function recordUserUsage({ userId, module, operation, inputBytes, outputBytes, count = 1 }: RecordUsageInput) {
  if (!userId || count <= 0) return;

  const date = toDateOnly(getUsageDate());
  const normalizedOperation = operation.trim().toUpperCase().slice(0, 80);
  if (!normalizedOperation) return;
  const now = new Date();

  try {
    // O `upsert` do ORM não soma ao valor existente; o ON CONFLICT mantém a soma atômica.
    await db.execute(
      db.raw.sql`INSERT INTO "UserUsageDaily" ("id", "userId", "date", "module", "operation", "count", "inputBytes", "outputBytes", "createdAt", "updatedAt")
        VALUES (${createId()}, ${userId}, ${date}::date, ${module}::"UsageModule", ${normalizedOperation}, ${count}::integer,
          ${String(nonNegativeBigInt(inputBytes))}::bigint, ${String(nonNegativeBigInt(outputBytes))}::bigint, ${timestampParam(now)}, ${timestampParam(now)})
        ON CONFLICT ("userId", "date", "module", "operation") DO UPDATE SET
          "count" = "UserUsageDaily"."count" + EXCLUDED."count",
          "inputBytes" = "UserUsageDaily"."inputBytes" + EXCLUDED."inputBytes",
          "outputBytes" = "UserUsageDaily"."outputBytes" + EXCLUDED."outputBytes",
          "updatedAt" = EXCLUDED."updatedAt"`
        .affectedCount()
        .build(),
    );
  } catch (error) {
    Sentry.captureException(error, {
      tags: { component: "usage-metrics", module, operation: normalizedOperation },
    });
  }
}
