import type { PresenceStateContract } from "@/lib/presence/public-contract";

type Gift = PresenceStateContract["gifts"][number];

/** Groups by category. The guest's own choices come first and gifts taken by others go last. */
export function invitationGiftGroups(gifts: Gift[]) {
  const groups = new Map<string, { id: string; name: string; emoji: string; position: number; gifts: Gift[] }>();
  for (const gift of gifts) {
    const id = gift.category?.id ?? "uncategorized";
    const group = groups.get(id) ?? {
      id,
      name: gift.category?.name ?? "Outros presentes",
      emoji: gift.category?.emoji ?? "🎁",
      position: gift.category?.position ?? Number.MAX_SAFE_INTEGER,
      gifts: [],
    };
    group.gifts.push(gift);
    groups.set(id, group);
  }
  const priority = (gift: Gift) => (gift.reservedByMe ? 0 : gift.reserved ? 2 : 1);
  const mine = (group: { gifts: Gift[] }) => Number(group.gifts.some((gift) => gift.reservedByMe));
  return [...groups.values()]
    .map((group) => ({ ...group, gifts: [...group.gifts].sort((left, right) => priority(left) - priority(right)) }))
    .sort((left, right) => mine(right) - mine(left) || left.position - right.position);
}
