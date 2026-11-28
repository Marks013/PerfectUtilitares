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

const SENDING_STALE_MS = 5 * 60 * 1_000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1_000;
const REMINDER_GUEST_PAGE_SIZE = 250;
const SEND_PREPARED = "SEND_PREPARED";
const SEND_IN_FLIGHT = "SEND_IN_FLIGHT";
const DELIVERY_UNCONFIRMED = "DELIVERY_UNCONFIRMED";
const unconfirmedCodes = [
  DELIVERY_UNCONFIRMED,
  "DELIVERY_FAILED",
  "RESEND_INVALID_IDEMPOTENT_REQUEST",
  "RESEND_CONCURRENT_IDEMPOTENT_REQUESTS",
  "RESEND_EMPTY_RESPONSE",
  "RESEND_APPLICATION_ERROR",
  "RESEND_INTERNAL_SERVER_ERROR",
  "RESEND_UNKNOWN",
];
const confirmedDeliveryFailure = {
  OR: [{ lastErrorCode: null }, { lastErrorCode: { notIn: unconfirmedCodes } }],
};
const confirmedRejections = new Set([
  "RESEND_NOT_CONFIGURED",
  "RESEND_RATE_LIMIT_EXCEEDED",
  "RESEND_VALIDATION_ERROR",
  "RESEND_INVALID_API_KEY",
  "RESEND_RESTRICTED_API_KEY",
  "RESEND_INVALID_FROM_ADDRESS",
  "RESEND_DAILY_QUOTA_EXCEEDED",
  "RESEND_MONTHLY_QUOTA_EXCEEDED",
]);

