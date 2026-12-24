import { describe, expect, it, vi } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { renderWithQueries } from "../access-test-support";
import { DraftHolidayUpdate } from "./draft-holiday-update";
import { newInput } from "../workspace/workspace-model";

const workspace: EscalaWorkspace = {
  id: "plan",
  revision: 5,
  status: "DRAFT",
  canEdit: true,
  canPublish: true,
  updatedAt: "2026-12-08T13:00:00Z",
  input: newInput("02", "Icaraíma", "2027-01", 42),
  validation: { valid: true, readyToPublish: false, minimumCoverageMargin: 0, summaries: [], issues: [] },
};
// Prévia, aplicação, recusas e cliques repetidos são exercitados em e2e/escalas-grade-ajustes.spec.ts.
describe("atualização pontual de feriados no rascunho", () => {
  it("offers explicit preview only for drafts and does not fetch on render", () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    expect(renderWithQueries(<DraftHolidayUpdate workspace={workspace} onApplied={() => true} />)).toContain("Conferir feriados");
    expect(renderWithQueries(<DraftHolidayUpdate workspace={{ ...workspace, status: "PUBLISHED" }} onApplied={() => true} />)).toBe("");
    expect(fetcher).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
