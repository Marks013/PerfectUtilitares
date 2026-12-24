import { canonicalBranchCode } from "@/lib/escalas/branch/branch-code";
import { planningMonth } from "@/lib/escalas/calendar/planning-month";
import { planPeriod } from "./plan-selector";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";

function latest(plans: readonly WorkspaceSummary[]) {
  return plans
    .map(plan => ({ plan, month: planPeriod(plan).key }))
    .sort(
      (a, b) => b.month.localeCompare(a.month) || b.plan.input.endDate.localeCompare(a.plan.input.endDate) || b.plan.updatedAt.localeCompare(a.plan.updatedAt),
    )[0];
}

function monthAfter(month: string): string {
  const [year, number] = month.split("-").map(Number);
  return number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, "0")}`;
}

/** What a new plan starts with: the branch's known name and the month after its latest plan. */
export function createPlanDefaults(plans: readonly WorkspaceSummary[], branch: string, openId?: string) {
  const code = canonicalBranchCode(branch);
  const own = code ? latest(plans.filter(plan => canonicalBranchCode(plan.input.branchCode) === code)) : undefined;
  // Before a branch is typed, follow the plan on screen. A branch without plans starts in the current month.
  const open = plans.find(plan => plan.id === openId);
  const reference = code ? own?.month : open ? planPeriod(open).key : latest(plans)?.month;
  return { name: own?.plan.input.branchName ?? "", month: reference ? monthAfter(reference) : planningMonth() };
}
