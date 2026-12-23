import type { Prisma } from "@/generated/prisma/client";
import type { EscalaActor } from "../access/access";
import { addDays } from "../dates";
import { EscalaError } from "../errors";
import { type EscalaWorkforceSnapshot, escalaWorkforceSnapshotSchema } from "./global-workforce-domain";
import { assertNoTrainingAbsenceOverlap } from "../training/training-absence-guard.server";
import { maxRevision } from "./global-workforce-commands";

export const stale = () => new EscalaError(409, "ESCALA_WORKFORCE_STALE", "A base global mudou. Recarregue antes de editar.");

export async function loadSnapshot(tx: Prisma.TransactionClient, tenantId: string, requireInitialized = true) {
  const stored = await tx.escalaWorkforce.findUnique({
    where: { tenantId },
    select: { revision: true, snapshot: true },
  });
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
  tx: Prisma.TransactionClient,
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
  const data = { revision, snapshot: validated.data as Prisma.InputJsonValue };
  if (current.revision === 0) {
    try {
      await tx.escalaWorkforce.create({ data: { tenantId: actor.tenantId, ...data } });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "P2002") throw stale();
      throw error;
    }
  } else {
    const updated = await tx.escalaWorkforce.updateMany({ where: { tenantId: actor.tenantId, revision: current.revision }, data });
    if (updated.count !== 1) throw stale();
  }
  if ((action === "SET_PERSON_SHIFT" || action === "ADD_BRANCH_SHIFT" || action === "CREATE_BRANCH_SHIFT") && "branchCode" in summary) {
    // The catalog/employee delta was branch-local. Do not rewrite other inputs or make
    // a stale or published schedule appear synchronized.
    await tx.$executeRaw`
      UPDATE "EscalaWorkspace"
      SET "workforceState" = jsonb_set("workforceState", '{baseRevision}', to_jsonb(${revision}::integer), false)
      WHERE "tenantId" = ${actor.tenantId} AND "branchCode" <> ${summary.branchCode} AND "status" = 'DRAFT'
        AND "workforceState" -> 'baseRevision' = to_jsonb(${current.revision}::integer)
    `;
  }
  const provenance = actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
  await tx.auditLog.create({
    data: {
      userId: actor.userId,
      action,
      entity: "EscalaWorkforce",
      entityId: actor.tenantId,
      metadata: { ...provenance, ...summary, previousRevision: current.revision, revision },
    },
  });
  return { revision, changed: true };
}
