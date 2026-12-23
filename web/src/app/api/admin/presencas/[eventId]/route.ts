import { NextResponse } from "next/server";
import { defaultPresenceAccessExpiry } from "@/lib/presence/access-expiry";
import { checkCover, missingCover } from "@/lib/presence/cover-access";
import { presenceEventAnalytics, withGiftAvailability } from "@/lib/presence/event-analytics";
import { resolveEventUpdate } from "@/lib/presence/event-update-rules";
import { Prisma } from "@/generated/prisma/client";
import {
  enforcePersistentRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireAdmin,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import {
  PRESENCE_GIFT_LIMIT,
  presenceEventUpdateSchema,
  zodPresenceIssues,
} from "@/lib/presence/schema";
import { parsePresenceTheme } from "@/lib/presence/theme";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ eventId: string }> };
function tenantRequired() {
  return jsonError(
    403,
    "ADMIN_TENANT_REQUIRED",
    "Vincule o administrador a uma empresa para gerenciar eventos.",
  );
}

export async function GET(_request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;

  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return tenantRequired();

  const { eventId } = await context.params;
  const event = await prisma.presenceEvent.findFirst({
    where: { id: eventId, tenantId },
    select: {
      id: true,
      eventSlug: true,
      title: true,
      description: true,
      startsAt: true,
      confirmationDeadline: true,
      venueName: true,
      venueAddress: true,
      timeZone: true,
      status: true,
      theme: true,
      publicRevision: true,
      reminderAt: true,
      reminderProcessedAt: true,
      retentionUntil: true,
      createdAt: true,
      updatedAt: true,
      guests: {
        select: {
          id: true,
          name: true,
          email: true,
          guestSlug: true,
          rsvpStatus: true,
          adultCount: true,
          childCount: true,
          accessExpiresAt: true,
          tokenRevokedAt: true,
          respondedAt: true,
          createdAt: true,
          deliveries: {
            select: {
              id: true,
              kind: true,
              status: true,
              attemptCount: true,
              nextAttemptAt: true,
              lastAttemptAt: true,
              sentAt: true,
              providerStatus: true,
              deliveredAt: true,
              openedAt: true,
              clickedAt: true,
              bouncedAt: true,
              complainedAt: true,
              createdAt: true,
            },
            orderBy: { createdAt: "desc" },
            take: 1,
          },
          _count: { select: { reservedGifts: true } },
        },
        // The screen edits, filters and selects guests locally: send them all.
        orderBy: [{ name: "asc" }, { createdAt: "asc" }],
      },
      giftCategories: {
        select: {
          id: true,
          name: true,
          emoji: true,
          position: true,
          _count: { select: { gifts: true } },
        },
        orderBy: [{ position: "asc" }, { createdAt: "asc" }],
        take: 100,
      },
      gifts: {
        select: {
          id: true,
          categoryId: true,
          emoji: true,
          title: true,
          description: true,
          externalUrl: true,
          position: true,
          active: true,
          quantity: true,
          reservedManually: true,
          reservedAt: true,
          reservedByGuest: { select: { id: true, name: true } },
          _count: { select: { reservations: true } },
        },
        orderBy: [{ position: "asc" }, { createdAt: "asc" }],
        take: PRESENCE_GIFT_LIMIT,
      },
      _count: { select: { guests: true, gifts: true, deliveries: true } },
    },
  });

  if (!event) {
    return jsonError(404, "EVENT_NOT_FOUND", "Evento não encontrado.");
  }

  const deliveryGroups = await prisma.presenceDelivery.groupBy({
    by: ["status"],
    where: { eventId: event.id },
    _count: { _all: true },
  });
  const rsvpGroups = event._count.guests
    ? await prisma.presenceGuest.groupBy({
        by: ["rsvpStatus"],
        where: { eventId: event.id },
        _count: { _all: true },
        _sum: { adultCount: true, childCount: true },
      })
    : [];
  const gifts = withGiftAvailability(event.gifts);
  const analytics = presenceEventAnalytics(rsvpGroups, deliveryGroups, gifts);

  return NextResponse.json({
    ...event,
    gifts,
    theme: parsePresenceTheme(event.theme),
    analytics,
  }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function PATCH(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;

  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return tenantRequired();

  const originError = requireSameOrigin(request);
  if (originError) return originError;

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "admin-presence-events-update",
    limit: 60,
    windowMs: 60_000,
  });
  if (limited) return limited;

  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) return contentTypeError;
  const contentLengthError = requireMaxContentLength(request, 16 * 1024);
  if (contentLengthError) return contentLengthError;

  const json = await readJsonBody(request);
  if (!json.ok) return json.response;
  const parsed = presenceEventUpdateSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "Revise os dados do evento.",
      zodPresenceIssues(parsed.error),
    );
  }

  const { eventId } = await context.params;
  const current = await prisma.presenceEvent.findFirst({
    where: { id: eventId, tenantId },
    select: {
      id: true,
      startsAt: true,
      confirmationDeadline: true,
      status: true,
      reminderAt: true,
      retentionUntil: true,
    },
  });
  if (!current) {
    return jsonError(404, "EVENT_NOT_FOUND", "Evento não encontrado.");
  }

  const next = resolveEventUpdate(current, parsed.data);
  if (!next.ok) return jsonError(next.httpStatus, next.code, next.message);
  const { startsAt, confirmationDeadline, reminderAt, retentionUntil, status: nextStatus } = next;

  const problem = await checkCover(tenantId, parsed.data.theme?.coverPhotoId);
  if (problem) return problem;
  try {
    const movesDate = startsAt.getTime() !== current.startsAt.getTime();
    const [event] = await prisma.$transaction([
      prisma.presenceEvent.update({
        where: { id: current.id, tenantId },
        data: {
          ...parsed.data,
          coverPhotoId: parsed.data.theme ? parsed.data.theme.coverPhotoId ?? null : undefined,
          startsAt: parsed.data.startsAt ? startsAt : undefined,
          confirmationDeadline: parsed.data.confirmationDeadline
            ? confirmationDeadline
            : undefined,
          reminderAt:
            parsed.data.reminderAt === undefined ? undefined : reminderAt,
          reminderProcessedAt:
            parsed.data.reminderAt === undefined ? undefined : null,
          retentionUntil:
            parsed.data.retentionUntil === undefined ? undefined : retentionUntil,
          publicRevision: { increment: 1 },
          activities: {
            create: {
              actorUserId: guard.session.user.id,
              action: "UPDATE",
              entityType: "PresenceEvent",
              entityId: current.id,
              metadata: { status: nextStatus },
            },
          },
        },
        select: {
          id: true,
          eventSlug: true,
          title: true,
          startsAt: true,
          confirmationDeadline: true,
          status: true,
          publicRevision: true,
          updatedAt: true,
        },
      }),
      // Os links dos convidados acompanham a nova data. Validade definida à mão fica como está.
      ...(movesDate ? [prisma.presenceGuest.updateMany({
        where: { eventId: current.id, accessExpiresAt: defaultPresenceAccessExpiry(current.startsAt) },
        data: { accessExpiresAt: defaultPresenceAccessExpiry(startsAt) },
      })] : []),
    ]);

    return NextResponse.json(event, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (parsed.data.theme?.coverPhotoId && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") return missingCover();
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return jsonError(
        409,
        "EVENT_SLUG_EXISTS",
        "Este endereço de evento já está em uso. Escolha outro.",
      );
    }
    throw error;
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return tenantRequired();

  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "admin-presence-events-delete",
    limit: 10,
    windowMs: 60_000,
  });
  if (limited) return limited;

  const { eventId } = await context.params;
  const event = await prisma.presenceEvent.findFirst({
    where: { id: eventId, tenantId },
    select: { id: true, status: true },
  });
  if (!event) {
    return jsonError(404, "EVENT_NOT_FOUND", "Evento não encontrado.");
  }
  if (event.status !== "DRAFT" && event.status !== "ARCHIVED") {
    return jsonError(
      409,
      "EVENT_DELETE_REQUIRES_ARCHIVE",
      "Encerre e arquive o evento antes de excluí-lo definitivamente.",
    );
  }

  await prisma.presenceEvent.delete({ where: { id: event.id } });
  return NextResponse.json(
    { deleted: true },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export function POST() {
  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}
