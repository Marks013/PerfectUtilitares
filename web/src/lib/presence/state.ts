import { db } from "@/lib/db";
import { parsePresenceTheme } from "@/lib/presence/theme";

export async function readPresenceState(context: { eventId: string; guestId: string }, now = new Date()) {
  const event = await db.orm.public.PresenceEvent.select(
    "eventSlug",
    "title",
    "description",
    "startsAt",
    "venueName",
    "venueAddress",
    "confirmationDeadline",
    "timeZone",
    "status",
    "theme",
    "publicRevision",
  )
    .include("guests", guests =>
      guests.where({ id: context.guestId }).select("guestSlug", "name", "rsvpStatus", "adultCount", "childCount", "respondedAt").limit(1),
    )
    .include("gifts", gifts =>
      gifts
        .where({ active: true })
        .orderBy([gift => gift.position.asc(), gift => gift.createdAt.asc()])
        .select("id", "categoryId", "emoji", "title", "description", "externalUrl", "position", "quantity", "reservedManually")
        .include("reservations", reservations =>
          reservations.combine({ mine: reservations.where({ guestId: context.guestId }).select("id").limit(1), total: reservations.count() }),
        )
        .include("category", category => category.select("id", "name", "emoji", "position")),
    )
    .first({ id: context.eventId });

  const guest = event?.guests[0];
  if (!event || !guest) return null;

  return {
    revision: event.publicRevision,
    event: {
      eventSlug: event.eventSlug,
      title: event.title,
      description: event.description,
      startsAt: event.startsAt.toISOString(),
      venueName: event.venueName,
      venueAddress: event.venueAddress,
      confirmationDeadline: event.confirmationDeadline.toISOString(),
      timeZone: event.timeZone,
      status: event.status,
      theme: parsePresenceTheme(event.theme),
      confirmationOpen: event.status === "PUBLISHED" && event.confirmationDeadline >= now,
    },
    guest: {
      ...guest,
      respondedAt: guest.respondedAt?.toISOString() ?? null,
    },
    gifts: event.gifts.map(({ reservations, reservedManually, ...gift }) => {
      const reservedCount = reservations.total + (reservedManually ? 1 : 0);
      const unlimited = gift.quantity === null;
      return {
        ...gift,
        reservedManually,
        reservedCount,
        availableCount: unlimited ? null : Math.max(0, (gift.quantity ?? 0) - reservedCount),
        unlimited,
        reserved: !unlimited && reservedCount >= (gift.quantity ?? 0),
        reservedByMe: reservations.mine.length > 0,
      };
    }),
  };
}
