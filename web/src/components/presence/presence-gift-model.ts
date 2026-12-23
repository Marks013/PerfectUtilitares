import type { PresenceEventDetail, PresenceGiftAdmin } from "./presence-admin-model";

export type GiftCategory = PresenceEventDetail["giftCategories"][number];

export type GiftValues = {
  title: string;
  emoji: string;
  categoryId: string;
  availability: "LIMITED" | "UNLIMITED";
  quantity: string;
  /** KEEP (edit only), AVAILABLE, MARKED or guest:<id>. */
  reservation: string;
  externalUrl: string;
  description: string;
};

export function giftFormValues(gift?: PresenceGiftAdmin): GiftValues {
  return {
    title: gift?.title ?? "",
    emoji: gift?.emoji ?? "🎁",
    categoryId: gift?.categoryId ?? "",
    availability: gift?.quantity === null ? "UNLIMITED" : "LIMITED",
    quantity: String(gift?.quantity ?? 1),
    reservation: gift ? "KEEP" : "AVAILABLE",
    externalUrl: gift?.externalUrl ?? "",
    description: gift?.description ?? "",
  };
}

export function giftPayload(values: GiftValues, categories: ReadonlyArray<{ id: string }>) {
  const parsed = Number(values.quantity);
  const quantity = Number.isFinite(parsed) && parsed >= 1 ? Math.min(9999, Math.trunc(parsed)) : 1;
  const { reservation } = values;
  return {
    categoryId: categories.some(category => category.id === values.categoryId) ? values.categoryId : null,
    emoji: values.emoji || "🎁",
    title: values.title,
    description: values.description,
    externalUrl: values.externalUrl || null,
    quantity: values.availability === "UNLIMITED" ? null : quantity,
    ...(reservation === "KEEP"
      ? {}
      : {
          reservedManually: reservation === "MARKED",
          reservedByGuestId: reservation.startsWith("guest:") ? reservation.slice(6) : null,
        }),
  };
}

function normalizeSearch(text: string) {
  return text.toLocaleLowerCase("pt-BR").normalize("NFD").replace(/\p{M}/gu, "");
}

export function giftIsAvailable(gift: PresenceGiftAdmin) {
  return gift.active && (gift.quantity === null || gift.reservedCount < gift.quantity);
}

/** Filtered gifts under their categories; gifts without one come last. */
export function giftGroups(
  gifts: PresenceGiftAdmin[],
  categories: ReadonlyArray<{ id: string; emoji: string; name: string }>,
  { query, status, category }: { query: string; status: string; category: string },
) {
  const term = normalizeSearch(query.trim());
  const visible = gifts.filter(
    gift =>
      (!term || normalizeSearch(gift.title).includes(term) || normalizeSearch(gift.description ?? "").includes(term)) &&
      (status === "ALL" ||
        (status === "AVAILABLE" && giftIsAvailable(gift)) ||
        (status === "RESERVED" && gift.reservedCount > 0) ||
        (status === "HIDDEN" && !gift.active)) &&
      (category === "ALL" || (category === "UNCATEGORIZED" && !gift.categoryId) || gift.categoryId === category),
  );
  return [...categories.map(({ id, emoji, name }) => ({ id, emoji, name })), { id: null, emoji: "", name: "Sem categoria" }]
    .map(group => ({ ...group, gifts: visible.filter(gift => gift.categoryId === group.id) }))
    .filter(group => group.gifts.length > 0);
}
