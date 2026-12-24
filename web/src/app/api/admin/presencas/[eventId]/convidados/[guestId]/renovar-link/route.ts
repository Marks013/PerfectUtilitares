import { NextResponse } from "next/server";
import { enforcePersistentRateLimit, jsonError, methodNotAllowed, requireAdmin, requireSameOrigin } from "@/lib/api/security";
import { db } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { generatePresenceInvitationToken, generatePresenceShortCode, hashPresenceSecret } from "@/lib/presence/tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ eventId: string; guestId: string }>;
};

function invitationBaseUrl(request: Request) {
  const configured = process.env.APP_URL ?? process.env.AUTH_URL;
  return new URL(configured ?? request.url).origin;
}

export async function POST(request: Request, context: RouteContext) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const tenantId = guard.session.user.tenantId;
  if (!tenantId) {
    return jsonError(403, "ADMIN_TENANT_REQUIRED", "Administrador sem empresa vinculada.");
  }
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "admin-presence-links-reissue",
    limit: 30,
    windowMs: 60_000,
  });
  if (limited) return limited;

  const { eventId, guestId } = await context.params;
  const guest = await db.orm.public.PresenceGuest.where({ id: guestId, eventId })
    .where(row => row.event.some(event => event.tenantId.eq(tenantId)))
    .select("id", "guestSlug")
    .include("event", event => event.select("eventSlug"))
    .first();
  if (!guest?.event) {
    return jsonError(404, "GUEST_NOT_FOUND", "Pessoa convidada não encontrada.");
  }

  const token = generatePresenceInvitationToken();
  const shortCode = generatePresenceShortCode();
  await db.transaction(async tx => {
    const [updated] = await tx.orm.public.PresenceGuest.where({ id: guest.id })
      .select("id")
      .updateAll((row, { fns }) => ({
        tokenHash: hashPresenceSecret(token),
        shortCodeHash: hashPresenceSecret(shortCode),
        tokenRevokedAt: null,
        accessVersion: fns.raw`${row.accessVersion} + 1`.returns("pg/int4@1"),
      }));
    requireRecord(updated);
    await tx.orm.public.PresenceActivity.create({
      eventId,
      guestId: guest.id,
      actorUserId: guard.session.user.id,
      action: "REISSUE_LINK",
      entityType: "PresenceGuest",
      entityId: guest.id,
    });
    await tx.orm.public.PresenceGuestSession.where({ guestId: guest.id, revokedAt: null }).updateAndCount({ revokedAt: new Date() });
  });

  const invitationUrl = new URL(`/presenca/${guest.event.eventSlug}/${guest.guestSlug}`, invitationBaseUrl(request));
  invitationUrl.hash = token;
  const shortUrl = new URL(`/p/${shortCode}`, invitationBaseUrl(request));

  return NextResponse.json(
    {
      invitationUrl: invitationUrl.toString(),
      shortUrl: shortUrl.toString(),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export function GET() {
  return methodNotAllowed(["POST"]);
}
export function PATCH() {
  return methodNotAllowed(["POST"]);
}
export function DELETE() {
  return methodNotAllowed(["POST"]);
}
