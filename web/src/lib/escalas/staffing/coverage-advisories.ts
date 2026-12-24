import type { EscalaIssue } from "../types";

/**
 * Coverage references (estimates, "COVERAGE_REVIEW_PENDING", missing-estimate and shortfall notes) are
 * advisory. The administrator does not use them today, so they stay off: no pending notice, no confirmation
 * step and nothing in publication. Code and stored data are kept; set (at build time, it is inlined for the browser) NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES=1 to show
 * them again. Confirmed minimum deficits (errors) are not advisory and are never filtered here.
 */
export function coverageAdvisoriesEnabled(
  env: Record<string, string | undefined> = { NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES: process.env.NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES },
): boolean {
  return env.NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES === "1";
}

const ADVISORY_CODES = new Set(["COVERAGE_REVIEW_PENDING", "COVERAGE_PENDING", "ESTIMATED_SECTOR_EMPTY", "ESTIMATED_COVERAGE_GAP"]);

export function withoutCoverageAdvisories(issues: EscalaIssue[], enabled = coverageAdvisoriesEnabled()): EscalaIssue[] {
  return enabled ? issues : issues.filter(issue => !(issue.severity === "WARNING" && ADVISORY_CODES.has(issue.code)));
}
