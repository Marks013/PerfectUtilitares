import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LazyDetails } from "./lazy-details";

describe("seção montada só quando aberta", () => {
  it("mostra o título e não calcula o conteúdo recolhido", () => {
    const children = vi.fn(() => <p>Conteúdo pesado</p>);
    const html = renderToStaticMarkup(<LazyDetails summary="Ver as 3 ocorrências">{children}</LazyDetails>);
    expect(html).toContain("<summary");
    expect(html).toContain("Ver as 3 ocorrências");
    expect(html).not.toContain("Conteúdo pesado");
    expect(children).not.toHaveBeenCalled();
  });
});
