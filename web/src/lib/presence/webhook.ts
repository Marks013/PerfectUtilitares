import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";

// When events share a provider timestamp, the more definitive status wins.
const deliveryTransitions = [
  "email.sent",
  "email.delivery_delayed",
  "email.delivered",
  "email.failed",
  "email.suppressed",
  "email.bounced",
  "email.complained",
] satisfies string[];
const trackedEvents = new Set([...deliveryTransitions, "email.opened", "email.clicked"]);
const RESEND_LOCK_NAMESPACE = 1_379_930_436;
export const UNLINKED_WEBHOOK_RETENTION_MS = 24 * 60 * 60 * 1_000;

export type ResendEmailEvent = {
  type: string;
  created_at: string;
  data: { email_id?: string };
};

export function isResendEmailEvent(value: unknown): value is ResendEmailEvent {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const data = candidate.data;
  return typeof candidate.type === "string" && typeof candidate.created_at === "string" && data !== null && typeof data === "object" && !Array.isArray(data);
}

function deliveryUpdate(type: string, occurredAt: Date) {
  const data: Prisma.PresenceDeliveryUpdateManyMutationInput = {
    providerStatus: type.replace("email.", ""),
    providerEventAt: occurredAt,
  };

  switch (type) {
    case "email.sent":
      data.status = "SENT";
      data.sentAt = occurredAt;
      data.lastErrorCode = null;
      break;
    case "email.delivered":
      data.status = "DELIVERED";
      data.deliveredAt = occurredAt;
      data.lastErrorCode = null;
      break;
    case "email.delivery_delayed":
      data.status = "DELAYED";
      data.lastErrorCode = null;
      break;
    case "email.failed":
      data.status = "FAILED";
      data.lastErrorCode = "PROVIDER_FAILED";
      break;
    case "email.bounced":
      data.status = "BOUNCED";
      data.bouncedAt = occurredAt;
      data.lastErrorCode = "PROVIDER_BOUNCED";
      break;
    case "email.complained":
      data.status = "COMPLAINED";
      data.complainedAt = occurredAt;
      data.lastErrorCode = "PROVIDER_COMPLAINT";
      break;
    case "email.suppressed":
      data.status = "SUPPRESSED";
      data.lastErrorCode = "PROVIDER_SUPPRESSED";
      break;
  }
  return data;
}

async function lockProviderMessage(tx: Prisma.TransactionClient, providerMessageId: string) {
  // Receipt and local confirmation must agree on either linked or queued.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RESEND_LOCK_NAMESPACE}::integer, hashtext(${providerMessageId}))`;
}

async function applyProviderEvent(tx: Prisma.TransactionClient, deliveryId: string, type: string, occurredAt: Date) {
  if (type === "email.opened" || type === "email.clicked") {
    const field = type === "email.opened" ? "openedAt" : "clickedAt";
    await tx.presenceDelivery.updateMany({
      where: { id: deliveryId, OR: [{ [field]: null }, { [field]: { lt: occurredAt } }] },
      data: { [field]: occurredAt },
    });
    return;
  }

  const precedingStatuses = deliveryTransitions.slice(0, deliveryTransitions.indexOf(type)).map(event => event.slice("email.".length));
  await tx.presenceDelivery.updateMany({
    where: {
      id: deliveryId,
      OR: [
        { providerEventAt: null },
        { providerEventAt: { lt: occurredAt } },
        ...(precedingStatuses.length ? [{ providerEventAt: occurredAt, providerStatus: { in: precedingStatuses } }] : []),
      ],
    },
    data: deliveryUpdate(type, occurredAt),
  });
}

export async function confirmPresenceProviderSend(input: { deliveryId: string; providerMessageId: string; attemptCount: number; sentAt: Date }) {
  return prisma.$transaction(
    async tx => {
      await lockProviderMessage(tx, input.providerMessageId);
      const confirmed = await tx.presenceDelivery.updateMany({
        where: { id: input.deliveryId, status: "SENDING", attemptCount: input.attemptCount },
        data: {
          status: "SENT",
          providerMessageId: input.providerMessageId,
          providerStatus: null,
          providerEventAt: null,
          sentAt: input.sentAt,
          nextAttemptAt: null,
          lastErrorCode: null,
        },
      });
      if (!confirmed.count) return false;

      const pending = await tx.presenceWebhookEvent.findMany({
        where: {
          providerMessageId: input.providerMessageId,
          deliveryId: null,
          createdAt: { gt: new Date(input.sentAt.getTime() - UNLINKED_WEBHOOK_RETENTION_MS) },
        },
        orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
        select: { id: true, type: true, occurredAt: true },
      });
      if (pending.length) {
        await tx.presenceWebhookEvent.updateMany({
          where: { id: { in: pending.map(event => event.id) }, deliveryId: null },
          data: { deliveryId: input.deliveryId },
        });
        for (const event of pending) {
          if (trackedEvents.has(event.type)) {
            await applyProviderEvent(tx, input.deliveryId, event.type, event.occurredAt);
          }
        }
      }
      return true;
    },
    { isolationLevel: "ReadCommitted" },
  );
}

export async function recordPresenceResendEvent(input: { webhookId: string; event: ResendEmailEvent }) {
  if (!trackedEvents.has(input.event.type)) return { kind: "IGNORED" as const };

  const providerMessageId = input.event.data.email_id;
  const occurredAt = new Date(input.event.created_at);
  if (typeof providerMessageId !== "string" || !providerMessageId.trim() || providerMessageId.length > 200 || Number.isNaN(occurredAt.getTime())) {
    return { kind: "INVALID_EVENT" as const };
  }

  return prisma.$transaction(
    async tx => {
      await lockProviderMessage(tx, providerMessageId);
      const delivery = await tx.presenceDelivery.findFirst({
        where: { providerMessageId },
        select: { id: true },
      });
      const inserted = await tx.presenceWebhookEvent.createMany({
        data: [
          {
            id: input.webhookId,
            deliveryId: delivery?.id ?? null,
            providerMessageId,
            type: input.event.type,
            occurredAt,
          },
        ],
        skipDuplicates: true,
      });
      if (!inserted.count) return { kind: "DUPLICATE" as const };
      if (!delivery) return { kind: "PENDING" as const };
      await applyProviderEvent(tx, delivery.id, input.event.type, occurredAt);
      return { kind: "RECORDED" as const };
    },
    { isolationLevel: "ReadCommitted" },
  );
}
