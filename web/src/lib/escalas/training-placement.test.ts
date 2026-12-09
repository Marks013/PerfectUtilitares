import { describe, expect, it } from "vitest";
import {
  cancelTrainingPlacement,
  createTrainingPlacement,
  editTrainingPlacement,
  trainingPlacementOnDate,
  trainingPlacementRegistrySchema,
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

  it("rejects duplicate IDs across registrations and overlapping dates for one exact registration", () => {
    const registry = createTrainingPlacement([], base);
    expect(() => createTrainingPlacement(registry, { ...base, registration: "7" })).toThrow(
      expect.objectContaining({ status: 409, code: "ESCALA_TRAINING_DUPLICATE_ID" }),
    );
    expect(() => createTrainingPlacement(registry, { ...next, startDate: base.endDate })).toThrow(
      expect.objectContaining({ status: 409, code: "ESCALA_TRAINING_OVERLAP" }),
    );
    expect(createTrainingPlacement(registry, { ...base, id: next.id, registration: "7" })).toHaveLength(2);
    expect(createTrainingPlacement(registry, next)).toEqual([base, next]);
    expect(registry).toEqual([base]);
  });

  it("rejects overlapping intervals in stored data regardless of insertion order", () => {
    const long = { ...base, endDate: "2026-12-31" };
    const nested = { ...base, id: "training-3", startDate: "2026-12-15", endDate: "2026-12-15" };
    const parsed = trainingPlacementRegistrySchema.safeParse([next, nested, long]);
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error("Expected overlapping records to be rejected.");
    expect(parsed.error.issues.map(issue => issue.path)).toEqual([[1, "startDate"], [0, "startDate"]]);
  });

  it("edits a placement by ID, excludes the record itself from overlap and protects its identity", () => {
    const registry = [base, next];
    const edited = editTrainingPlacement(registry, base.id, {
      toBranchCode: "009", startDate: base.startDate, endDate: base.endDate,
    });
    expect(edited).toEqual([{ ...base, toBranchCode: "09" }, next]);
    expect(registry).toEqual([base, next]);
    expect(() => editTrainingPlacement(registry, base.id, {
      toBranchCode: "09", startDate: base.startDate, endDate: next.startDate,
    })).toThrow(expect.objectContaining({ code: "ESCALA_TRAINING_OVERLAP" }));
    expect(() => editTrainingPlacement(registry, base.id, { ...base, registration: "7" })).toThrow(
      expect.objectContaining({ code: "ESCALA_TRAINING_INVALID" }),
    );
    expect(() => editTrainingPlacement(registry, "unknown", {})).toThrow(
      expect.objectContaining({ status: 404, code: "ESCALA_TRAINING_NOT_FOUND" }),
    );
  });

  it("cancels only the selected ID without editing the input or another placement", () => {
    const registry = [base, next];
    const result = cancelTrainingPlacement(registry, base.id);
    expect(result).toEqual([next]);
    expect(registry).toEqual([base, next]);
    expect(() => cancelTrainingPlacement(result, base.id)).toThrow(expect.objectContaining({ status: 404 }));
    expect(createTrainingPlacement(result, { ...base, id: "new-id" })).toHaveLength(2);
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
