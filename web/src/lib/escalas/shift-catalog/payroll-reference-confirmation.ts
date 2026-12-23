import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { EscalaError } from "../errors";
import { readTurnoClockMarks } from "./domain";

export const FPRE113_CONFIRMATION_ENTITY = "EscalaFpre113Confirmation";
const invalidConfirmation = () =>
  new EscalaError(409, "TURNO_FPRE113_CONFIRMATION_INVALID", "A última conferência do FPRE113 precisa ser importada novamente.");

export function findLatestFpre113Observation(tenantId: string, db: Pick<Prisma.TransactionClient, "auditLog">) {
  return db.auditLog.findFirst({
    where: { action: "CREATE", entity: FPRE113_CONFIRMATION_ENTITY, metadata: { path: ["tenantId"], equals: tenantId } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, metadata: true },
  });
}

export async function readLatestFpre113Confirmation(
  tenantId: string,
  db: Pick<Prisma.TransactionClient, "auditLog"> = prisma,
): Promise<{ id: string; confirmedCodes: ReadonlySet<number>; markingsByCode: ReadonlyMap<number, string> } | undefined> {
  const row = await findLatestFpre113Observation(tenantId, db);
  if (!row) return;
  const data = row.metadata;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalidConfirmation();
  const { confirmedCodes: confirmed, confirmedMarkings } = data;
  if (
    !confirmedMarkings ||
    typeof confirmedMarkings !== "object" ||
    Array.isArray(confirmedMarkings) ||
    !Array.isArray(confirmed) ||
    !confirmed.every((code): code is number => typeof code === "number" && Number.isInteger(code) && code >= 1500 && code <= 2_147_483_647)
  )
    throw invalidConfirmation();

  const markingsByCode = new Map<number, string>();
  for (const code of confirmed) {
    const markings = confirmedMarkings[String(code)];
    if (typeof markings !== "string" || readTurnoClockMarks(markings)?.join(" ") !== markings) throw invalidConfirmation();
    markingsByCode.set(code, markings);
  }
  return { id: row.id, confirmedCodes: new Set(markingsByCode.keys()), markingsByCode };
}
