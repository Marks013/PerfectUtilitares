import { and, db, or } from "@/lib/db";
import { UNLINKED_WEBHOOK_RETENTION_MS } from "@/lib/presence/webhook";

const REVOKED_SESSION_GRACE_MS = 7 * 24 * 60 * 60 * 1_000;
const WEBHOOK_EVENT_RETENTION_MS = 180 * 24 * 60 * 60 * 1_000;

export async function cleanupPresenceData(now = new Date()) {
  const revokedBefore = new Date(now.getTime() - REVOKED_SESSION_GRACE_MS);
  const webhookBefore = new Date(now.getTime() - WEBHOOK_EVENT_RETENTION_MS);

  const unlinkedBefore = new Date(now.getTime() - UNLINKED_WEBHOOK_RETENTION_MS);
  // Uma faxina acumulada pode passar do limite padrão de 5 s; o lote do Prisma 7 não tinha limite.
  return db.transaction(
    async tx => {
      const orm = tx.orm.public;
      const sessions = await orm.PresenceGuestSession.where(session =>
        or(session.expiresAt.lte(now), and(session.revokedAt.isNotNull(), session.revokedAt.lte(revokedBefore))),
      ).deleteAndCount();
      const webhookEvents = await orm.PresenceWebhookEvent.where(event =>
        or(event.createdAt.lte(webhookBefore), and(event.deliveryId.isNull(), event.createdAt.lte(unlinkedBefore))),
      ).deleteAndCount();
      const events = await orm.PresenceEvent.where({ status: "ARCHIVED" })
        .where(event => event.retentionUntil.lte(now))
        .deleteAndCount();
      const photos = await orm.PresenceCoverPhoto.where(photo =>
        and(photo.createdAt.lt(new Date(now.getTime() - 86_400_000)), photo.events.none(), photo.templates.none()),
      ).deleteAndCount();

      return { sessions, webhookEvents, events, photos };
    },
    { timeout: 60_000 },
  );
}
