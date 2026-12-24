import type { ModelAccessor } from "@prisma/orm-postgres/orm-client";
import * as Sentry from "@sentry/nextjs";
import type { Contract } from "@/generated/contract/contract.d.ts";
import { sendPresenceInvitationEmail, sendPresenceReminderEmail } from "@/lib/email/resend";
import { and, type DatabaseExecutor, db, or } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { derivePresenceInvitationToken, derivePresenceShortCode, hashPresenceSecret } from "@/lib/presence/tokens";
import { confirmPresenceProviderSend } from "@/lib/presence/webhook";

const SENDING_STALE_MS = 5 * 60 * 1_000;
// Resend retains idempotency keys for 24 hours. Leave time for retry settlement.
const IDEMPOTENT_RETRY_WINDOW_MS = 23 * 60 * 60 * 1_000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1_000;
const REMINDER_GUEST_PAGE_SIZE = 250;

type DeliveryResult = {
  deliveryId: string | null;
  guestId: string;
  status: "SENT" | "FAILED" | "SKIPPED" | "SENDING";
  reason?: "EMAIL_REQUIRED" | "ALREADY_SENT";
};

function shortInvitationUrl(baseUrl: string, code: string) {
  return new URL(`/p/${code}`, baseUrl).toString();
}

function eventDateLabel(startsAt: Date, timeZone: string) {
  return new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "full",
    timeStyle: "short",
    timeZone,
  }).format(startsAt);
}

function deliveryErrorCode(error: unknown) {
  if (!(error instanceof Error)) return "DELIVERY_FAILED";
  if (!/^RESEND_[A-Z0-9_]+$/.test(error.message)) return "DELIVERY_FAILED";
  return error.message.slice(0, 120);
}

function retryAt(attemptCount: number, now: Date) {
  const delay = Math.min(60_000 * 2 ** Math.max(0, attemptCount - 1), MAX_RETRY_DELAY_MS);
  return new Date(now.getTime() + delay);
}

type DeliveryRow = ModelAccessor<Contract, "PresenceDelivery">;
type EventRow = ModelAccessor<Contract, "PresenceEvent">;

function retryWindowStart(now: Date) {
  return new Date(now.getTime() - IDEMPOTENT_RETRY_WINDOW_MS);
}

function recoverableSending(row: DeliveryRow, now: Date) {
  return and(row.status.eq("SENDING"), row.createdAt.gte(retryWindowStart(now)), row.lastAttemptAt.lte(new Date(now.getTime() - SENDING_STALE_MS)));
}

const eligibleRecipient = (row: DeliveryRow) => or(row.lastErrorCode.isNull(), row.lastErrorCode.notIn(["RECIPIENT_CHANGED", "INVITATION_CHANGED"]));

const openEvent = (event: EventRow, now: Date) => and(event.status.eq("PUBLISHED"), event.confirmationDeadline.gt(now));

const openDeliveryEvent = (now: Date) => (row: DeliveryRow) => row.event.some(event => openEvent(event, now));

const eligibleReminder = (row: DeliveryRow) =>
  or(
    row.kind.neq("REMINDER"),
    row.guest.some(guest => guest.rsvpStatus.eq("PENDING")),
  );

/** A tentativa que este processo reservou, desde que o evento e o lembrete continuem valendo. */
function claimedAttempt(executor: DatabaseExecutor, delivery: { id: string; attemptCount: number }, now: Date) {
  return executor.orm.public.PresenceDelivery.where({ id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount })
    .where(openDeliveryEvent(new Date(Math.max(now.getTime(), Date.now()))))
    .where(eligibleReminder);
}

