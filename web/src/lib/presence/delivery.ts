import * as Sentry from "@sentry/nextjs";
import {
  sendPresenceInvitationEmail,
  sendPresenceReminderEmail,
} from "@/lib/email/resend";
import { prisma } from "@/lib/prisma";
import {
  derivePresenceInvitationToken,
  derivePresenceShortCode,
  hashPresenceSecret,
} from "@/lib/presence/tokens";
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
  const delay = Math.min(
    60_000 * 2 ** Math.max(0, attemptCount - 1),
    MAX_RETRY_DELAY_MS,
  );
  return new Date(now.getTime() + delay);
}

function retryWindow(now: Date) {
  return { gte: new Date(now.getTime() - IDEMPOTENT_RETRY_WINDOW_MS) };
}

function recoverableSending(now: Date) {
  return {
    status: "SENDING" as const,
    createdAt: retryWindow(now),
    lastAttemptAt: { lte: new Date(now.getTime() - SENDING_STALE_MS) },
  };
}

const eligibleRecipient = {
  OR: [
    { lastErrorCode: null },
    { lastErrorCode: { notIn: ["RECIPIENT_CHANGED", "INVITATION_CHANGED"] } },
  ],
};

const openDeliveryEvent = (now: Date) => ({
  status: "PUBLISHED" as const,
  confirmationDeadline: { gt: now },
});

const eligibleReminder = {
  OR: [
    { kind: { not: "REMINDER" as const } },
    { guest: { rsvpStatus: "PENDING" as const } },
  ],
};

