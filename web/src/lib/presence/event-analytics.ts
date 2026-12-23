/** Totais mostrados no painel do evento: respostas, presentes e entregas de e-mail. */

type GiftRow = {
  active: boolean;
  quantity: number | null;
  reservedManually: boolean;
  _count: { reservations: number };
};

type RsvpGroup = {
  rsvpStatus: "PENDING" | "CONFIRMED" | "DECLINED";
  _count: { _all: number };
  _sum: { adultCount: number | null; childCount: number | null };
};

type DeliveryGroup = { status: string; _count: { _all: number } };

export function withGiftAvailability<T extends GiftRow>(rows: readonly T[]) {
  return rows.map(({ _count, ...gift }) => {
    const reservedCount = _count.reservations + (gift.reservedManually ? 1 : 0);
    return {
      ...gift,
      reservedCount,
      availableCount: gift.quantity === null ? null : Math.max(0, gift.quantity - reservedCount),
    };
  });
}

function summarizeRsvp(groups: readonly RsvpGroup[]) {
  const rsvp = { PENDING: 0, CONFIRMED: 0, DECLINED: 0, expectedAttendance: 0, adultsExpected: 0, childrenExpected: 0 };
  for (const group of groups) {
    rsvp[group.rsvpStatus] = group._count._all;
    if (group.rsvpStatus !== "CONFIRMED") continue;
    rsvp.adultsExpected = group._sum.adultCount ?? 0;
    rsvp.childrenExpected = group._sum.childCount ?? 0;
    rsvp.expectedAttendance = rsvp.adultsExpected + rsvp.childrenExpected;
  }
  return rsvp;
}

export function presenceEventAnalytics(
  rsvpGroups: readonly RsvpGroup[],
  deliveryGroups: readonly DeliveryGroup[],
  gifts: readonly { active: boolean; reservedCount: number }[],
) {
  const rsvp = summarizeRsvp(rsvpGroups);
  const guestTotal = rsvp.PENDING + rsvp.CONFIRMED + rsvp.DECLINED;
  const activeGifts = gifts.filter((gift) => gift.active);
  return {
    rsvp,
    responseRate: guestTotal === 0 ? 0 : Math.round(((rsvp.CONFIRMED + rsvp.DECLINED) / guestTotal) * 100),
    gifts: {
      active: activeGifts.length,
      reserved: activeGifts.filter((gift) => gift.reservedCount > 0).length,
    },
    deliveries: Object.fromEntries(deliveryGroups.map((group) => [group.status, group._count._all])),
  };
}