async function processPresenceDelivery(deliveryId: string, baseUrl: string, actorUserId: string | null, now = new Date()): Promise<DeliveryResult> {
  const claimed = await db.orm.public.PresenceDelivery.where({ id: deliveryId, providerMessageId: null })
    .where(openDeliveryEvent(now))
    .where(eligibleRecipient)
    .where(eligibleReminder)
    .where(row =>
      or(
        row.status.eq("PENDING"),
        and(row.status.eq("FAILED"), row.createdAt.gte(retryWindowStart(now)), or(row.nextAttemptAt.isNull(), row.nextAttemptAt.lte(now))),
        recoverableSending(row, now),
      ),
    )
    .updateAndCount((row, { fns }) => ({
      status: "SENDING",
      attemptCount: fns.raw`${row.attemptCount} + 1`.returns("pg/int4@1"),
      lastAttemptAt: now,
      nextAttemptAt: null,
      lastErrorCode: null,
    }));

  const delivery = await db.orm.public.PresenceDelivery.select("id", "eventId", "guestId", "idempotencyKey", "kind", "status", "attemptCount")
    .include("guest", guest => guest.select("id", "name", "email", "guestSlug", "tokenHash", "shortCodeHash", "tokenRevokedAt", "accessVersion"))
    .include("event", event => event.select("eventSlug", "title", "startsAt", "venueName", "timeZone"))
    .first({ id: deliveryId });
  if (!delivery?.guestId || !delivery.guest || !delivery.event) {
    if (delivery && claimed) {
      requireRecord(
        await db.orm.public.PresenceDelivery.where({ id: delivery.id }).select("id").updateFirst({ status: "FAILED", lastErrorCode: "GUEST_UNAVAILABLE" }),
      );
    }
    return { deliveryId, guestId: delivery?.guestId ?? "", status: "SKIPPED" };
  }
  const guest = delivery.guest;
  if (claimed === 0) {
    const alreadySent = delivery.status === "SENT" || delivery.status === "DELIVERED";

    return {
      deliveryId,
      guestId: delivery.guestId,
      status: alreadySent ? "SENT" : "SENDING",
      reason: alreadySent ? "ALREADY_SENT" : undefined,
    };
  }

  if (delivery.status !== "SENDING") {
    return { deliveryId, guestId: delivery.guestId, status: "SKIPPED" };
  }

  if (!guest.email) {
    await db.orm.public.PresenceDelivery.where({ id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount }).updateAndCount({
      status: "FAILED",
      lastErrorCode: "EMAIL_REQUIRED",
    });
    return {
      deliveryId,
      guestId: delivery.guestId,
      status: "SKIPPED",
      reason: "EMAIL_REQUIRED",
    };
  }

  const token = derivePresenceInvitationToken(delivery.id);
  const shortCode = derivePresenceShortCode(delivery.id);
  const inviteUrl = shortInvitationUrl(baseUrl, shortCode);
  const nextTokenHash = hashPresenceSecret(token);
  const nextShortCodeHash = hashPresenceSecret(shortCode);
  let providerMessageId: string;
  let accessPrepared = false;

  try {
    accessPrepared = await db.transaction(async tx => {
      const prepared = await tx.orm.public.PresenceGuest.where({ id: guest.id, email: guest.email, accessVersion: guest.accessVersion }).updateAndCount(
        (row, { fns }) => ({
          tokenHash: nextTokenHash,
          shortCodeHash: nextShortCodeHash,
          tokenRevokedAt: null,
          accessVersion: fns.raw`${row.accessVersion} + 1`.returns("pg/int4@1"),
        }),
      );
      if (!prepared) return false;

      const active = await claimedAttempt(tx, delivery, now).select("id").first();
      if (!active) throw new Error("PRESENCE_DELIVERY_NO_LONGER_ACTIVE");

      await tx.orm.public.PresenceGuestSession.where({ guestId: guest.id, revokedAt: null }).updateAndCount({ revokedAt: now });
      return true;
    });
    if (!accessPrepared) {
      await db.orm.public.PresenceDelivery.where({ id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount }).updateAndCount({
        status: "FAILED",
        lastErrorCode: "INVITATION_CHANGED",
        nextAttemptAt: null,
      });
      return { deliveryId, guestId: delivery.guestId, status: "SKIPPED" };
    }

    const stillOpen = await claimedAttempt(db, delivery, now).select("id").first();
    if (!stillOpen) throw new Error("PRESENCE_DELIVERY_NO_LONGER_ACTIVE");

    const sendEmail = delivery.kind === "REMINDER" ? sendPresenceReminderEmail : sendPresenceInvitationEmail;
    providerMessageId = await sendEmail({
      to: guest.email,
      name: guest.name,
      eventTitle: delivery.event.title,
      eventDate: eventDateLabel(delivery.event.startsAt, delivery.event.timeZone),
      venueName: delivery.event.venueName,
      inviteUrl,
      idempotencyKey: `presence/${delivery.id}`,
    });
  } catch (error) {
    const errorCode = deliveryErrorCode(error);
    try {
      if (accessPrepared)
        await db.transaction(async transaction => {
          const rollback = await transaction.orm.public.PresenceGuest.where({
            id: guest.id,
            tokenHash: nextTokenHash,
            shortCodeHash: nextShortCodeHash,
            accessVersion: guest.accessVersion + 1,
          }).updateAndCount({
            tokenHash: guest.tokenHash,
            shortCodeHash: guest.shortCodeHash,
            tokenRevokedAt: guest.tokenRevokedAt,
            accessVersion: guest.accessVersion,
          });
          if (rollback > 0) {
            await transaction.orm.public.PresenceGuestSession.where({ guestId: guest.id, revokedAt: now }).updateAndCount({ revokedAt: null });
          }
        });
    } catch {
      Sentry.captureMessage("Presence access rollback failed", {
        level: "error",
        tags: { presenceDeliveryId: delivery.id, presenceEventId: delivery.eventId },
      });
    }
    await db.orm.public.PresenceDelivery.where({ id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount }).updateAndCount({
      status: "FAILED",
      lastErrorCode: errorCode,
      nextAttemptAt: retryAt(delivery.attemptCount, now),
    });
    Sentry.captureMessage("Presence email delivery failed", {
      level: "error",
      tags: {
        presenceDeliveryId: delivery.id,
        presenceEventId: delivery.eventId,
        errorCode,
      },
    });
    return { deliveryId, guestId: delivery.guestId, status: "FAILED" };
  }

  const sentAt = new Date();
  try {
    const confirmed = await confirmPresenceProviderSend({
      deliveryId: delivery.id,
      attemptCount: delivery.attemptCount,
      providerMessageId,
      sentAt,
    });
    if (!confirmed) return { deliveryId, guestId: delivery.guestId, status: "SKIPPED" };
  } catch {
    Sentry.captureMessage("Presence delivery confirmation will retry", {
      level: "error",
      tags: { presenceDeliveryId: delivery.id, presenceEventId: delivery.eventId },
    });
    return { deliveryId, guestId: delivery.guestId, status: "SENDING" };
  }
  try {
    await db.orm.public.PresenceActivity.create({
      eventId: delivery.eventId,
      guestId: guest.id,
      actorUserId,
      action: delivery.kind === "REMINDER" ? "SEND_REMINDER" : "SEND_INVITATION",
      entityType: "PresenceDelivery",
      entityId: delivery.id,
    });
  } catch {
    Sentry.captureMessage("Presence delivery audit failed", {
      level: "error",
      tags: { presenceDeliveryId: delivery.id, presenceEventId: delivery.eventId },
    });
  }
  return { deliveryId, guestId: delivery.guestId, status: "SENT" };
}

