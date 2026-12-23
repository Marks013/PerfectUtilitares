import { NextResponse } from "next/server";
import { defaultPresenceAccessExpiry } from "@/lib/presence/access-expiry";
import { checkCover, missingCover } from "@/lib/presence/cover-access";
import { presenceEventAnalytics, withGiftAvailability } from "@/lib/presence/event-analytics";
import { resolveEventUpdate } from "@/lib/presence/event-update-rules";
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
import { db } from "@/lib/db";
import { isForeignKeyViolation, isUniqueViolation, requireRecord } from "@/lib/db-errors";
import { PRESENCE_GIFT_LIMIT, presenceEventUpdateSchema, zodPresenceIssues } from "@/lib/presence/schema";
import { parsePresenceTheme } from "@/lib/presence/theme";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ eventId: string }> };
function tenantRequired() {
  return jsonError(403, "ADMIN_TENANT_REQUIRED", "Vincule o administrador a uma empresa para gerenciar eventos.");
}

/** Evento com convidados, categorias e presentes, na forma que a tela consome. */
async function readEventDetail(eventId: string, tenantId: string) {
  const event = await db.orm.public.PresenceEvent.where({ id: eventId, tenantId })
    .select(
      "id",
      "eventSlug",
      "title",
      "description",
      "startsAt",
      "confirmationDeadline",
      "venueName",
      "venueAddress",
      "timeZone",
      "status",
      "theme",
      "publicRevision",
      "reminderAt",
      "reminderProcessedAt",
      "retentionUntil",
      "createdAt",
      "updatedAt",
    )
    .include("guests", guests =>
      guests
        .select("id", "name", "email", "guestSlug", "rsvpStatus", "adultCount", "childCount", "accessExpiresAt", "tokenRevokedAt", "respondedAt", "createdAt")
        .include("deliveries", deliveries =>
          deliveries
            .select(
              "id",
              "kind",
              "status",
              "attemptCount",
              "nextAttemptAt",
              "lastAttemptAt",
              "sentAt",
              "providerStatus",
              "deliveredAt",
              "openedAt",
              "clickedAt",
              "bouncedAt",
              "complainedAt",
              "createdAt",
            )
            .orderBy(delivery => delivery.createdAt.desc())
            .limit(1),
        )
        .include("reservedGifts", reserved => reserved.count())
        // The screen edits, filters and selects guests locally: send them all.
        .orderBy([guest => guest.name.asc(), guest => guest.createdAt.asc()]),
    )
    .include("giftCategories", categories =>
      categories
        .select("id", "name", "emoji", "position")
        .include("gifts", gifts => gifts.count())
        .orderBy([category => category.position.asc(), category => category.createdAt.asc()])
        .limit(100),
    )
    .include("gifts", gifts =>
      gifts.combine({
        rows: gifts
          .select("id", "categoryId", "emoji", "title", "description", "externalUrl", "position", "active", "quantity", "reservedManually", "reservedAt")
          .include("reservedByGuest", guest => guest.select("id", "name"))
          .include("reservations", reservations => reservations.count())
          .orderBy([gift => gift.position.asc(), gift => gift.createdAt.asc()])
          .limit(PRESENCE_GIFT_LIMIT),
        total: gifts.count(),
      }),
    )
    .include("deliveries", deliveries => deliveries.count())
    .first();
  if (!event) return null;

  const { guests, giftCategories, gifts, deliveries, ...fields } = event;
  return {
    ...fields,
    guests: guests.map(({ reservedGifts, ...guest }) => ({ ...guest, _count: { reservedGifts } })),
    giftCategories: giftCategories.map(({ gifts: total, ...category }) => ({ ...category, _count: { gifts: total } })),
    gifts: gifts.rows.map(({ reservations, ...gift }) => ({ ...gift, _count: { reservations } })),
    _count: { guests: guests.length, gifts: gifts.total, deliveries },
  };
}

