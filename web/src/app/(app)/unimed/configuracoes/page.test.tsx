import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const { requireManager } = vi.hoisted(() => ({ requireManager: vi.fn() }));
vi.mock("@/components/unimed/manager-page-access", () => ({ requireUnimedManagerPage: requireManager }));
vi.mock("@/components/unimed/unimed-configuration-manager", () => ({ UnimedConfigurationManager: () => <p>Configurações gerais</p> }));
vi.mock("@/components/unimed/unimed-module-nav", () => ({ UnimedModuleNav: () => null }));

import UnimedConfigurationPage from "./page";

describe("conferência de e-mails em Configurações Unimed", () => {
  it.each(["ADMIN", "MANAGER"])("reserva o painel para administração, mesmo com nível %s", async level => {
    requireManager.mockResolvedValueOnce({ level, role: level === "ADMIN" ? "ADMIN" : "STANDARD" });
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>{await UnimedConfigurationPage()}</QueryClientProvider>,
    );
    expect(markup).toContain("Configurações gerais");
    if (level === "ADMIN") {
      expect(markup).toContain("Consultar envios");
      expect(markup).toContain("Esta ação não envia mensagens");
    } else {
      expect(markup).not.toContain("Consultar envios");
    }
  });
});
