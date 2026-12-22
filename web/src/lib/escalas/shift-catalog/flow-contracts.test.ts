import { describe, expect, it } from "vitest";
import { turnoCatalogOptionsSchema } from "./flow-contracts";

describe("shift options contract", () => {
  it("bounds identifiers and contextual pagination", () => {
    const query = { workspaceId: "w", employeeId: "p", expectedRevision: "1", effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-31" };
    expect(turnoCatalogOptionsSchema.parse(query).limit).toBe(30);
    expect(turnoCatalogOptionsSchema.safeParse({ ...query, workspaceId: "w".repeat(101) }).success).toBe(false);
    for (const extra of [{ limit: 101 }, { effectiveUntil: "2026-11-30" }, { effectiveFrom: "2026-02-30" }, { cursor: -1 }, { tenantId: "other" }]) {
      expect(turnoCatalogOptionsSchema.safeParse({ ...query, ...extra }).success).toBe(false);
    }
  });
});
