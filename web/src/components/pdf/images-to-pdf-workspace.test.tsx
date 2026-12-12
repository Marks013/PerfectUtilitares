import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ImagesToPdfWorkspace } from "./images-to-pdf-workspace";

describe("JPG para PDF", () => {
  it("expõe tamanho da página como opções selecionadas e desativa limpar vazio", () => {
    const markup = renderToStaticMarkup(<ImagesToPdfWorkspace />);

    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Limpar trabalho<\/button>/);
  });
});
