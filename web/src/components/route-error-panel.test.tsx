import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { RouteErrorPanel } from "./route-error-panel";

const render = (error: unknown) =>
  renderToStaticMarkup(
    <RouteErrorPanel error={error} retry={() => undefined} title="Falhou" description="Tente de novo." />,
  );

describe("RouteErrorPanel", () => {
  it("mostra o código do erro do servidor e oferece nova tentativa", () => {
    const html = render(Object.assign(new Error("segredo"), { digest: "123abc" }));
    expect(html).toContain("Falhou");
    expect(html).toContain("<code>123abc</code>");
    expect(html).toContain("Tentar novamente");
    expect(html).not.toContain("segredo");
  });

  it("pede para recarregar quando a aba é de uma versão anterior", () => {
    const html = render(Object.assign(new Error("chunk"), { name: "ChunkLoadError" }));
    expect(html).toContain("O sistema foi atualizado");
    expect(html).toContain("Recarregar a página");
    expect(html).not.toContain("Tentar novamente");
  });

  it("aceita valor lançado que não é Error", () => {
    expect(render("texto")).toContain("Tentar novamente");
  });
});