/**
 * Records the missing deliveries in one write and returns the ids in input order.
 * The unique (event, idempotency key) rule leaves repeated requests untouched.
 */
async function ensureDeliveries(eventId: string, rows: Array<{ guestId: string; idempotencyKey: string; kind?: "REMINDER" }>) {
  if (rows.length === 0) return [];
  await db.orm.public.PresenceDelivery.createAndCount(
    rows.map(row => ({ eventId, ...row })),
    { onConflict: "skip" },
  );
  const stored = await db.orm.public.PresenceDelivery.where({ eventId })
    .where(delivery => delivery.idempotencyKey.in(rows.map(row => row.idempotencyKey)))
    .select("id", "idempotencyKey")
    .all();
  const ids = new Map(stored.map(row => [row.idempotencyKey, row.id]));
  return rows.flatMap(row => ids.get(row.idempotencyKey) ?? []);
}

export async function deliverPresenceInvitations(input: {
  eventId: string;
  tenantId: string;
  actorUserId: string;
  guestIds: string[];
  requestId: string;
  baseUrl: string;
}) {
  const guestIds = [...new Set(input.guestIds)];
  const event = await db.orm.public.PresenceEvent.select("id", "status", "confirmationDeadline")
    .include("guests", guests => guests.where(guest => guest.id.in(guestIds)).select("id", "email"))
    .first({ id: input.eventId, tenantId: input.tenantId });
  if (!event) return { kind: "EVENT_NOT_FOUND" as const };
  if (event.status !== "PUBLISHED") {
    return { kind: "EVENT_NOT_PUBLISHED" as const };
  }
  if (event.confirmationDeadline <= new Date()) {
    return { kind: "CONFIRMATION_CLOSED" as const };
  }

  const guestsById = new Map(event.guests.map(guest => [guest.id, guest]));
  const results: DeliveryResult[] = [];
  const pending: Array<{ guestId: string; idempotencyKey: string }> = [];
  for (const guestId of guestIds) {
    const guest = guestsById.get(guestId);
    if (!guest?.email) {
      results.push({
        deliveryId: null,
        guestId,
        status: "SKIPPED",
        reason: "EMAIL_REQUIRED",
      });
      continue;
    }
    pending.push({ guestId, idempotencyKey: `invite:${input.requestId}:${guestId}` });
  }
  const deliveryIds = await ensureDeliveries(event.id, pending);

  for (let index = 0; index < deliveryIds.length; index += 5) {
    const chunk = deliveryIds.slice(index, index + 5);
    results.push(...(await Promise.all(chunk.map(deliveryId => processPresenceDelivery(deliveryId, input.baseUrl, input.actorUserId)))));
  }
  return { kind: "OK" as const, results };
}

