import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { TurnoClockMarks } from "./contracts";
import { markingKey } from "./domain";

/** Audit entity of the administrator's corrections; also the only record of a renumbered code. */
export const SHIFT_CODE_EDIT_ENTITY = "EscalaShiftCodeEdit";

const marks = z.tuple([z.string(), z.string(), z.string(), z.string()]);
const edit = z.object({ previousCode: z.number(), code: z.number(), previousMarkings: marks, markings: marks });

/**
 * Saved plans keep the code they were written with. This follows the renumberings that kept the
 * clock, so exports and the next month still recognise that saved code.
 */
export async function readShiftCodeRenumbering(db: Pick<Prisma.TransactionClient, "auditLog">) {
  const rows = await db.auditLog.findMany({ where: { entity: SHIFT_CODE_EDIT_ENTITY },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { metadata: true } });
  const renumberings = rows.flatMap(row => {
    const parsed = edit.safeParse(row.metadata);
    return parsed.success && markingKey(parsed.data.previousMarkings) === markingKey(parsed.data.markings) ? [parsed.data] : [];
  });
  return (code: number, markings: TurnoClockMarks) => renumberings.reduce((current, row) =>
    row.previousCode === current && markingKey(row.markings) === markingKey(markings) ? row.code : current, code);
}
