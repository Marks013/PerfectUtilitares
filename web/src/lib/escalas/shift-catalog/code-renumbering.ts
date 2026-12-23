import { z } from "zod";
import type { DatabaseExecutor } from "@/lib/db";
import type { TurnoClockMarks } from "./contracts";
import { markingKey } from "./domain";

/** Audit entity of the administrator's corrections; also the only record of a renumbered code. */
export const SHIFT_CODE_EDIT_ENTITY = "EscalaShiftCodeEdit";

const marks = z.tuple([z.string(), z.string(), z.string(), z.string()]);
const edit = z.object({ previousCode: z.number(), code: z.number(), previousMarkings: marks, markings: marks });

async function readEdits(executor: DatabaseExecutor) {
  const rows = await executor.orm.public.AuditLog.where({ entity: SHIFT_CODE_EDIT_ENTITY })
    .orderBy([row => row.createdAt.asc(), row => row.id.asc()])
    .select("metadata")
    .all();
  return rows.flatMap(row => {
    const parsed = edit.safeParse(row.metadata);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Follows a saved code through the administrator's corrections. Returns null when that code no
 * longer holds the saved clock, so a report never names a code with another clock.
 */
export async function readShiftCodeHistory(executor: DatabaseExecutor) {
  const edits = await readEdits(executor);
  return (code: number, markings: TurnoClockMarks): number | null => {
    const key = markingKey(markings);
    let current = code,
      held = true;
    for (const row of edits) {
      if (row.previousCode !== current) continue;
      const from = markingKey(row.previousMarkings),
        to = markingKey(row.markings);
      if (held && from !== key) continue;
      current = row.code;
      held = to === key;
    }
    return held ? current : null;
  };
}

/**
 * Saved plans keep the code they were written with. This follows the renumberings that kept the
 * clock, so the next month still recognises that saved code.
 */
export async function readShiftCodeRenumbering(executor: DatabaseExecutor) {
  const renumberings = (await readEdits(executor)).filter(row => markingKey(row.previousMarkings) === markingKey(row.markings));
  return (code: number, markings: TurnoClockMarks) =>
    renumberings.reduce((current, row) => (row.previousCode === current && markingKey(row.markings) === markingKey(markings) ? row.code : current), code);
}
