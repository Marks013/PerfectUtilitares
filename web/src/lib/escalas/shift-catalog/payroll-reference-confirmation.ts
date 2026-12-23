import { db, type DatabaseExecutor } from "@/lib/db";
import { jsonPathEquals } from "@/lib/db-sql";
import { EscalaError } from "../errors";
import { readTurnoClockMarks } from "./domain";

export const FPRE113_CONFIRMATION_ENTITY = "EscalaFpre113Confirmation";
const invalidConfirmation = () =>
  new EscalaError(409, "TURNO_FPRE113_CONFIRMATION_INVALID", "A última conferência do FPRE113 precisa ser importada novamente.");
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function findLatestFpre113Observation(tenantId: string, executor: DatabaseExecutor) {
  return executor.orm.public.AuditLog.where({ action: "CREATE", entity: FPRE113_CONFIRMATION_ENTITY })
    .where((row, { fns }) => jsonPathEquals(fns, row.metadata, ["tenantId"], tenantId))
    .orderBy([row => row.createdAt.desc(), row => row.id.desc()])
    .select("id", "metadata")
    .first();
}

export async function readLatestFpre113Confirmation(
  tenantId: string,
  executor: DatabaseExecutor = db,
): Promise<{ id: string; confirmedCodes: ReadonlySet<number>; markingsByCode: ReadonlyMap<number, string> } | undefined> {
  const row = await findLatestFpre113Observation(tenantId, executor);
  if (!row) return;
  const data: unknown = row.metadata;
  if (!isRecord(data)) throw invalidConfirmation();
  const { confirmedCodes: confirmed, confirmedMarkings } = data;
  if (
    !isRecord(confirmedMarkings) ||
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
