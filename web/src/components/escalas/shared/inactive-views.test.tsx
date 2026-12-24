import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildEscalaDiagnostics } from "@/lib/escalas/presentation/diagnostics";
import type { EscalaValidation } from "@/lib/escalas/types";
import { newInput } from "../workspace/workspace-model";
import { ValidationResults } from "../review/results";

vi.mock("@/lib/escalas/presentation/diagnostics", async importActual => {
  const actual = await importActual<typeof import("@/lib/escalas/presentation/diagnostics")>();
  return { ...actual, buildEscalaDiagnostics: vi.fn(actual.buildEscalaDiagnostics) };
});
const validation: EscalaValidation = { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null };
describe("inactive scheduling views", () => {
  beforeEach(() => {
    vi.mocked(buildEscalaDiagnostics).mockClear();
  });
  it("does not calculate review diagnostics while its area is inactive", () => {
    const input = newInput("08", "Teste", "2026-11", 42);
    renderToStaticMarkup(<ValidationResults active={false} input={input} validation={validation} />);
    expect(buildEscalaDiagnostics).not.toHaveBeenCalled();
  });
});
