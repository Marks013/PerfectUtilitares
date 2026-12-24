import "dotenv/config";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { requireRecord } from "../src/lib/db-errors";

const orm = db.orm.public;
const suffix = randomUUID().replaceAll("-", "");

try {
  const tenant = await orm.Tenant.select("id").create({ name: "Presence concurrency smoke", slug: `presence-smoke-${suffix}` });
  try {
    const event = await orm.PresenceEvent.select("id").create({
      tenantId: tenant.id,
      eventSlug: `presence-smoke-${suffix}`,
      title: "Presence concurrency smoke",
      startsAt: new Date(Date.now() + 86_400_000),
      confirmationDeadline: new Date(Date.now() + 43_200_000),
      status: "PUBLISHED",
    });
    const guests = await Promise.all(
      Array.from({ length: 16 }, (_, index) =>
        orm.PresenceGuest.select("id").create({
          eventId: event.id,
          name: `Guest ${index + 1}`,
          guestSlug: `guest-${index + 1}`,
          tokenHash: `${suffix}${index.toString().padStart(2, "0")}`,
        }),
      ),
    );
    const gift = await orm.PresenceGift.select("id").create({ eventId: event.id, title: "Concurrent gift" });

    const results = await Promise.all(
      guests.map((guest) =>
        db.transaction(async (tx) => {
          const updated = await tx.orm.public.PresenceGift.where({
            id: gift.id,
            eventId: event.id,
            active: true,
            reservedByGuestId: null,
          }).updateAndCount((row, { fns }) => ({
            reservedByGuestId: guest.id,
            reservedAt: new Date(),
            version: fns.raw`${row.version} + 1`.returns("pg/int4@1"),
          }));
          if (updated !== 1) return false;
          requireRecord(
            await tx.orm.public.PresenceEvent.where({ id: event.id })
              .select("id")
              .updateFirst((row, { fns }) => ({ publicRevision: fns.raw`${row.publicRevision} + 1`.returns("pg/int4@1") })),
          );
          await tx.orm.public.PresenceActivity.select("id").create({
            eventId: event.id,
            guestId: guest.id,
            action: "RESERVE_GIFT",
            entityType: "PresenceGift",
            entityId: gift.id,
          });
          return true;
        }),
      ),
    );

    const [storedGift, activityCount, storedEvent] = await Promise.all([
      orm.PresenceGift.select("reservedByGuestId", "version").first({ id: gift.id }).then((row) => requireRecord(row)),
      orm.PresenceActivity.where({ eventId: event.id, entityId: gift.id, action: "RESERVE_GIFT" })
        .aggregate((activity) => ({ n: activity.count() }))
        .then((result) => result.n),
      orm.PresenceEvent.select("publicRevision").first({ id: event.id }).then((row) => requireRecord(row)),
    ]);
    const winners = results.filter(Boolean).length;
    if (
      winners !== 1 ||
      !storedGift.reservedByGuestId ||
      storedGift.version !== 1 ||
      activityCount !== 1 ||
      storedEvent.publicRevision !== 1
    ) {
      throw new Error(
        `Concurrency invariant failed: ${JSON.stringify({
          winners,
          reserved: Boolean(storedGift.reservedByGuestId),
          giftVersion: storedGift.version,
          activityCount,
          revision: storedEvent.publicRevision,
        })}`,
      );
    }
    console.log("OK: 16 reservas simultâneas produziram exatamente um vencedor.");
  } finally {
    requireRecord(await orm.Tenant.where({ id: tenant.id }).select("id").deleteFirst());
  }
} finally {
  await db.close();
}
