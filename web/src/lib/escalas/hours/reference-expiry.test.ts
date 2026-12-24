import { expect, it } from "vitest";
import { newInput } from "@/components/escalas/workspace/workspace-model";
import { customExpiryReminder } from "./reference-notices";

it("flags only the last 30 days of a custom reference, without editing its review or validity", () => {
  const input = newInput("07", "Loja", "2027-01", 42);
  input.policy.normativeProfile = "CUSTOM";
  input.policy.validUntil = "2027-01-31";
  const original = structuredClone(input);
  expect(customExpiryReminder({ ...input, endDate: "2026-12-31" })).toBeUndefined();
  expect(customExpiryReminder({ ...input, endDate: "2027-01-01" })).toContain("31/01/2027");
  expect(customExpiryReminder({ ...input, endDate: "2027-02-01" })).toBeUndefined();
  expect(input).toEqual(original);
});
