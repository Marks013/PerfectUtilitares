import { describe, expect, it } from "vitest";
import {
  trainingPlacementOnDate,
  trainingPlacementSchema,
  trainingPlacementsInRange,
} from "./training-placement";

const base = {
  id: "training-1",
  registration: "0007",
  fromBranchCode: "06",
  toBranchCode: "07",
  startDate: "2026-12-13",
  endDate: "2026-12-19",
};
const next = { ...base, id: "training-2", toBranchCode: "08", startDate: "2026-12-20", endDate: "2026-12-21" };

describe("training placements", () => {
  it("canonicalizes branches but preserves exact registrations including leading zeros", () => {
    expect(trainingPlacementSchema.parse({ ...base, fromBranchCode: "006", toBranchCode: " 7 " })).toEqual(base);
    expect(trainingPlacementSchema.safeParse({ ...base, registration: "0007 " }).success).toBe(false);
    expect(trainingPlacementSchema.safeParse({ ...base, toBranchCode: "006" }).success).toBe(false);
  });

  it("validates civil dates and supports a single training day", () => {
    expect(trainingPlacementSchema.safeParse({ ...base, startDate: "2026-02-29" }).success).toBe(false);
    expect(trainingPlacementSchema.safeParse({ ...base, startDate: "2026-12-20" }).success).toBe(false);
    expect(trainingPlacementSchema.safeParse({ ...base, startDate: base.endDate }).success).toBe(true);
    expect(trainingPlacementSchema.safeParse({ ...base, confirmed: true }).success).toBe(false);
  });

  it("queries overlapping dates inclusively and never aliases zero-padded registrations", () => {
    const other = { ...base, id: "training-3", registration: "7" };
    const registry = [base, next, other];
    expect(trainingPlacementsInRange(registry, { startDate: base.endDate, endDate: next.startDate })).toEqual(registry);
    expect(trainingPlacementsInRange(registry, { startDate: base.endDate, endDate: next.startDate }, "7")).toEqual([other]);
    expect(trainingPlacementOnDate(registry, "0007", base.startDate)).toEqual(base);
    expect(trainingPlacementOnDate(registry, "0007", base.endDate)).toEqual(base);
    expect(trainingPlacementOnDate(registry, "0007", next.startDate)).toEqual(next);
    expect(trainingPlacementOnDate(registry, "0007", "2026-12-12")).toBeUndefined();
    expect(() => trainingPlacementOnDate(registry, " 0007", base.startDate)).toThrow(
      expect.objectContaining({ code: "ESCALA_TRAINING_INVALID_QUERY" }),
    );
  });
});