async function processPresenceDelivery(
  deliveryId: string,
  baseUrl: string,
  actorUserId: string | null,
  now = new Date(),
): Promise<DeliveryResult> {
  const claimed = await prisma.presenceDelivery.updateMany({
    where: {
      id: deliveryId,
      providerMessageId: null,
      event: openDeliveryEvent(now),
      AND: [eligibleRecipient, eligibleReminder],
      OR: [
        { status: "PENDING" },
        {
          status: "FAILED",
          createdAt: retryWindow(now),
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
        },
        recoverableSending(now),
      ],
    },
    data: {
      status: "SENDING",
      attemptCount: { increment: 1 },
      lastAttemptAt: now,
      nextAttemptAt: null,
      lastErrorCode: null,
    },
  });

  const delivery = await prisma.presenceDelivery.findUnique({
    where: { id: deliveryId },
    select: {
      id: true,
      eventId: true,
      guestId: true,
      idempotencyKey: true,
      kind: true,
      status: true,
      attemptCount: true,
      guest: {
        select: {
          id: true,
          name: true,
          email: true,
          guestSlug: true,
          tokenHash: true,
          shortCodeHash: true,
          tokenRevokedAt: true,
          accessVersion: true,
        },
      },
      event: {
        select: {
          eventSlug: true,
          title: true,
          startsAt: true,
          venueName: true,
          timeZone: true,
        },
      },
    },
  });
  if (!delivery?.guestId || !delivery.guest) {
    if (delivery && claimed.count) {
      await prisma.presenceDelivery.update({
        where: { id: delivery.id },
        data: { status: "FAILED", lastErrorCode: "GUEST_UNAVAILABLE" },
      });
    }
    return { deliveryId, guestId: delivery?.guestId ?? "", status: "SKIPPED" };
  }
  const guest = delivery.guest;
  if (claimed.count === 0) {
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
    await prisma.presenceDelivery.updateMany({
      where: { id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount },
      data: { status: "FAILED", lastErrorCode: "EMAIL_REQUIRED" },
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
    accessPrepared = await prisma.$transaction(async (tx) => {
      const prepared = await tx.presenceGuest.updateMany({
        where: { id: guest.id, email: guest.email, accessVersion: guest.accessVersion },
        data: {
          tokenHash: nextTokenHash,
          shortCodeHash: nextShortCodeHash,
          tokenRevokedAt: null,
          accessVersion: { increment: 1 },
        },
      });
      if (!prepared.count) return false;

      const active = await tx.presenceDelivery.findUnique({
        where: {
          id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount,
          event: openDeliveryEvent(new Date(Math.max(now.getTime(), Date.now()))),
          AND: [eligibleReminder],
        },
        select: { id: true },
      });
      if (!active) throw new Error("PRESENCE_DELIVERY_NO_LONGER_ACTIVE");

      await tx.presenceGuestSession.updateMany({
        where: { guestId: guest.id, revokedAt: null },
        data: { revokedAt: now },
      });
      return true;
    });
    if (!accessPrepared) {
      await prisma.presenceDelivery.updateMany({
        where: { id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount },
        data: { status: "FAILED", lastErrorCode: "INVITATION_CHANGED", nextAttemptAt: null },
      });
      return { deliveryId, guestId: delivery.guestId, status: "SKIPPED" };
    }

    const stillOpen = await prisma.presenceDelivery.findUnique({
      where: {
        id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount,
        event: openDeliveryEvent(new Date(Math.max(now.getTime(), Date.now()))),
        AND: [eligibleReminder],
      },
      select: { id: true },
    });
    if (!stillOpen) throw new Error("PRESENCE_DELIVERY_NO_LONGER_ACTIVE");

    const sendEmail =
      delivery.kind === "REMINDER"
        ? sendPresenceReminderEmail
        : sendPresenceInvitationEmail;
    providerMessageId = await sendEmail({
      to: guest.email,
      name: guest.name,
      eventTitle: delivery.event.title,
      eventDate: eventDateLabel(
        delivery.event.startsAt,
        delivery.event.timeZone,
      ),
      venueName: delivery.event.venueName,
      inviteUrl,
      idempotencyKey: `presence/${delivery.id}`,
    });
  } catch (error) {
    const errorCode = deliveryErrorCode(error);
    try {
      if (accessPrepared) await prisma.$transaction(async (transaction) => {
          const rollback = await transaction.presenceGuest.updateMany({
            where: {
              id: guest.id,
              tokenHash: nextTokenHash,
              shortCodeHash: nextShortCodeHash,
              accessVersion: guest.accessVersion + 1,
            },
            data: {
              tokenHash: guest.tokenHash,
              shortCodeHash: guest.shortCodeHash,
              tokenRevokedAt: guest.tokenRevokedAt,
              accessVersion: guest.accessVersion,
            },
          });
          if (rollback.count > 0) {
            await transaction.presenceGuestSession.updateMany({
              where: { guestId: guest.id, revokedAt: now },
              data: { revokedAt: null },
            });
          }
      });
    } catch {
      Sentry.captureMessage("Presence access rollback failed", {
        level: "error",
        tags: { presenceDeliveryId: delivery.id, presenceEventId: delivery.eventId },
      });
    }
    await prisma.presenceDelivery.updateMany({
      where: { id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount },
      data: {
        status: "FAILED",
        lastErrorCode: errorCode,
        nextAttemptAt: retryAt(delivery.attemptCount, now),
      },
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
      deliveryId: delivery.id, attemptCount: delivery.attemptCount, providerMessageId, sentAt,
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
    await prisma.presenceActivity.create({
      data: {
        eventId: delivery.eventId,
        guestId: guest.id,
        actorUserId,
        action: delivery.kind === "REMINDER" ? "SEND_REMINDER" : "SEND_INVITATION",
        entityType: "PresenceDelivery",
        entityId: delivery.id,
      },
    });
  } catch {
    Sentry.captureMessage("Presence delivery audit failed", {
      level: "error",
      tags: { presenceDeliveryId: delivery.id, presenceEventId: delivery.eventId },
    });
  }
  return { deliveryId, guestId: delivery.guestId, status: "SENT" };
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
  const event = await prisma.presenceEvent.findFirst({
    where: { id: input.eventId, tenantId: input.tenantId },
    select: {
      id: true,
      status: true,
      confirmationDeadline: true,
      guests: {
        where: { id: { in: guestIds } },
        select: { id: true, email: true },
      },
    },
  });
  if (!event) return { kind: "EVENT_NOT_FOUND" as const };
  if (event.status !== "PUBLISHED") {
    return { kind: "EVENT_NOT_PUBLISHED" as const };
  }
  if (event.confirmationDeadline <= new Date()) {
    return { kind: "CONFIRMATION_CLOSED" as const };
  }

  const guestsById = new Map(event.guests.map((guest) => [guest.id, guest]));
  const results: DeliveryResult[] = [];
  const deliveryIds: string[] = [];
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
    const idempotencyKey = `invite:${input.requestId}:${guestId}`;
    const delivery = await prisma.presenceDelivery.upsert({
      where: {
        eventId_idempotencyKey: { eventId: event.id, idempotencyKey },
      },
      create: { eventId: event.id, guestId, idempotencyKey },
      update: {},
      select: { id: true },
    });
    deliveryIds.push(delivery.id);
  }

  for (let index = 0; index < deliveryIds.length; index += 5) {
    const chunk = deliveryIds.slice(index, index + 5);
    results.push(
      ...(await Promise.all(
        chunk.map((deliveryId) =>
          processPresenceDelivery(deliveryId, input.baseUrl, input.actorUserId),
        ),
      )),
    );
  }
  return { kind: "OK" as const, results };
}

export async function retryPresenceInvitation(input: {
  eventId: string;
  deliveryId: string;
  tenantId: string;
  actorUserId: string;
  baseUrl: string;
}) {
  const now = new Date();
  const delivery = await prisma.presenceDelivery.findFirst({
    where: {
      id: input.deliveryId,
      eventId: input.eventId,
      event: { tenantId: input.tenantId },
    },
    select: {
      id: true, status: true, createdAt: true, providerMessageId: true, lastErrorCode: true,
      event: { select: { status: true, confirmationDeadline: true } },
    },
  });
  if (!delivery) return { kind: "DELIVERY_NOT_FOUND" as const };
  if (delivery.event.status !== "PUBLISHED" || delivery.event.confirmationDeadline <= now) {
    return { kind: "EVENT_CLOSED" as const };
  }
  if (delivery.lastErrorCode === "RECIPIENT_CHANGED" || delivery.lastErrorCode === "INVITATION_CHANGED") {
    return { kind: "DELIVERY_RECIPIENT_CHANGED" as const };
  }
  if (delivery.status === "SENT" || delivery.status === "DELIVERED") {
    return { kind: "ALREADY_SENT" as const };
  }
  if (delivery.providerMessageId || delivery.createdAt < retryWindow(now).gte) {
    return { kind: "DELIVERY_UNCONFIRMED" as const };
  }
  if (delivery.status === "SENDING") return { kind: "DELIVERY_BUSY" as const };

  const reset = await prisma.presenceDelivery.updateMany({
    where: {
      id: delivery.id, status: delivery.status, lastErrorCode: delivery.lastErrorCode, providerMessageId: null,
      event: { ...openDeliveryEvent(new Date()), tenantId: input.tenantId },
      AND: [eligibleReminder],
    },
    data: { status: "PENDING", nextAttemptAt: null },
  });
  if (!reset.count) {
    const current = await prisma.presenceEvent.findFirst({
      where: { id: input.eventId, tenantId: input.tenantId },
      select: { status: true, confirmationDeadline: true },
    });
    return current && (current.status !== "PUBLISHED" || current.confirmationDeadline <= new Date())
      ? { kind: "EVENT_CLOSED" as const }
      : { kind: "DELIVERY_BUSY" as const };
  }
  const result = await processPresenceDelivery(
    delivery.id,
    input.baseUrl,
    input.actorUserId,
  );
  return { kind: "OK" as const, result };
}

export async function processDuePresenceReminders(input: {
  baseUrl: string;
  now?: Date;
  eventLimit?: number;
  guestPageSize?: number;
}) {
  const now = input.now ?? new Date();
  const guestPageSize = Math.min(
    Math.max(input.guestPageSize ?? REMINDER_GUEST_PAGE_SIZE, 1),
    REMINDER_GUEST_PAGE_SIZE,
  );
  const events = await prisma.presenceEvent.findMany({
    where: {
      status: "PUBLISHED",
      reminderAt: { lte: now },
      reminderProcessedAt: null,
      confirmationDeadline: { gt: now },
    },
    select: {
      id: true,
      reminderAt: true,
    },
    orderBy: { reminderAt: "asc" },
    take: input.eventLimit ?? 10,
  });

  let sent = 0;
  let failed = 0;
  for (const event of events) {
    const reminderKey = event.reminderAt?.toISOString() ?? "unscheduled";
    let cursor: string | undefined;
    while (true) {
      const guests = await prisma.presenceGuest.findMany({
        where: {
          eventId: event.id,
          rsvpStatus: "PENDING",
          email: { not: null },
        },
        select: { id: true },
        orderBy: { id: "asc" },
        take: guestPageSize,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (guests.length === 0) break;

      const deliveryIds: string[] = [];
      for (const guest of guests) {
        const idempotencyKey = `reminder:${reminderKey}:${guest.id}`;
        const delivery = await prisma.presenceDelivery.upsert({
          where: {
            eventId_idempotencyKey: { eventId: event.id, idempotencyKey },
          },
          create: {
            eventId: event.id,
            guestId: guest.id,
            idempotencyKey,
            kind: "REMINDER",
          },
          update: {},
          select: { id: true },
        });
        deliveryIds.push(delivery.id);
      }

      for (let index = 0; index < deliveryIds.length; index += 5) {
        const results = await Promise.all(
          deliveryIds
            .slice(index, index + 5)
            .map((id) => processPresenceDelivery(id, input.baseUrl, null, now)),
        );
        sent += results.filter((result) => result.status === "SENT").length;
        failed += results.filter((result) => result.status === "FAILED").length;
      }

      cursor = guests.at(-1)?.id;
      if (guests.length < guestPageSize) break;
    }

    await prisma.presenceEvent.updateMany({
      where: {
        id: event.id,
        reminderAt: event.reminderAt,
        reminderProcessedAt: null,
      },
      data: { reminderProcessedAt: now },
    });
  }

  return { events: events.length, sent, failed };
}

export async function retryDuePresenceDeliveries(input: {
  baseUrl: string;
  now?: Date;
  limit?: number;
}) {
  const now = input.now ?? new Date();
  const deliveries = await prisma.presenceDelivery.findMany({
    where: {
      event: { status: "PUBLISHED", confirmationDeadline: { gt: now } },
      providerMessageId: null,
      AND: [eligibleRecipient],
      OR: [
        { status: "PENDING", createdAt: retryWindow(now) },
        { status: "FAILED", nextAttemptAt: { lte: now }, createdAt: retryWindow(now) },
        recoverableSending(now),
      ],
    },
    select: { id: true },
    orderBy: [{ lastAttemptAt: "asc" }, { id: "asc" }],
    take: input.limit ?? 50,
  });
  const results: DeliveryResult[] = [];
  for (let index = 0; index < deliveries.length; index += 5) {
    results.push(
      ...(await Promise.all(
        deliveries
          .slice(index, index + 5)
          .map(({ id }) => processPresenceDelivery(id, input.baseUrl, null, now)),
      )),
    );
  }
  return {
    processed: results.length,
    sent: results.filter((result) => result.status === "SENT").length,
    failed: results.filter((result) => result.status === "FAILED").length,
  };
}
