import { describe, expect, it } from "vitest";
import {
  formatUnimedCompetency,
  nextUnimedCompetency,
} from "@/lib/unimed/print-format";

describe("Unimed print format", () => {
  it("formats and advances a competency", () => {
    expect(formatUnimedCompetency("2026-08")).toBe("08/2026");
    expect(nextUnimedCompetency("2026-12")).toBe("01/2027");
  });
});
