import { describe, expect, it } from "vitest";
import { invitationGiftGroups } from "./invitation-gifts";

type Gift = Parameters<typeof invitationGiftGroups>[0][number];

const gift = (id: string, fields: Partial<Gift> = {}): Gift =>
  ({
    id,
    emoji: "🎁",
    title: id,
    description: null,
    externalUrl: null,
    category: null,
    quantity: 1,
    reservedCount: 0,
    availableCount: 1,
    unlimited: false,
    reserved: false,
    reservedByMe: false,
    ...fields,
  }) as Gift;
const category = (id: string, position: number) => ({ id, name: id, emoji: "🍳", position }) as Gift["category"];

describe("invitationGiftGroups", () => {
  it("puts the guest's choice first and gifts taken by others last", () => {
    const [group] = invitationGiftGroups([gift("taken", { reserved: true }), gift("free"), gift("mine", { reservedByMe: true })]);
    expect(group).toMatchObject({ id: "uncategorized", name: "Outros presentes" });
    expect(group.gifts.map(item => item.id)).toEqual(["mine", "free", "taken"]);
  });

  it("orders categories by position, the one with the guest's choice first and uncategorized last", () => {
    const gifts = [gift("loose"), gift("second", { category: category("b", 2) }), gift("first", { category: category("a", 1) })];
    expect(invitationGiftGroups(gifts).map(group => group.id)).toEqual(["a", "b", "uncategorized"]);
    expect(invitationGiftGroups([...gifts, gift("picked", { category: category("b", 2), reservedByMe: true })]).map(group => group.id)).toEqual([
      "b",
      "a",
      "uncategorized",
    ]);
  });
});
