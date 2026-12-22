import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FilesArea } from "./files-area";

describe("aba Arquivos", () => {
  const render = (tab: "download" | "import", importer: React.ReactNode) =>
    renderToStaticMarkup(<FilesArea tab={tab} onTab={vi.fn()} downloads={<p>saída</p>} importer={importer} />);

  it("mostra um lado por vez e mantém os dois montados", () => {
    const html = render("import", <p>entrada</p>);
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>.*Importar planilha/);
    expect(html).toMatch(/hidden=""[^>]*><p>saída<\/p>/);
    expect(html).toContain("<div><p>entrada</p></div>");
  });

  it("sem permissão de importar, não oferece a troca e mostra os arquivos", () => {
    const html = render("import", false);
    expect(html).not.toContain("<button");
    expect(html).not.toContain('hidden=""');
    expect(html).toContain("saída");
  });
});
