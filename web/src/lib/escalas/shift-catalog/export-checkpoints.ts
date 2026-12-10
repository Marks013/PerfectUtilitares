import { createHash } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { EscalaError } from "../errors";
import type { TurnoTxtRow } from "./domain";

export type TurnoIssuedFormat = "CADASTRO" | "VINCULOS";
export type TurnoIssueLine = { subject: string; signature: string };
export type TurnoExportCheckpoint = { signature: string; batchId: string; emittedAt: Date };

const digest = (...values: readonly string[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");

export function turnoIssueLines(format: TurnoIssuedFormat, rows: readonly TurnoTxtRow[], tenantId: string): TurnoIssueLine[] {
  const lines = new Map<string, string>();
  for (const row of rows) {
    if (format === "CADASTRO" && (row.fromValidator || row.catalogConfirmed)) continue;
    const code = String(row.fromValidator && row.validatorCodeText ? row.validatorCodeText : row.code);
    const subject = format === "CADASTRO" ? code : digest(tenantId, row.registration);
    const signature = digest(code, ...row.markings);
    const prior = lines.get(subject);
    if (prior && prior !== signature) {
      throw new EscalaError(409, "TURNO_EXPORT_LINE_CONFLICT", "A seleção tem dados diferentes para o mesmo horário ou vínculo.");
    }
    lines.set(subject, signature);
  }
  return [...lines].map(([subject, signature]) => ({ subject, signature }));
}

export async function readTurnoExportCheckpoints(
  tenantId: string,
  format: TurnoIssuedFormat,
  subjects: readonly string[],
  db: Pick<Prisma.TransactionClient, "escalaTurnoExportCheckpoint"> = prisma,
): Promise<Map<string, TurnoExportCheckpoint>> {
  if (subjects.length === 0) return new Map();
  const rows = await db.escalaTurnoExportCheckpoint.findMany({
    where: { tenantId, format, subject: { in: [...new Set(subjects)] } },
    select: { subject: true, signature: true, batchId: true, emittedAt: true },
  });
  return new Map(rows.map(({ subject, ...checkpoint }) => [subject, checkpoint]));
}

type TurnoCheckpointBatch = {
  tenantId: string;
  format: TurnoIssuedFormat;
  lines: readonly TurnoIssueLine[];
  batchId: string;
  emittedAt: Date;
};

export async function storeTurnoExportCheckpoints(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  { tenantId, format, lines, batchId, emittedAt }: TurnoCheckpointBatch,
): Promise<void> {
  const batchSize = 1000;
  for (let offset = 0; offset < lines.length; offset += batchSize) {
    const values = lines.slice(offset, offset + batchSize).map(({ subject, signature }) =>
      Prisma.sql`(${tenantId}, ${format}::"EscalaTurnoExportFormat", ${subject}, ${signature}, ${batchId}::uuid, ${emittedAt})`);
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "EscalaTurnoExportCheckpoint" ("tenantId", "format", "subject", "signature", "batchId", "emittedAt")
      VALUES ${Prisma.join(values)}
      ON CONFLICT ("tenantId", "format", "subject") DO UPDATE
      SET "signature" = EXCLUDED."signature", "batchId" = EXCLUDED."batchId", "emittedAt" = EXCLUDED."emittedAt"
      WHERE "EscalaTurnoExportCheckpoint"."signature" <> EXCLUDED."signature"
        AND "EscalaTurnoExportCheckpoint"."emittedAt" <= EXCLUDED."emittedAt"
    `);
  }
}
