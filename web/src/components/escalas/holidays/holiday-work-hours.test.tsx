import { describe, expect, it, vi } from "vitest";
import { renderWithQueries } from "../access-test-support";
import { HolidayWorkHours } from "./holiday-work-hours";

// Leitura, gravação, recusas, remoção e consulta são exercitadas em e2e/escalas-grade-dias.spec.ts.
describe("horas trabalhadas no feriado da grade", () => {
  it("anuncia a conferência do lançamento sem oferecer escrita antes da leitura", () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    const html = renderWithQueries(<HolidayWorkHours workspaceId="draft1" revision={8} employeeId="enc1" date="2026-12-25" />);
    expect(html).toContain("Trabalho no feriado");
    expect(html).toContain("Conferindo lançamento…");
    expect(html).not.toContain("<form");
    expect(fetcher).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
