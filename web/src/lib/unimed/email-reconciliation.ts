import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

export const EMAIL_PENDING_TIMEOUT_MS = 5 * 60_000;
export const UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED = "UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED";
export const UNIMED_EMAIL_RECONCILED_NOT_DELIVERED = "UNIMED_EMAIL_RECONCILED_NOT_DELIVERED";

function staleDeliveries(tenantId: string, now: Date) {
  return {
    tenantId,
    status: "SENDING",
    updatedAt: { lte: new Date(now.getTime() - EMAIL_PENDING_TIMEOUT_MS) },
  };
}

export function listUnimedUncertainEmailAttempts(tenantId: string, now = new Date()) {
  return prisma.unimedEmailEvent.findMany({
    where: staleDeliveries(tenantId, now),
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: 30,
    select: { id: true, updatedAt: true, subjectSequence: true },
  });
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
  return prisma.$transaction(async (tx) => {
    // Compare and set against the same condition used by the listing.
    const updated = await tx.unimedEmailEvent.updateMany({
      where: { ...staleDeliveries(tenantId, now), id: eventId },
      data: {
        status,
        completedAt: now,
        recipientCount: deliveredRecipients,
        rejectedRecipientCount: rejectedRecipients,
        recipientOutcomes: Prisma.DbNull,
        errorCode: status === "FAILED" ? UNIMED_EMAIL_RECONCILED_NOT_DELIVERED : null,
      },
    });
    if (updated.count !== 1) return false;

    await tx.auditLog.create({
      data: {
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
      },
    });
    return true;
  });
}
