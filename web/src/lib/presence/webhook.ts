import { and, db, type ModelFields, or, type Transaction } from "@/lib/db";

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

type Delivery = ModelFields["PresenceDelivery"];
type DeliveryField = "status" | "providerStatus" | "providerEventAt" | "sentAt" | "deliveredAt" | "bouncedAt" | "complainedAt" | "lastErrorCode";
type DeliveryChanges = { -readonly [Field in DeliveryField]?: Delivery[Field] };

function deliveryUpdate(type: string, occurredAt: Date) {
  const data: DeliveryChanges = {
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

async function lockProviderMessage(tx: Transaction, providerMessageId: string) {
  // Receipt and local confirmation must agree on either linked or queued.
  await tx.query(
    tx.raw.sql`SELECT pg_advisory_xact_lock(${RESEND_LOCK_NAMESPACE}::integer, hashtext(${providerMessageId}))::text AS "locked"`
      .returnsRow({ locked: "pg/text@1" })
      .build(),
  );
}

async function applyProviderEvent(tx: Transaction, deliveryId: string, type: string, occurredAt: Date) {
  const delivery = tx.orm.public.PresenceDelivery.where({ id: deliveryId });
  if (type === "email.opened") {
    await delivery.where(row => or(row.openedAt.isNull(), row.openedAt.lt(occurredAt))).updateAndCount({ openedAt: occurredAt });
    return;
  }
  if (type === "email.clicked") {
    await delivery.where(row => or(row.clickedAt.isNull(), row.clickedAt.lt(occurredAt))).updateAndCount({ clickedAt: occurredAt });
    return;
  }

  const precedingStatuses = deliveryTransitions.slice(0, deliveryTransitions.indexOf(type)).map(event => event.slice("email.".length));
  await delivery
    .where(row =>
      or(
        row.providerEventAt.isNull(),
        row.providerEventAt.lt(occurredAt),
        ...(precedingStatuses.length ? [and(row.providerEventAt.eq(occurredAt), row.providerStatus.in(precedingStatuses))] : []),
      ),
    )
    .updateAndCount(deliveryUpdate(type, occurredAt));
}

export async function confirmPresenceProviderSend(input: { deliveryId: string; providerMessageId: string; attemptCount: number; sentAt: Date }) {
  return db.transaction(
    async tx => {
      await lockProviderMessage(tx, input.providerMessageId);
      const orm = tx.orm.public;
      const confirmed = await orm.PresenceDelivery.where({ id: input.deliveryId, status: "SENDING", attemptCount: input.attemptCount }).updateAndCount({
        status: "SENT",
        providerMessageId: input.providerMessageId,
        providerStatus: null,
        providerEventAt: null,
        sentAt: input.sentAt,
        nextAttemptAt: null,
        lastErrorCode: null,
      });
      if (!confirmed) return false;

      const pending = await orm.PresenceWebhookEvent.where({ providerMessageId: input.providerMessageId, deliveryId: null })
        .where(event => event.createdAt.gt(new Date(input.sentAt.getTime() - UNLINKED_WEBHOOK_RETENTION_MS)))
        .orderBy([event => event.occurredAt.asc(), event => event.id.asc()])
        .select("id", "type", "occurredAt")
        .all();
      if (pending.length) {
        await orm.PresenceWebhookEvent.where({ deliveryId: null })
          .where(event => event.id.in(pending.map(item => item.id)))
          .updateAndCount({ deliveryId: input.deliveryId });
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

  return db.transaction(
    async tx => {
      await lockProviderMessage(tx, providerMessageId);
      const delivery = await tx.orm.public.PresenceDelivery.select("id").first({ providerMessageId });
      const inserted = await tx.orm.public.PresenceWebhookEvent.createAndCount(
        [
          {
            id: input.webhookId,
            deliveryId: delivery?.id ?? null,
            providerMessageId,
            type: input.event.type,
            occurredAt,
          },
        ],
        { onConflict: "skip" },
      );
      if (!inserted) return { kind: "DUPLICATE" as const };
      if (!delivery) return { kind: "PENDING" as const };
      await applyProviderEvent(tx, delivery.id, input.event.type, occurredAt);
      return { kind: "RECORDED" as const };
    },
    { isolationLevel: "ReadCommitted" },
  );
}
