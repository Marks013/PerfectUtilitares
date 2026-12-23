import type { ModelFields, Transaction } from "@/lib/db";
import { isUniqueViolation } from "@/lib/db-errors";
import type { EscalaActor } from "../access/access";
import { addDays } from "../dates";
import { EscalaError } from "../errors";
import { type EscalaWorkforceSnapshot, escalaWorkforceSnapshotSchema } from "./global-workforce-domain";
import { assertNoTrainingAbsenceOverlap } from "../training/training-absence-guard.server";
import { maxRevision } from "./global-workforce-commands";

export const stale = () => new EscalaError(409, "ESCALA_WORKFORCE_STALE", "A base global mudou. Recarregue antes de editar.");

export async function loadSnapshot(tx: Transaction, tenantId: string, requireInitialized = true) {
  const stored = await tx.orm.public.EscalaWorkforce.select("revision", "snapshot").first({ tenantId });
  if (!stored) {
    if (requireInitialized) throw new EscalaError(409, "ESCALA_WORKFORCE_NOT_READY", "A base global ainda não foi inicializada.");
    return { revision: 0, snapshot: { version: 1, people: [], catalogs: [], absences: [] } satisfies EscalaWorkforceSnapshot };
  }
  const snapshot = escalaWorkforceSnapshotSchema.safeParse(stored.snapshot);
  if (!snapshot.success) throw new EscalaError(409, "ESCALA_WORKFORCE_INVALID", "A base global não passou na conferência.");
  return { revision: stored.revision, snapshot: snapshot.data };
}

export function newAbsenceTime(previous: EscalaWorkforceSnapshot, next: EscalaWorkforceSnapshot) {
  if (next.absences === previous.absences) return [];
  const key = (event: EscalaWorkforceSnapshot["absences"][number]) => JSON.stringify([event.registration, event.startDate]);
  const formerAbsences = new Map(previous.absences.map(event => [key(event), event]));
  return next.absences.flatMap(event => {
    const former = formerAbsences.get(key(event));
    if (!former) return [event];
    if (former.endDate === null || (event.endDate !== null && event.endDate <= former.endDate)) return [];
    return [{ ...event, startDate: addDays(former.endDate, 1) }];
  });
}

export async function persistChange(
  tx: Transaction,
  actor: EscalaActor,
  current: Awaited<ReturnType<typeof loadSnapshot>>,
  next: EscalaWorkforceSnapshot,
  action: string,
  summary: { branchCode: string; returnKey?: string } | { rowCount: number },
) {
  if (next === current.snapshot) return { revision: current.revision, changed: false };
  const validated = escalaWorkforceSnapshotSchema.safeParse(next);
  if (!validated.success) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_CHANGE", "A alteração é incompatível com a base global.");
  }
  await assertNoTrainingAbsenceOverlap(tx, actor.tenantId, newAbsenceTime(current.snapshot, next));
  if (current.revision === maxRevision) {
    throw new EscalaError(409, "ESCALA_WORKFORCE_REVISION_LIMIT", "A base global atingiu o limite de revisões.");
  }
  const revision = current.revision + 1;
  const data = { revision, snapshot: validated.data as ModelFields["EscalaWorkforce"]["snapshot"] };
  if (current.revision === 0) {
    try {
      await tx.orm.public.EscalaWorkforce.select("tenantId").create({ tenantId: actor.tenantId, ...data });
    } catch (error) {
      if (isUniqueViolation(error)) throw stale();
      throw error;
    }
  } else {
    const updated = await tx.orm.public.EscalaWorkforce.where({ tenantId: actor.tenantId, revision: current.revision }).updateAndCount(data);
    if (updated !== 1) throw stale();
  }
  if ((action === "SET_PERSON_SHIFT" || action === "ADD_BRANCH_SHIFT" || action === "CREATE_BRANCH_SHIFT") && "branchCode" in summary) {
    // The catalog/employee delta was branch-local. Do not rewrite other inputs or make
    // a stale or published schedule appear synchronized.
    await tx.execute(
      tx.raw.sql`
      UPDATE "EscalaWorkspace"
      SET "workforceState" = jsonb_set("workforceState", '{baseRevision}', to_jsonb(${revision}::integer), false)
      WHERE "tenantId" = ${actor.tenantId} AND "branchCode" <> ${summary.branchCode} AND "status" = 'DRAFT'
        AND "workforceState" -> 'baseRevision' = to_jsonb(${current.revision}::integer)
    `
        .affectedCount()
        .build(),
    );
  }
  const provenance = actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
  await tx.orm.public.AuditLog.create({
    userId: actor.userId,
    action,
    entity: "EscalaWorkforce",
    entityId: actor.tenantId,
    metadata: { ...provenance, ...summary, previousRevision: current.revision, revision } as ModelFields["AuditLog"]["metadata"],
  });
  return { revision, changed: true };
}
