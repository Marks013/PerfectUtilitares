import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { UnimedAccessLogoutButton } from "./unimed-access-logout-button";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));

describe("botão de trancar o módulo Unimed", () => {
  it("diz que bloqueia o módulo e não confunde com sair da conta", () => {
    const html = renderToStaticMarkup(<UnimedAccessLogoutButton />);
    expect(html).toContain('aria-label="Bloquear módulo Unimed"');
    expect(html).toContain("Bloquear módulo</span>");
    expect(html).not.toContain(">Sair<");
  });
});
