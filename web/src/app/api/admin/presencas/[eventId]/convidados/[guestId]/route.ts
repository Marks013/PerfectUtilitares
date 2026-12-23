import { NextResponse } from "next/server";
import { normalizeEmail } from "@/lib/auth/email";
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
import { isRecordNotFound, isUniqueViolation, requireRecord } from "@/lib/db-errors";
import { bumpPublicRevision } from "@/lib/presence/revision";
import { presenceGuestUpdateSchema, zodPresenceIssues } from "@/lib/presence/schema";
import { generatePresenceInvitationToken, hashPresenceSecret } from "@/lib/presence/tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ eventId: string; guestId: string }>;
};

async function ownedGuest(eventId: string, guestId: string, tenantId: string) {
  return db.orm.public.PresenceGuest.where({ id: guestId, eventId })
    .where(guest => guest.event.some(event => event.tenantId.eq(tenantId)))
    .select("id", "eventId", "email", "adultCount", "childCount", "rsvpStatus")
    .first();
}

export async function PATCH(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) {
    return jsonError(403, "ADMIN_TENANT_REQUIRED", "Administrador sem empresa vinculada.");
  }

  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "admin-presence-guests-update",
    limit: 120,
    windowMs: 60_000,
  });
  if (limited) return limited;
  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) return contentTypeError;
  const contentLengthError = requireMaxContentLength(request, 8 * 1024);
  if (contentLengthError) return contentLengthError;

  const json = await readJsonBody(request);
  if (!json.ok) return json.response;
  const parsed = presenceGuestUpdateSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Revise os dados do convite.", zodPresenceIssues(parsed.error));
  }

  const { eventId, guestId } = await context.params;
  const current = await ownedGuest(eventId, guestId, tenantId);
  if (!current) {
    return jsonError(404, "GUEST_NOT_FOUND", "Pessoa convidada não encontrada.");
  }

  const rsvpStatus = parsed.data.rsvpStatus ?? current.rsvpStatus;
  const resetAttendance = rsvpStatus !== "CONFIRMED";
  const adultCount = resetAttendance ? 0 : current.adultCount;
  const childCount = resetAttendance ? 0 : current.childCount;
  if (rsvpStatus === "CONFIRMED" && adultCount + childCount === 0) {
    return jsonError(400, "ATTENDANCE_REQUIRED", "A quantidade de adultos e crianças deve ser informada pelo convidado.");
  }
  const email = parsed.data.email === undefined ? undefined : normalizeEmail(parsed.data.email) || null;
  const changedRecipient = email !== undefined && email !== (normalizeEmail(current.email) || null);
  const revokedAt = changedRecipient ? new Date() : undefined;

  try {
    const guest = await db.transaction(async tx => {
      const orm = tx.orm.public;
      const target = orm.PresenceGuest.where({ id: current.id, eventId });
      // Ao trocar o e-mail, o valor lido entra no próprio UPDATE: uma troca simultânea não é sobrescrita.
      const [updated] = await (parsed.data.email === undefined ? target : target.where({ email: current.email }))
        .select("id", "name", "email", "guestSlug", "rsvpStatus", "adultCount", "childCount", "accessExpiresAt", "tokenRevokedAt", "respondedAt")
        .updateAll((row, { fns }) => ({
          ...parsed.data,
          email,
          ...(revokedAt
            ? {
                tokenHash: hashPresenceSecret(generatePresenceInvitationToken()),
                shortCodeHash: null,
                tokenRevokedAt: revokedAt,
                accessVersion: fns.raw`${row.accessVersion} + 1`.returns("pg/int4@1"),
              }
            : {}),
          accessExpiresAt: parsed.data.accessExpiresAt === undefined ? undefined : parsed.data.accessExpiresAt ? new Date(parsed.data.accessExpiresAt) : null,
          // Só a mudança de resposta mexe na contagem: editar o nome não pode desfazer uma confirmação que chegou agora.
          ...(parsed.data.rsvpStatus
            ? {
                adultCount,
                childCount,
                companionCount: Math.max(0, adultCount + childCount - 1),
                companionLimit: Math.max(0, adultCount + childCount - 1),
              }
            : {}),
          respondedAt: parsed.data.rsvpStatus ? new Date() : undefined,
        }));
      const saved = requireRecord(updated);
      await orm.PresenceActivity.create({
        eventId,
        guestId: current.id,
        actorUserId: guard.session.user.id,
        action: "UPDATE",
        entityType: "PresenceGuest",
        entityId: current.id,
      });
      await bumpPublicRevision(tx, eventId);
      if (revokedAt) {
        await orm.PresenceGuestSession.where({ guestId: current.id, revokedAt: null }).updateAndCount({ revokedAt });
        await orm.PresenceDelivery.where({ guestId: current.id, providerMessageId: null })
          .where(delivery => delivery.status.in(["PENDING", "SENDING", "FAILED"]))
          .updateAndCount({ status: "FAILED", lastErrorCode: "RECIPIENT_CHANGED", nextAttemptAt: null });
      }
      return saved;
    });
    return NextResponse.json(guest, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return jsonError(409, "GUEST_EXISTS", "Já existe uma pessoa com este endereço ou e-mail neste evento.");
    }
    if (isRecordNotFound(error)) {
      return jsonError(409, "GUEST_CHANGED", "O convite mudou durante a edição. Atualize a página e confira os dados.");
    }
    throw error;
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) {
    return jsonError(403, "ADMIN_TENANT_REQUIRED", "Administrador sem empresa vinculada.");
  }
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "admin-presence-guests-delete",
    limit: 30,
    windowMs: 60_000,
  });
  if (limited) return limited;

  const { eventId, guestId } = await context.params;
  const guest = await ownedGuest(eventId, guestId, tenantId);
  if (!guest) {
    return jsonError(404, "GUEST_NOT_FOUND", "Pessoa convidada não encontrada.");
  }

  await db.transaction(async tx => {
    requireRecord(await tx.orm.public.PresenceGuest.where({ id: guest.id }).select("id").deleteFirst());
    await bumpPublicRevision(tx, eventId);
    await tx.orm.public.PresenceActivity.create({
      eventId,
      actorUserId: guard.session.user.id,
      action: "DELETE",
      entityType: "PresenceGuest",
      entityId: guest.id,
    });
  });
  return NextResponse.json({ deleted: true }, { headers: { "Cache-Control": "private, no-store" } });
}

export function GET() {
  return methodNotAllowed(["PATCH", "DELETE"]);
}

export function POST() {
  return methodNotAllowed(["PATCH", "DELETE"]);
}