export async function GET(_request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;

  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return tenantRequired();

  const { eventId } = await context.params;
  const event = await readEventDetail(eventId, tenantId);

  if (!event) {
    return jsonError(404, "EVENT_NOT_FOUND", "Evento não encontrado.");
  }

  const deliveryRows = await db.orm.public.PresenceDelivery.where({ eventId: event.id })
    .groupBy("status")
    .aggregate(aggregate => ({ total: aggregate.count() }));
  const deliveryGroups = deliveryRows.map(({ status, total }) => ({ status, _count: { _all: total } }));
  const rsvpRows = event._count.guests
    ? await db.orm.public.PresenceGuest.where({ eventId: event.id })
        .groupBy("rsvpStatus")
        .aggregate(aggregate => ({ total: aggregate.count(), adultCount: aggregate.sum("adultCount"), childCount: aggregate.sum("childCount") }))
    : [];
  const rsvpGroups = rsvpRows.map(({ rsvpStatus, total, adultCount, childCount }) => ({
    rsvpStatus,
    _count: { _all: total },
    _sum: { adultCount, childCount },
  }));
  const gifts = withGiftAvailability(event.gifts);
  const analytics = presenceEventAnalytics(rsvpGroups, deliveryGroups, gifts);

  return NextResponse.json(
    {
      ...event,
      gifts,
      theme: parsePresenceTheme(event.theme),
      analytics,
    },
    {
      headers: { "Cache-Control": "private, no-store" },
    },
  );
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
    return jsonError(400, "VALIDATION_ERROR", "Revise os dados do evento.", zodPresenceIssues(parsed.error));
  }

  const { eventId } = await context.params;
  const current = await db.orm.public.PresenceEvent.select("id", "startsAt", "confirmationDeadline", "status", "reminderAt", "retentionUntil").first({
    id: eventId,
    tenantId,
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
    const event = await db.transaction(async tx => {
      const [updated] = await tx.orm.public.PresenceEvent.where({ id: current.id, tenantId })
        .select("id", "eventSlug", "title", "startsAt", "confirmationDeadline", "status", "publicRevision", "updatedAt")
        .updateAll((row, { fns }) => ({
          ...parsed.data,
          coverPhotoId: parsed.data.theme ? (parsed.data.theme.coverPhotoId ?? null) : undefined,
          startsAt: parsed.data.startsAt ? startsAt : undefined,
          confirmationDeadline: parsed.data.confirmationDeadline ? confirmationDeadline : undefined,
          reminderAt: parsed.data.reminderAt === undefined ? undefined : reminderAt,
          reminderProcessedAt: parsed.data.reminderAt === undefined ? undefined : null,
          retentionUntil: parsed.data.retentionUntil === undefined ? undefined : retentionUntil,
          publicRevision: fns.raw`${row.publicRevision} + 1`.returns("pg/int4@1"),
        }));
      requireRecord(updated);
      await tx.orm.public.PresenceActivity.create({
        eventId: current.id,
        actorUserId: guard.session.user.id,
        action: "UPDATE",
        entityType: "PresenceEvent",
        entityId: current.id,
        metadata: { status: nextStatus },
      });
      // Os links dos convidados acompanham a nova data. Validade definida à mão fica como está.
      if (movesDate) {
        await tx.orm.public.PresenceGuest.where({ eventId: current.id, accessExpiresAt: defaultPresenceAccessExpiry(current.startsAt) }).updateAndCount({
          accessExpiresAt: defaultPresenceAccessExpiry(startsAt),
        });
      }
      return updated;
    });

    return NextResponse.json(event, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (parsed.data.theme?.coverPhotoId && isForeignKeyViolation(error)) return missingCover();
    if (isUniqueViolation(error)) {
      return jsonError(409, "EVENT_SLUG_EXISTS", "Este endereço de evento já está em uso. Escolha outro.");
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
  const event = await db.orm.public.PresenceEvent.select("id", "status").first({ id: eventId, tenantId });
  if (!event) {
    return jsonError(404, "EVENT_NOT_FOUND", "Evento não encontrado.");
  }
  if (event.status !== "DRAFT" && event.status !== "ARCHIVED") {
    return jsonError(409, "EVENT_DELETE_REQUIRES_ARCHIVE", "Encerre e arquive o evento antes de excluí-lo definitivamente.");
  }

  requireRecord(await db.orm.public.PresenceEvent.where({ id: event.id }).select("id").deleteFirst());
  return NextResponse.json({ deleted: true }, { headers: { "Cache-Control": "private, no-store" } });
}

export function POST() {
  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}
