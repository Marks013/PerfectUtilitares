import { describe, expect, it } from "vitest";
import { coverageAdvisoriesEnabled, withoutCoverageAdvisories } from "./coverage-advisories";
import type { EscalaIssue } from "../types";

const issue = (code: string, severity: EscalaIssue["severity"]): EscalaIssue => ({ code, severity, message: code });
const all = [
  issue("COVERAGE_REVIEW_PENDING", "WARNING"),
  issue("COVERAGE_PENDING", "WARNING"),
  issue("ESTIMATED_SECTOR_EMPTY", "WARNING"),
  issue("ESTIMATED_COVERAGE_GAP", "WARNING"),
  issue("COVERAGE_DEFICIT", "ERROR"),
  issue("POLICY_PENDING", "PENDING"),
];

describe("avisos de cobertura estimada", () => {
  it("stay off by default and only turn on with the build flag", () => {
    expect(coverageAdvisoriesEnabled({})).toBe(false);
    expect(coverageAdvisoriesEnabled({ NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES: "0" })).toBe(false);
    expect(coverageAdvisoriesEnabled({ NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES: "1" })).toBe(true);
  });

  it("hides only the advisory warnings and keeps confirmed deficits and other pendings", () => {
    expect(withoutCoverageAdvisories(all, false).map(item => item.code)).toEqual(["COVERAGE_DEFICIT", "POLICY_PENDING"]);
    expect(withoutCoverageAdvisories(all, true)).toEqual(all);
  });
});
