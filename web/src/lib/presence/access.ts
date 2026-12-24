import { and, db, or } from "@/lib/db";
import { generatePresenceSessionToken, getPresenceCookieName, hashPresenceSecret } from "@/lib/presence/tokens";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

function earliestDate(left: Date, right: Date | null) {
  return right && right < left ? right : left;
}

export async function createPresenceSessionForGuest(
  guest: { id: string; accessVersion: number; accessExpiresAt: Date | null },
  eventSlug: string,
  guestSlug: string,
  now = new Date(),
) {
  const sessionToken = generatePresenceSessionToken();
  const sessionHash = hashPresenceSecret(sessionToken);
  const expiresAt = earliestDate(new Date(now.getTime() + SESSION_TTL_MS), guest.accessExpiresAt);

  await db.transaction(async tx => {
    await tx.orm.public.PresenceGuestSession.where({ guestId: guest.id })
      .where(session => or(session.expiresAt.lte(now), session.revokedAt.isNotNull()))
      .deleteAndCount();
    await tx.orm.public.PresenceGuestSession.create({
      guestId: guest.id,
      sessionHash,
      accessVersion: guest.accessVersion,
      expiresAt,
    });
  });

  return {
    sessionToken,
    expiresAt,
    cookieName: getPresenceCookieName(eventSlug, guestSlug),
  };
}

export async function exchangePresenceAccess(input: { eventSlug: string; guestSlug: string; token: string }, now = new Date()) {
  const tokenHash = hashPresenceSecret(input.token);
  const guest = await db.orm.public.PresenceGuest.where({ tokenHash, guestSlug: input.guestSlug, tokenRevokedAt: null })
    .where(row =>
      and(
        or(row.accessExpiresAt.isNull(), row.accessExpiresAt.gt(now)),
        row.event.some(event => and(event.eventSlug.eq(input.eventSlug), event.status.in(["PUBLISHED", "CLOSED"]))),
      ),
    )
    .select("id", "accessVersion", "accessExpiresAt")
    .first();

  if (!guest) return null;

  return createPresenceSessionForGuest(guest, input.eventSlug, input.guestSlug, now);
}
