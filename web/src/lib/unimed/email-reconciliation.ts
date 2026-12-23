import { and, type DatabaseExecutor, db } from "@/lib/db";

export const EMAIL_PENDING_TIMEOUT_MS = 5 * 60_000;
export const UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED = "UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED";
export const UNIMED_EMAIL_RECONCILED_NOT_DELIVERED = "UNIMED_EMAIL_RECONCILED_NOT_DELIVERED";

function staleDeliveries(executor: DatabaseExecutor, tenantId: string, now: Date) {
  const staleBefore = new Date(now.getTime() - EMAIL_PENDING_TIMEOUT_MS);
  return executor.orm.public.UnimedEmailEvent.where(event => and(event.tenantId.eq(tenantId), event.status.eq("SENDING"), event.updatedAt.lte(staleBefore)));
}

export function listUnimedUncertainEmailAttempts(tenantId: string, now = new Date()) {
  return staleDeliveries(db, tenantId, now)
    .select("id", "updatedAt", "subjectSequence")
    .orderBy([event => event.updatedAt.asc(), event => event.id.asc()])
    .limit(30)
    .all();
}

type EmailReconciliation = {
  tenantId: string;
  moduleSessionId: string;
  eventId: string;
  deliveredRecipients: number;
  rejectedRecipients: number;
};

export function reconcileUnimedEmailDelivery(input: EmailReconciliation, now = new Date()) {
  const { tenantId, moduleSessionId, eventId, deliveredRecipients, rejectedRecipients } = input;
  const status = deliveredRecipients === 0 ? "FAILED" : rejectedRecipients > 0 ? "PARTIAL" : "SENT";
  return db.transaction(async tx => {
    // Compare and set against the same condition used by the listing.
    const updated = await staleDeliveries(tx, tenantId, now)
      .where({ id: eventId })
      .updateAndCount({
        status,
        completedAt: now,
        recipientCount: deliveredRecipients,
        rejectedRecipientCount: rejectedRecipients,
        recipientOutcomes: null,
        errorCode: status === "FAILED" ? UNIMED_EMAIL_RECONCILED_NOT_DELIVERED : null,
      });
    if (updated !== 1) return false;

    await tx.orm.public.AuditLog.create({
      action: "RECONCILE_DELIVERY",
      entity: "UnimedEmail",
      entityId: eventId,
      metadata: {
        tenantId,
        accessChannel: "UNIMED_MODULE_PASSWORD",
        accessLevel: "ADMIN",
        moduleSessionId,
        status,
        deliveredRecipients,
        rejectedRecipients,
      },
    });
    return true;
  });
}
