import "dotenv/config";
import { db } from "../src/lib/db";

try {
  const result = await db.query(db.raw.sql`SELECT 1 AS ok`.returnsRow({ ok: "pg/int4@1" }).build());
  if (result[0]?.ok !== 1) {
    throw new Error(`Resposta inesperada do PostgreSQL: ${JSON.stringify(result)}`);
  }
  console.log("OK: Prisma 8 conectou ao PostgreSQL e executou SELECT 1.");
} finally {
  await db.close();
}
