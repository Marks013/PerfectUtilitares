import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";

export type WorkspaceSummary = Pick<EscalaWorkspace, "id" | "revision" | "status" | "updatedAt"> & {
  input: Pick<EscalaInput, "branchCode" | "branchName" | "startDate" | "endDate" | "periodMode" | "visibleMonth" | "planningWeekStartsOn">;
};
