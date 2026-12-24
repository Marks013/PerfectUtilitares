import { NextResponse } from "next/server";
import { z } from "zod";
import { checkCover, missingCover } from "@/lib/presence/cover-access";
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
import { isForeignKeyViolation, isUniqueViolation } from "@/lib/db-errors";
import { presenceEventCreateSchema, zodPresenceIssues } from "@/lib/presence/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_RETENTION_MS = 180 * 24 * 60 * 60 * 1_000;
// Newest events first; the screen asks for more as needed.
const listLimitSchema = z.coerce.number().int().min(1).max(1_000).catch(50);

export async function GET(request: Request) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;

  const tenantId = guard.session.user.tenantId;
  if (!tenantId) {
    return jsonError(403, "ADMIN_TENANT_REQUIRED", "Vincule o administrador a uma empresa para gerenciar eventos.");
  }

  const limit = listLimitSchema.parse(new URL(request.url).searchParams.get("limit") ?? undefined);
  const rows = await db.orm.public.PresenceEvent.where({ tenantId })
    .select("id", "eventSlug", "title", "startsAt", "confirmationDeadline", "status", "publicRevision")
    .include("guests", guests => guests.count())
    .include("gifts", gifts => gifts.count())
    .orderBy([event => event.startsAt.desc(), event => event.id.desc()])
    .limit(limit)
    .all();
  const events = rows.map(({ guests, gifts, ...event }) => ({ ...event, _count: { guests, gifts } }));

  return NextResponse.json(events, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function POST(request: Request) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;

  const tenantId = guard.session.user.tenantId;
  if (!tenantId) {
    return jsonError(403, "ADMIN_TENANT_REQUIRED", "Vincule o administrador a uma empresa para criar eventos.");
  }

  const originError = requireSameOrigin(request);
  if (originError) return originError;

  const limited = await enforcePersistentRateLimit(request, {
    keyPrefix: "admin-presence-events-create",
    limit: 20,
    windowMs: 60_000,
  });
  if (limited) return limited;

  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) return contentTypeError;

  const contentLengthError = requireMaxContentLength(request, 16 * 1024);
  if (contentLengthError) return contentLengthError;

  const json = await readJsonBody(request);
  if (!json.ok) return json.response;

  const parsed = presenceEventCreateSchema.safeParse(json.data);
  if (!parsed.success) {
    return jsonError(400, "VALIDATION_ERROR", "Revise os dados do evento.", zodPresenceIssues(parsed.error));
  }

  const problem = await checkCover(tenantId, parsed.data.theme.coverPhotoId);
  if (problem) return problem;
  try {
    const event = await db.transaction(async tx => {
      const created = await tx.orm.public.PresenceEvent.select("id", "eventSlug", "title", "startsAt", "confirmationDeadline", "status").create({
        tenantId,
        createdById: guard.session.user.id,
        eventSlug: parsed.data.eventSlug,
        title: parsed.data.title,
        description: parsed.data.description,
        startsAt: new Date(parsed.data.startsAt),
        confirmationDeadline: new Date(parsed.data.confirmationDeadline),
        venueName: parsed.data.venueName,
        venueAddress: parsed.data.venueAddress,
        timeZone: parsed.data.timeZone,
        status: parsed.data.status,
        theme: parsed.data.theme,
        coverPhotoId: parsed.data.theme.coverPhotoId ?? null,
        reminderAt: parsed.data.reminderAt ? new Date(parsed.data.reminderAt) : null,
        retentionUntil: parsed.data.retentionUntil ? new Date(parsed.data.retentionUntil) : new Date(Date.parse(parsed.data.startsAt) + DEFAULT_RETENTION_MS),
      });
      await tx.orm.public.PresenceActivity.create({
        eventId: created.id,
        actorUserId: guard.session.user.id,
        action: "CREATE",
        entityType: "PresenceEvent",
      });
      return created;
    });

    return NextResponse.json(event, {
      status: 201,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (parsed.data.theme.coverPhotoId && isForeignKeyViolation(error)) return missingCover();
    if (isUniqueViolation(error)) {
      return jsonError(409, "EVENT_SLUG_EXISTS", "Este endereço de evento já está em uso. Escolha outro.");
    }
    throw error;
  }
}

export function PATCH() {
  return methodNotAllowed(["GET", "POST"]);
}

export function DELETE() {
  return methodNotAllowed(["GET", "POST"]);
}