export async function retryPresenceInvitation(input: { eventId: string; deliveryId: string; tenantId: string; actorUserId: string; baseUrl: string }) {
  const now = new Date();
  const delivery = await db.orm.public.PresenceDelivery.where({ id: input.deliveryId, eventId: input.eventId })
    .where(row => row.event.some(event => event.tenantId.eq(input.tenantId)))
    .select("id", "status", "createdAt", "providerMessageId", "lastErrorCode")
    .include("event", event => event.select("status", "confirmationDeadline"))
    .first();
  if (!delivery?.event) return { kind: "DELIVERY_NOT_FOUND" as const };
  if (delivery.event.status !== "PUBLISHED" || delivery.event.confirmationDeadline <= now) {
    return { kind: "EVENT_CLOSED" as const };
  }
  if (delivery.lastErrorCode === "RECIPIENT_CHANGED" || delivery.lastErrorCode === "INVITATION_CHANGED") {
    return { kind: "DELIVERY_RECIPIENT_CHANGED" as const };
  }
  if (delivery.status === "SENT" || delivery.status === "DELIVERED") {
    return { kind: "ALREADY_SENT" as const };
  }
  if (delivery.providerMessageId || delivery.createdAt < retryWindowStart(now)) {
    return { kind: "DELIVERY_UNCONFIRMED" as const };
  }
  if (delivery.status === "SENDING") return { kind: "DELIVERY_BUSY" as const };

  const reset = await db.orm.public.PresenceDelivery.where({
    id: delivery.id,
    status: delivery.status,
    lastErrorCode: delivery.lastErrorCode,
    providerMessageId: null,
  })
    .where(row => row.event.some(event => and(openEvent(event, new Date()), event.tenantId.eq(input.tenantId))))
    .where(eligibleReminder)
    .updateAndCount({ status: "PENDING", nextAttemptAt: null });
  if (!reset) {
    const current = await db.orm.public.PresenceEvent.select("status", "confirmationDeadline").first({ id: input.eventId, tenantId: input.tenantId });
    return current && (current.status !== "PUBLISHED" || current.confirmationDeadline <= new Date())
      ? { kind: "EVENT_CLOSED" as const }
      : { kind: "DELIVERY_BUSY" as const };
  }
  const result = await processPresenceDelivery(delivery.id, input.baseUrl, input.actorUserId);
  return { kind: "OK" as const, result };
}

