import { renderAsAdministrator as renderToStaticMarkup } from "../access-test-support";
import { describe, expect, it, vi } from "vitest";
import type { EscalaInput } from "@/lib/escalas/types";
import { GenerationModeOption } from "./generation-mode-option";
import { newInput } from "../workspace/workspace-model";

describe("opção de geração na jornada de 42 horas", () => {
  const render = (input: EscalaInput, readOnly = false) => renderToStaticMarkup(
    <GenerationModeOption input={input} disabled={false} readOnly={readOnly} onChange={vi.fn()} />);

  it("esconde a sugestão de horários e mantém só a geração de folgas", () => {
    const html = render(newInput("11", "Loja", "2026-11", 42));
    expect(html).toContain("Jornada de 42 horas: só folgas.");
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain("Só horários");
    expect(html).not.toContain("Folgas e horários");
    expect(html).not.toContain("Selecionar geração de folgas");
  });

  it("oferece trocar para folgas quando um rascunho antigo de 42h ainda sugere horários", () => {
    const legacy: EscalaInput = { ...newInput("11", "Loja", "2026-11", 42), generationMode: "DAYS_AND_HOURS" };
    expect(render(legacy)).toContain("Selecionar geração de folgas");
    expect(render(legacy, true)).toContain("Peça à administração para selecionar a geração de folgas");
    expect(render(newInput("11", "Loja", "2026-11", 44))).toContain("Folgas e horários");
  });
});
