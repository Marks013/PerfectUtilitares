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
import { db } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { bumpPublicRevision } from "@/lib/presence/revision";
import { PRESENCE_GIFT_LIMIT, presenceGiftCreateSchema, presenceGiftOrderSchema, zodPresenceIssues } from "@/lib/presence/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ eventId: string }> };

class GiftLimitError extends Error {}

async function ownedEvent(eventId: string, tenantId: string) {
  return db.orm.public.PresenceEvent.select("id").first({ id: eventId, tenantId });
}

async function mutationInput(request: Request, maxBytes = 16 * 1024) {
  const originError = requireSameOrigin(request);
  if (originError) return { ok: false as const, response: originError };
  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) return { ok: false as const, response: contentTypeError };
  const contentLengthError = requireMaxContentLength(request, maxBytes);
  if (contentLengthError) return { ok: false as const, response: contentLengthError };
  return readJsonBody(request);
}

export async function POST(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return jsonError(403, "ADMIN_TENANT_REQUIRED", "Administrador sem empresa vinculada.");
  const limited = await enforcePersistentRateLimit(request, { keyPrefix: "admin-presence-gifts-create", limit: 120, windowMs: 60_000 });
  if (limited) return limited;
  const input = await mutationInput(request);
  if (!input.ok) return input.response;
  const parsed = presenceGiftCreateSchema.safeParse(input.data);
  if (!parsed.success) return jsonError(400, "VALIDATION_ERROR", "Revise os dados do presente.", zodPresenceIssues(parsed.error));

  const { eventId } = await context.params;
  const event = await ownedEvent(eventId, tenantId);
  if (!event) return jsonError(404, "EVENT_NOT_FOUND", "Evento não encontrado.");
  if (parsed.data.categoryId) {
    const category = await db.orm.public.PresenceGiftCategory.select("id").first({ id: parsed.data.categoryId, eventId });
    if (!category) return jsonError(400, "INVALID_GIFT_CATEGORY", "Selecione uma categoria deste evento.");
  }
  if (parsed.data.reservedByGuestId) {
    const guest = await db.orm.public.PresenceGuest.select("id").first({ id: parsed.data.reservedByGuestId, eventId });
    if (!guest) return jsonError(400, "INVALID_GIFT_GUEST", "Selecione uma pessoa deste evento.");
  }
  const gift = await db
    .transaction(async transaction => {
      // Updating the event first locks its row, so concurrent creations count in turn.
      await bumpPublicRevision(transaction, eventId);
      const orm = transaction.orm.public;
      const last = await orm.PresenceGift.where({ eventId }).aggregate(aggregate => ({
        position: aggregate.max("position"),
        total: aggregate.count(),
      }));
      if (last.total >= PRESENCE_GIFT_LIMIT) throw new GiftLimitError();
      const created = await orm.PresenceGift.select(
        "id",
        "categoryId",
        "emoji",
        "title",
        "description",
        "externalUrl",
        "position",
        "active",
        "quantity",
        "reservedManually",
        "reservedAt",
      ).create({
        eventId,
        ...parsed.data,
        reservedManually: parsed.data.reservedManually && !parsed.data.reservedByGuestId,
        reservedAt: parsed.data.reservedManually || parsed.data.reservedByGuestId ? new Date() : null,
        position: (last.position ?? -1) + 1,
      });
      if (parsed.data.reservedByGuestId) {
        await orm.PresenceGiftReservation.create({
          giftId: created.id,
          guestId: parsed.data.reservedByGuestId,
          reservedAt: created.reservedAt ?? new Date(),
        });
      }
      await orm.PresenceActivity.create({
        eventId,
        actorUserId: guard.session.user.id,
        action: "CREATE",
        entityType: "PresenceGift",
        entityId: created.id,
      });
      return created;
    })
    .catch((error: unknown) => {
      if (error instanceof GiftLimitError) return null;
      throw error;
    });
  if (!gift) {
    return jsonError(409, "GIFT_LIMIT_REACHED", `Este evento já tem o máximo de ${PRESENCE_GIFT_LIMIT.toLocaleString("pt-BR")} presentes.`);
  }
  return NextResponse.json(gift, { status: 201, headers: { "Cache-Control": "private, no-store" } });
}

export async function PATCH(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) return jsonError(403, "ADMIN_TENANT_REQUIRED", "Administrador sem empresa vinculada.");
  const limited = await enforcePersistentRateLimit(request, { keyPrefix: "admin-presence-gifts-order", limit: 120, windowMs: 60_000 });
  if (limited) return limited;
  // The complete ordering of PRESENCE_GIFT_LIMIT ids takes about 28 KB.
  const input = await mutationInput(request, 64 * 1024);
  if (!input.ok) return input.response;
  const parsed = presenceGiftOrderSchema.safeParse(input.data);
  if (!parsed.success) return jsonError(400, "VALIDATION_ERROR", "Revise a ordem dos presentes.", zodPresenceIssues(parsed.error));
  if (new Set(parsed.data.orderedIds).size !== parsed.data.orderedIds.length) {
    return jsonError(400, "DUPLICATE_GIFT", "A lista de ordenação contém itens repetidos.");
  }

  const { eventId } = await context.params;
  const event = await ownedEvent(eventId, tenantId);
  if (!event) return jsonError(404, "EVENT_NOT_FOUND", "Evento não encontrado.");
  const gifts = db.orm.public.PresenceGift.where({ eventId });
  const [{ ownedCount }, { totalCount }] = await Promise.all([
    gifts.where(gift => gift.id.in(parsed.data.orderedIds)).aggregate(aggregate => ({ ownedCount: aggregate.count() })),
    gifts.aggregate(aggregate => ({ totalCount: aggregate.count() })),
  ]);
  if (ownedCount !== parsed.data.orderedIds.length || totalCount !== parsed.data.orderedIds.length) {
    return jsonError(400, "INVALID_GIFT_ORDER", "Envie a lista completa de presentes deste evento.");
  }
  // Até PRESENCE_GIFT_LIMIT atualizações em sequência: o limite padrão de 5 s não basta num banco lento.
  await db.transaction(
    async tx => {
      for (const [position, id] of parsed.data.orderedIds.entries()) {
        requireRecord(await tx.orm.public.PresenceGift.where({ id }).select("id").updateFirst({ position }));
      }
      await bumpPublicRevision(tx, eventId);
      await tx.orm.public.PresenceActivity.create({ eventId, actorUserId: guard.session.user.id, action: "REORDER", entityType: "PresenceGift" });
    },
    { timeout: 30_000 },
  );
  return NextResponse.json({ reordered: ownedCount }, { headers: { "Cache-Control": "private, no-store" } });
}

export function GET() {
  return methodNotAllowed(["POST", "PATCH"]);
}
export function DELETE() {
  return methodNotAllowed(["POST", "PATCH"]);
}