type DeliveryResult = {
  deliveryId: string | null;
  guestId: string;
  status: "SENT" | "FAILED" | "SKIPPED" | "SENDING";
  reason?: "EMAIL_REQUIRED" | "ALREADY_SENT" | typeof DELIVERY_UNCONFIRMED;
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

function staleSending(now: Date) {
  return {
    status: "SENDING" as const,
    updatedAt: { lte: new Date(now.getTime() - SENDING_STALE_MS) },
  };
}

async function recordUnconfirmedDelivery(
  where: { id: string; status: "SENDING"; attemptCount: number; lastErrorCode: string | null; updatedAt?: Date },
) {
  const result = await prisma.presenceDelivery.updateMany({
    where,
    data: { status: "FAILED", lastErrorCode: DELIVERY_UNCONFIRMED, nextAttemptAt: null },
  });
  return result.count === 1;
}

async function processPresenceDelivery(
  deliveryId: string,
  baseUrl: string,
  actorUserId: string | null,
  now = new Date(),
  manualRetry = false,
): Promise<DeliveryResult> {
  const [claim] = await prisma.presenceDelivery.updateManyAndReturn({
    where: {
      id: deliveryId,
      AND: [confirmedDeliveryFailure],
      OR: [
        { status: "PENDING" },
        manualRetry
          ? { status: { in: ["FAILED", "DELAYED", "BOUNCED", "COMPLAINED", "SUPPRESSED"] } }
          : {
              status: "FAILED",
              OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
            },
        { ...staleSending(now), lastErrorCode: SEND_PREPARED },
      ],
    },
    data: {
      status: "SENDING",
      attemptCount: { increment: 1 },
      lastAttemptAt: now,
      nextAttemptAt: null,
      lastErrorCode: SEND_PREPARED,
    },
    select: { attemptCount: true },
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
      updatedAt: true,
      lastErrorCode: true,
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
  if (!delivery) return { deliveryId, guestId: "", status: "SKIPPED" };
  if (
    !claim ||
    delivery.status !== "SENDING" ||
    delivery.attemptCount !== claim.attemptCount
  ) {
    const alreadySent = delivery.status === "SENT" || delivery.status === "DELIVERED";
    if (
      (!alreadySent && delivery.lastErrorCode !== null && unconfirmedCodes.includes(delivery.lastErrorCode)) ||
      (delivery.status === "SENDING" &&
        delivery.updatedAt <= staleSending(now).updatedAt.lte &&
        delivery.lastErrorCode !== SEND_PREPARED &&
        await recordUnconfirmedDelivery({
          id: delivery.id, status: "SENDING", attemptCount: delivery.attemptCount,
          lastErrorCode: delivery.lastErrorCode, updatedAt: delivery.updatedAt,
        }))
    ) {
      return { deliveryId, guestId: delivery.guestId ?? "", status: "FAILED", reason: DELIVERY_UNCONFIRMED };
    }

    return {
      deliveryId,
      guestId: delivery.guestId ?? "",
      status: alreadySent ? "SENT" : "SENDING",
      reason: alreadySent ? "ALREADY_SENT" : undefined,
    };
  }

  const claimedAttempt = {
    id: delivery.id,
    status: "SENDING" as const,
    attemptCount: claim.attemptCount,
  };
  const guest = delivery.guest;
  if (!delivery.guestId || !guest) {
    await prisma.presenceDelivery.updateMany({
      where: claimedAttempt,
      data: { status: "FAILED", lastErrorCode: "GUEST_UNAVAILABLE" },
    });
    return { deliveryId, guestId: delivery.guestId ?? "", status: "SKIPPED" };
  }
  if (!guest.email) {
    await prisma.presenceDelivery.updateMany({
      where: claimedAttempt,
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
  const shouldRefreshAccess =
    guest.tokenHash !== nextTokenHash ||
    guest.shortCodeHash !== nextShortCodeHash ||
    guest.tokenRevokedAt !== null;
  let providerMessageId: string;
  let providerInvoked = false;

  try {
    if (shouldRefreshAccess) {
      await prisma.$transaction([
        prisma.presenceGuest.update({
          where: { id: guest.id },
          data: {
            tokenHash: nextTokenHash,
            shortCodeHash: nextShortCodeHash,
            tokenRevokedAt: null,
            accessVersion: { increment: 1 },
          },
        }),
        prisma.presenceGuestSession.updateMany({
          where: { guestId: guest.id, revokedAt: null },
          data: { revokedAt: now },
        }),
      ]);
    }

    const sendEmail =
      delivery.kind === "REMINDER"
        ? sendPresenceReminderEmail
        : sendPresenceInvitationEmail;
    const ready = await prisma.presenceDelivery.updateMany({
      where: { ...claimedAttempt, lastErrorCode: SEND_PREPARED },
      data: { lastErrorCode: SEND_IN_FLIGHT },
    });
    if (ready.count !== 1) return { deliveryId, guestId: guest.id, status: "SENDING" };
    // The provider key expires and a later attempt may render different content.
    // Only a claim known not to have reached the provider is automatically replayable.
    providerInvoked = true;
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
    const errorCode = providerInvoked ? deliveryErrorCode(error) : "SEND_PREPARATION_FAILED";
    if (providerInvoked && !confirmedRejections.has(errorCode)) {
      await recordUnconfirmedDelivery({ ...claimedAttempt, lastErrorCode: SEND_IN_FLIGHT }).catch(() => {
        Sentry.captureMessage("Presence delivery confirmation unavailable", { level: "error" });
      });
      return { deliveryId, guestId: guest.id, status: "FAILED", reason: DELIVERY_UNCONFIRMED };
    }
    try {
      await prisma.$transaction(async (transaction) => {
        const failed = await transaction.presenceDelivery.updateMany({
          where: claimedAttempt,
          data: {
            status: "FAILED",
            lastErrorCode: errorCode,
            nextAttemptAt: retryAt(claim.attemptCount, now),
          },
        });
        if (failed.count > 0 && shouldRefreshAccess) {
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
        }
      });
    } catch {
      Sentry.captureMessage("Presence access rollback failed", {
        level: "error",
        tags: {
          presenceDeliveryId: delivery.id,
          presenceEventId: delivery.eventId,
        },
      });
    }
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
  const saved = await prisma.presenceDelivery.updateMany({
    where: { ...claimedAttempt, lastErrorCode: SEND_IN_FLIGHT },
    data: {
      status: "SENT",
      providerMessageId,
      providerStatus: "sent",
      providerEventAt: sentAt,
      sentAt,
      nextAttemptAt: null,
      lastErrorCode: null,
    },
  }).catch(() => {
    Sentry.captureMessage("Presence delivery confirmation unavailable", { level: "error" });
    return null;
  });
  if (saved?.count !== 1) {
    return { deliveryId, guestId: guest.id, status: "FAILED", reason: DELIVERY_UNCONFIRMED };
  }
  try {
    await prisma.presenceActivity.create({
      data: {
        eventId: delivery.eventId,
        guestId: guest.id,
        actorUserId,
        action:
          delivery.kind === "REMINDER" ? "SEND_REMINDER" : "SEND_INVITATION",
        entityType: "PresenceDelivery",
        entityId: delivery.id,
      },
    });
  } catch {
    Sentry.captureMessage("Presence delivery audit failed", {
      level: "error",
      tags: {
        presenceDeliveryId: delivery.id,
        presenceEventId: delivery.eventId,
      },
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
  const delivery = await prisma.presenceDelivery.findFirst({
    where: {
      id: input.deliveryId,
      eventId: input.eventId,
      event: { tenantId: input.tenantId },
    },
    select: { id: true },
  });
  if (!delivery) return { kind: "DELIVERY_NOT_FOUND" as const };

  const result = await processPresenceDelivery(
    delivery.id,
    input.baseUrl,
    input.actorUserId,
    new Date(),
    true,
  );
  if (result.reason === "ALREADY_SENT") return { kind: "ALREADY_SENT" as const };
  if (result.reason === DELIVERY_UNCONFIRMED) return { kind: DELIVERY_UNCONFIRMED };
  if (result.status === "SENDING") return { kind: "DELIVERY_BUSY" as const };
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
      OR: [
        { status: "FAILED", nextAttemptAt: { lte: now }, ...confirmedDeliveryFailure },
        staleSending(now),
      ],
    },
    select: { id: true },
    orderBy: { nextAttemptAt: "asc" },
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