export async function processDuePresenceReminders(input: { baseUrl: string; now?: Date; eventLimit?: number; guestPageSize?: number }) {
  const now = input.now ?? new Date();
  const guestPageSize = Math.min(Math.max(input.guestPageSize ?? REMINDER_GUEST_PAGE_SIZE, 1), REMINDER_GUEST_PAGE_SIZE);
  const events = await db.orm.public.PresenceEvent.where({ status: "PUBLISHED", reminderProcessedAt: null })
    .where(event => and(event.reminderAt.lte(now), event.confirmationDeadline.gt(now)))
    .select("id", "reminderAt")
    .orderBy(event => event.reminderAt.asc())
    .limit(input.eventLimit ?? 10)
    .all();

  let sent = 0;
  let failed = 0;
  for (const event of events) {
    const reminderKey = event.reminderAt?.toISOString() ?? "unscheduled";
    let cursor: string | undefined;
    while (true) {
      const pending = db.orm.public.PresenceGuest.where({ eventId: event.id, rsvpStatus: "PENDING" })
        .where(guest => guest.email.isNotNull())
        .select("id")
        .orderBy(guest => guest.id.asc());
      // O cursor é exclusivo: a página começa depois do último convidado tratado.
      const guests = await (cursor ? pending.cursor({ id: cursor }) : pending).limit(guestPageSize).all();
      if (guests.length === 0) break;

      const deliveryIds = await ensureDeliveries(
        event.id,
        guests.map(guest => ({
          guestId: guest.id,
          idempotencyKey: `reminder:${reminderKey}:${guest.id}`,
          kind: "REMINDER" as const,
        })),
      );

      for (let index = 0; index < deliveryIds.length; index += 5) {
        const results = await Promise.all(deliveryIds.slice(index, index + 5).map(id => processPresenceDelivery(id, input.baseUrl, null, now)));
        sent += results.filter(result => result.status === "SENT").length;
        failed += results.filter(result => result.status === "FAILED").length;
      }

      cursor = guests.at(-1)?.id;
      if (guests.length < guestPageSize) break;
    }

    await db.orm.public.PresenceEvent.where({ id: event.id, reminderAt: event.reminderAt, reminderProcessedAt: null }).updateAndCount({
      reminderProcessedAt: now,
    });
  }

  return { events: events.length, sent, failed };
}

export async function retryDuePresenceDeliveries(input: { baseUrl: string; now?: Date; limit?: number }) {
  const now = input.now ?? new Date();
  const deliveries = await db.orm.public.PresenceDelivery.where({ providerMessageId: null })
    .where(openDeliveryEvent(now))
    .where(eligibleRecipient)
    .where(row =>
      or(
        and(row.status.eq("PENDING"), row.createdAt.gte(retryWindowStart(now))),
        and(row.status.eq("FAILED"), row.nextAttemptAt.lte(now), row.createdAt.gte(retryWindowStart(now))),
        recoverableSending(row, now),
      ),
    )
    .select("id", "guestId")
    .orderBy([row => row.lastAttemptAt.asc(), row => row.id.asc()])
    .limit(input.limit ?? 50)
    .all();
  // Each send rotates the guest's link, so one guest's deliveries must take turns:
  // in parallel the loser ends as INVITATION_CHANGED and is never retried.
  const byGuest = new Map<string, string[]>();
  for (const { id, guestId } of deliveries) {
    const key = guestId ?? id;
    byGuest.set(key, [...(byGuest.get(key) ?? []), id]);
  }
  const queues = [...byGuest.values()];
  const results: DeliveryResult[] = [];
  for (let index = 0; index < queues.length; index += 5) {
    const chunk = await Promise.all(
      queues.slice(index, index + 5).map(async ids => {
        const outcomes: DeliveryResult[] = [];
        for (const id of ids) {
          outcomes.push(await processPresenceDelivery(id, input.baseUrl, null, now));
        }
        return outcomes;
      }),
    );
    results.push(...chunk.flat());
  }
  return {
    processed: results.length,
    sent: results.filter(result => result.status === "SENT").length,
    failed: results.filter(result => result.status === "FAILED").length,
  };
}
