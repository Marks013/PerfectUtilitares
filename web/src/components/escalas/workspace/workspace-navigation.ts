import { canonicalBranchCode } from "@/lib/escalas/branch/branch-code";
import type { EscalaInput } from "@/lib/escalas/types";

export type WorkspacePeriod = Pick<EscalaInput, "branchCode" | "startDate" | "endDate">;

export function sameWorkspacePeriod(left: WorkspacePeriod, right: WorkspacePeriod) {
  return canonicalBranchCode(left.branchCode) === canonicalBranchCode(right.branchCode) && left.startDate === right.startDate && left.endDate === right.endDate;
}

/** A candidate is separate from a saved draft. Saving does not apply it. */
export function pendingNavigation(dirty: boolean, candidatePending: boolean, discard: boolean) {
  return !discard && (dirty || candidatePending);
}
