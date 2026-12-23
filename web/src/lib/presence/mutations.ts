import { db, type Transaction } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { bumpPublicRevision } from "@/lib/presence/revision";

export type PresenceMutationResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: "CLOSED" | "CONFLICT" | "NOT_FOUND";
    };

/** Trava o presente antes de contar as escolhas. */
async function lockGift(tx: Transaction, eventId: string, giftId: string) {
  await tx.query(
    tx.raw.sql`SELECT "id" FROM "PresenceGift" WHERE "id" = ${giftId} AND "eventId" = ${eventId} FOR UPDATE`.returnsRow({ id: "pg/text@1" }).build(),
  );
}

export async function updatePresenceConfirmation(
  context: { eventId: string; guestId: string },
  input: {
    status: "CONFIRMED" | "DECLINED";
    adultCount: number;
    childCount: number;
  },
  now = new Date(),
): Promise<
  PresenceMutationResult<{
    revision: number;
    rsvpStatus: "CONFIRMED" | "DECLINED";
    adultCount: number;
    childCount: number;
  }>
> {
  return db.transaction(async tx => {
    const orm = tx.orm.public;
    const guest = await orm.PresenceGuest.select("id")
      .include("event", event => event.select("status", "confirmationDeadline"))
      .first({ id: context.guestId, eventId: context.eventId });
    if (!guest?.event) return { ok: false, code: "NOT_FOUND" };
    if (guest.event.status !== "PUBLISHED" || guest.event.confirmationDeadline < now) {
      return { ok: false, code: "CLOSED" };
    }
    const adultCount = input.status === "CONFIRMED" ? input.adultCount : 0;
    const childCount = input.status === "CONFIRMED" ? input.childCount : 0;
    const companionCount = Math.max(0, adultCount + childCount - 1);
    requireRecord(
      await orm.PresenceGuest.where({ id: context.guestId }).select("id").updateFirst({
        rsvpStatus: input.status,
        adultCount,
        childCount,
        companionCount,
        companionLimit: companionCount,
        respondedAt: now,
      }),
    );
    const revision = await bumpPublicRevision(tx, context.eventId);
    await orm.PresenceActivity.create({
      eventId: context.eventId,
      guestId: context.guestId,
      action: input.status === "CONFIRMED" ? "CONFIRM_ATTENDANCE" : "DECLINE_ATTENDANCE",
      entityType: "PresenceGuest",
      entityId: context.guestId,
      metadata: {
        adultCount,
        childCount,
      },
    });
    return {
      ok: true,
      value: {
        revision,
        rsvpStatus: input.status,
        adultCount,
        childCount,
      },
    };
  });
}

export async function reservePresenceGift(
  context: { eventId: string; guestId: string },
  giftId: string,
  now = new Date(),
): Promise<PresenceMutationResult<{ revision: number }>> {
  return db.transaction(async tx => {
    const orm = tx.orm.public;
    const currentEvent = await orm.PresenceEvent.select("status").first({ id: context.eventId });
    if (!currentEvent) return { ok: false, code: "NOT_FOUND" };
    if (currentEvent.status !== "PUBLISHED") {
      return { ok: false, code: "CLOSED" };
    }

    await lockGift(tx, context.eventId, giftId);

    const gift = await orm.PresenceGift.select("id", "quantity", "reservedManually", "reservedByGuestId").first({
      id: giftId,
      eventId: context.eventId,
      active: true,
    });
    if (!gift) return { ok: false, code: "NOT_FOUND" };

    const existing = await orm.PresenceGiftReservation.select("id").first({ giftId, guestId: context.guestId });
    if (existing) {
      const unchangedEvent = await orm.PresenceEvent.select("publicRevision").firstOrThrow({ id: context.eventId });
      return { ok: true, value: { revision: unchangedEvent.publicRevision } };
    }

    const { reservationCount } = await orm.PresenceGiftReservation.where({ giftId }).aggregate(aggregate => ({ reservationCount: aggregate.count() }));
    const used = reservationCount + (gift.reservedManually ? 1 : 0);
    if (gift.quantity !== null && used >= gift.quantity) {
      return { ok: false, code: "CONFLICT" };
    }

    await orm.PresenceGiftReservation.create({ giftId, guestId: context.guestId, reservedAt: now });

    const [claimed] = await orm.PresenceGift.where({ id: gift.id })
      .select("id")
      .updateAll((row, { fns }) => ({
        ...(gift.reservedByGuestId ? {} : { reservedByGuestId: context.guestId, reservedAt: now }),
        version: fns.raw`${row.version} + 1`.returns("pg/int4@1"),
      }));
    requireRecord(claimed);

    const revision = await bumpPublicRevision(tx, context.eventId);
    await orm.PresenceActivity.create({
      eventId: context.eventId,
      guestId: context.guestId,
      action: "RESERVE_GIFT",
      entityType: "PresenceGift",
      entityId: giftId,
    });
    return { ok: true, value: { revision } };
  });
}

export async function releasePresenceGift(
  context: { eventId: string; guestId: string },
  giftId: string,
): Promise<PresenceMutationResult<{ revision: number }>> {
  return db.transaction(async tx => {
    const orm = tx.orm.public;
    const eventStatus = await orm.PresenceEvent.select("status").first({ id: context.eventId });
    if (!eventStatus) return { ok: false, code: "NOT_FOUND" };
    if (eventStatus.status !== "PUBLISHED") {
      return { ok: false, code: "CLOSED" };
    }

    await lockGift(tx, context.eventId, giftId);

    const gift = await orm.PresenceGift.select("id", "reservedManually", "reservedByGuestId", "reservedAt").first({
      id: giftId,
      eventId: context.eventId,
      active: true,
    });
    if (!gift) return { ok: false, code: "NOT_FOUND" };

    const reservation = await orm.PresenceGiftReservation.select("id").first({ giftId, guestId: context.guestId });
    if (!reservation) {
      const unchangedEvent = await orm.PresenceEvent.select("publicRevision").firstOrThrow({ id: context.eventId });
      return { ok: true, value: { revision: unchangedEvent.publicRevision } };
    }

    requireRecord(await orm.PresenceGiftReservation.where({ id: reservation.id }).select("id").deleteFirst());

    let replacement: { guestId: string; reservedAt: Date } | null = null;
    if (gift.reservedByGuestId === context.guestId) {
      replacement = await orm.PresenceGiftReservation.where({ giftId })
        .orderBy(row => row.reservedAt.asc())
        .select("guestId", "reservedAt")
        .first();
    }

    const [released] = await orm.PresenceGift.where({ id: gift.id })
      .select("id")
      .updateAll((row, { fns }) => ({
        ...(gift.reservedByGuestId === context.guestId
          ? {
              reservedByGuestId: replacement?.guestId ?? null,
              reservedAt: replacement?.reservedAt ?? (gift.reservedManually ? gift.reservedAt : null),
            }
          : {}),
        version: fns.raw`${row.version} + 1`.returns("pg/int4@1"),
      }));
    requireRecord(released);

    const revision = await bumpPublicRevision(tx, context.eventId);
    await orm.PresenceActivity.create({
      eventId: context.eventId,
      guestId: context.guestId,
      action: "RELEASE_GIFT",
      entityType: "PresenceGift",
      entityId: giftId,
    });
    return { ok: true, value: { revision } };
  });
}
