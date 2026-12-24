import { checkRateLimit, getHashedRateLimitKey } from "@/lib/api/rate-limit";
import { jsonError } from "@/lib/api/security";
import { db } from "@/lib/db";
import { presenceCoverNotFound, presenceCoverResponse, readPresenceCoverId } from "@/lib/presence/cover-upload";
import { presencePublicRouteSchema } from "@/lib/presence/schema";
import { resolvePresenceSession } from "@/lib/presence/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ eventSlug: string; guestSlug: string }>;
};

export async function GET(request: Request, context: RouteContext) {
  const parsed = presencePublicRouteSchema.safeParse(await context.params);
  const id = readPresenceCoverId(request);
  if (!parsed.success || !id) return presenceCoverNotFound();

  const session = await resolvePresenceSession(request, parsed.data.eventSlug, parsed.data.guestSlug);
  if (!session) return presenceCoverNotFound();

  const rateLimit = checkRateLimit(getHashedRateLimitKey("presence-cover", session.sessionId), {
    limit: 60,
    windowMs: 60_000,
  });
  if (rateLimit.limited) {
    return jsonError(429, "RATE_LIMITED", "Muitas solicitações de capa. Aguarde um instante.");
  }

  const event = await db.orm.public.PresenceEvent.where({ id: session.eventId, coverPhotoId: id })
    .where(row => row.status.in(["PUBLISHED", "CLOSED"]))
    .select("tenantId")
    .include("coverPhoto", photo => photo.select("tenantId", "bytes"))
    .first();
  if (!event?.coverPhoto || event.coverPhoto.tenantId !== event.tenantId) {
    return presenceCoverNotFound();
  }

  return presenceCoverResponse(event.coverPhoto.bytes);
}
