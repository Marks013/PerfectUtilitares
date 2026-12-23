import { NextResponse } from "next/server";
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
import { db, type Transaction } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { bumpPublicRevision } from "@/lib/presence/revision";
import { presenceGiftUpdateSchema, zodPresenceIssues } from "@/lib/presence/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ eventId: string; giftId: string }> };

/** Trava o presente antes de contar as escolhas, na mesma ordem da reserva feita pelo convidado. */
async function lockedGift(tx: Transaction, eventId: string, giftId: string, tenantId: string) {
  await tx.query(
    tx.raw.sql`SELECT "id" FROM "PresenceGift" WHERE "id" = ${giftId} AND "eventId" = ${eventId} FOR UPDATE`.returnsRow({ id: "pg/text@1" }).build(),
  );
  const gift = await tx.orm.public.PresenceGift.where({ id: giftId, eventId })
    .where(row => row.event.some(event => event.tenantId.eq(tenantId)))
    .select("id", "quantity", "reservedManually", "reservedByGuestId")
    .include("reservations", reservations => reservations.count())
    .first();
  if (!gift) return null;
  const { reservations, ...fields } = gift;
  return { ...fields, _count: { reservations } };
}

export async function PATCH(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return jsonError(403, "ADMIN_TENANT_REQUIRED", "Administrador sem empresa vinculada.");
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const limited = await enforcePersistentRateLimit(request, { keyPrefix: "admin-presence-gifts-update", limit: 120, windowMs: 60_000 });
  if (limited) return limited;
  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) return contentTypeError;
  const contentLengthError = requireMaxContentLength(request, 8 * 1024);
  if (contentLengthError) return contentLengthError;
  const json = await readJsonBody(request);
  if (!json.ok) return json.response;
  const parsed = presenceGiftUpdateSchema.safeParse(json.data);
  if (!parsed.success) return jsonError(400, "VALIDATION_ERROR", "Revise os dados do presente.", zodPresenceIssues(parsed.error));
  const { eventId, giftId } = await context.params;
  const owned = await db.orm.public.PresenceGift.where({ id: giftId, eventId })
    .where(gift => gift.event.some(event => event.tenantId.eq(tenantId)))
    .select("id")
    .first();
  if (!owned) return jsonError(404, "GIFT_NOT_FOUND", "Presente não encontrado.");

  if (parsed.data.categoryId) {
    const category = await db.orm.public.PresenceGiftCategory.select("id").first({ id: parsed.data.categoryId, eventId });
    if (!category) return jsonError(400, "INVALID_GIFT_CATEGORY", "Selecione uma categoria deste evento.");
  }
  if (parsed.data.reservedByGuestId) {
    const guest = await db.orm.public.PresenceGuest.select("id").first({ id: parsed.data.reservedByGuestId, eventId });
    if (!guest) return jsonError(400, "INVALID_GIFT_GUEST", "Selecione uma pessoa deste evento.");
  }

  const { clearReservation, ...data } = parsed.data;
  const result = await db.transaction(async tx => {
    const current = await lockedGift(tx, eventId, giftId, tenantId);
    if (!current) return { status: "MISSING" as const };
    const targetQuantity = data.quantity === undefined ? current.quantity : data.quantity;
    const selectedReservation = data.reservedByGuestId
      ? await tx.orm.public.PresenceGiftReservation.select("id").first({ giftId, guestId: data.reservedByGuestId })
      : null;
    const clearAll = Boolean(clearReservation) || (data.reservedByGuestId === null && data.reservedManually === false);

    let reservationCount = clearAll ? 0 : current._count.reservations;
    if (data.reservedByGuestId && !selectedReservation && !clearAll) {
      reservationCount += 1;
    }
    const targetManual = clearAll ? false : data.reservedByGuestId ? false : (data.reservedManually ?? current.reservedManually);
    const targetUsed = reservationCount + (targetManual ? 1 : 0);

    if (targetQuantity !== null && targetUsed > targetQuantity) {
      return { status: "CAPACITY" as const, used: targetUsed };
    }

    if (clearAll) {
      await tx.orm.public.PresenceGiftReservation.where({ giftId }).deleteAndCount();
    } else if (data.reservedByGuestId) {
      // A escolha que já existe fica como está.
      await tx.orm.public.PresenceGiftReservation.createAndCount([{ giftId, guestId: data.reservedByGuestId, reservedAt: new Date() }], {
        onConflict: "skip",
      });
    }

    const { reservations, ...saved } = requireRecord(
      await tx.orm.public.PresenceGift.where({ id: current.id })
        .select("id", "categoryId", "emoji", "title", "description", "externalUrl", "position", "active", "quantity", "reservedManually", "reservedAt")
        .include("reservedByGuest", guest => guest.select("id", "name"))
        .include("reservations", related => related.count())
        .updateFirst((row, { fns }) => ({
          ...data,
          ...(data.reservedByGuestId
            ? { reservedManually: false, reservedAt: new Date() }
            : data.reservedManually === false
              ? { reservedByGuestId: null, reservedAt: null }
              : data.reservedManually
                ? { reservedAt: new Date() }
                : {}),
          ...(clearReservation
            ? { reservedByGuestId: null, reservedManually: false, reservedAt: null, version: fns.raw`${row.version} + 1`.returns("pg/int4@1") }
            : {}),
        })),
    );
    const updated = { ...saved, _count: { reservations } };
    await tx.orm.public.PresenceActivity.create({
      eventId,
      actorUserId: guard.session.user.id,
      action: clearReservation ? "RELEASE" : "UPDATE",
      entityType: "PresenceGift",
      entityId: updated.id,
    });
    await bumpPublicRevision(tx, eventId);
    return { status: "SAVED" as const, gift: updated };
  });
  if (result.status === "MISSING") return jsonError(404, "GIFT_NOT_FOUND", "Presente não encontrado.");
  if (result.status === "CAPACITY") {
    return jsonError(409, "GIFT_CAPACITY_TOO_SMALL", `A quantidade não pode ser menor que as ${result.used} escolha(s) atuais.`);
  }
  const { gift } = result;

  const reservedCount = gift._count.reservations + (gift.reservedManually ? 1 : 0);
  const { _count, ...giftData } = gift;
  return NextResponse.json(
    {
      ...giftData,
      reservedCount,
      availableCount: gift.quantity === null ? null : Math.max(0, gift.quantity - reservedCount),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
export async function DELETE(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return jsonError(403, "ADMIN_TENANT_REQUIRED", "Administrador sem empresa vinculada.");
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const limited = await enforcePersistentRateLimit(request, { keyPrefix: "admin-presence-gifts-delete", limit: 60, windowMs: 60_000 });
  if (limited) return limited;
  const { eventId, giftId } = await context.params;
  const outcome = await db.transaction(async tx => {
    const gift = await lockedGift(tx, eventId, giftId, tenantId);
    if (!gift) return "MISSING";
    if (gift._count.reservations > 0 || gift.reservedManually) return "RESERVED";
    requireRecord(await tx.orm.public.PresenceGift.where({ id: gift.id }).select("id").deleteFirst());
    await bumpPublicRevision(tx, eventId);
    return "DELETED";
  });
  if (outcome === "MISSING") return jsonError(404, "GIFT_NOT_FOUND", "Presente não encontrado.");
  if (outcome === "RESERVED") return jsonError(409, "GIFT_RESERVED", "Libere as escolhas antes de excluir este presente.");
  return NextResponse.json({ deleted: true }, { headers: { "Cache-Control": "private, no-store" } });
}
export function GET() {
  return methodNotAllowed(["PATCH", "DELETE"]);
}
export function POST() {
  return methodNotAllowed(["PATCH", "DELETE"]);
}
