import { describe, expect, it } from "vitest";
import type { PresenceGiftAdmin } from "./presence-admin-model";
import { giftFormValues, giftGroups, giftPayload } from "./presence-gift-model";

const gift = (fields: Partial<PresenceGiftAdmin>): PresenceGiftAdmin => ({
  id: "g1",
  categoryId: null,
  emoji: "🎁",
  title: "Panelas",
  description: null,
  externalUrl: null,
  position: 0,
  active: true,
  quantity: 1,
  reservedCount: 0,
  availableCount: 1,
  reservedManually: false,
  reservedAt: null,
  reservedByGuest: null,
  ...fields,
});

describe("gift form", () => {
  const values = giftFormValues();

  it("sends a new gift as available, with one unit and no category", () => {
    expect(giftPayload({ ...values, title: "Panelas" }, [])).toEqual({
      categoryId: null,
      emoji: "🎁",
      title: "Panelas",
      description: "",
      externalUrl: null,
      quantity: 1,
      reservedManually: false,
      reservedByGuestId: null,
    });
  });

  it("limits the quantity and ignores it for unlimited gifts", () => {
    expect(giftPayload({ ...values, quantity: "" }, []).quantity).toBe(1);
    expect(giftPayload({ ...values, quantity: "12000" }, []).quantity).toBe(9999);
    expect(giftPayload({ ...values, quantity: "7", availability: "UNLIMITED" }, []).quantity).toBeNull();
  });

  it("keeps, marks or links the reservation as chosen", () => {
    const kept = giftPayload({ ...values, reservation: "KEEP" }, []);
    expect(kept).not.toHaveProperty("reservedManually");
    expect(kept).not.toHaveProperty("reservedByGuestId");
    expect(giftPayload({ ...values, reservation: "MARKED" }, [])).toMatchObject({ reservedManually: true, reservedByGuestId: null });
    expect(giftPayload({ ...values, reservation: "guest:abc" }, [])).toMatchObject({ reservedManually: false, reservedByGuestId: "abc" });
  });

  it("drops a category that was deleted while the form was open", () => {
    expect(giftPayload({ ...values, categoryId: "gone" }, [{ id: "kept" }]).categoryId).toBeNull();
    expect(giftPayload({ ...values, categoryId: "kept" }, [{ id: "kept" }]).categoryId).toBe("kept");
  });

  it("starts an edit from the saved gift", () => {
    expect(giftFormValues(gift({ quantity: null, description: "Inox", categoryId: "c1" }))).toMatchObject({
      availability: "UNLIMITED",
      quantity: "1",
      reservation: "KEEP",
      description: "Inox",
      categoryId: "c1",
    });
  });
});

describe("gift list", () => {
  const categories = [{ id: "c1", emoji: "🍳", name: "Cozinha" }];
  const gifts = [
    gift({ id: "a", title: "Lençol" }),
    gift({ id: "b", title: "Panela", categoryId: "c1", reservedCount: 1, availableCount: 0 }),
    gift({ id: "c", title: "Vaso", active: false }),
  ];
  const ids = (query: string, status: string, category: string) =>
    giftGroups(gifts, categories, { query, status, category }).flatMap(group => group.gifts.map(item => item.id));

  it("groups by category, with the uncategorized last", () => {
    expect(giftGroups(gifts, categories, { query: "", status: "ALL", category: "ALL" }).map(group => group.name)).toEqual(["Cozinha", "Sem categoria"]);
  });

  it("searches without accents and filters by situation and category", () => {
    expect(ids(" lencol ", "ALL", "ALL")).toEqual(["a"]);
    expect(ids("", "AVAILABLE", "ALL")).toEqual(["a"]);
    expect(ids("", "RESERVED", "ALL")).toEqual(["b"]);
    expect(ids("", "HIDDEN", "ALL")).toEqual(["c"]);
    expect(ids("", "ALL", "UNCATEGORIZED")).toEqual(["a", "c"]);
    expect(ids("", "ALL", "c1")).toEqual(["b"]);
  });
});
