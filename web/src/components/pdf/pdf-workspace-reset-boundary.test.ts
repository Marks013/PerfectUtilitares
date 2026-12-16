import { describe, expect, it } from "vitest";
import { getPdfWorkspaceResetConfirmation } from "./pdf-workspace-reset-boundary";

describe("confirmação para limpar uma ferramenta PDF", () => {
  it("não pede confirmação quando não há conteúdo", () => {
    expect(getPdfWorkspaceResetConfirmation({ hasWork: false, processing: false })).toBeNull();
  });

  it("explica o descarte de seleção e resultado", () => {
    expect(getPdfWorkspaceResetConfirmation({ hasWork: true, processing: false })).toContain(
      "Os arquivos e resultados sairão desta tela.",
    );
  });

  it("não sugere que a limpeza cancela processamento remoto", () => {
    const message = getPdfWorkspaceResetConfirmation({ hasWork: true, processing: true });
    expect(message).toContain("O acompanhamento será interrompido");
    expect(message).toContain("O servidor pode concluir um processamento já iniciado.");
  });
});
