import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as analisarEventos } from "@/app/api/reajuste-salarial/eventos/analisar/route";
import { POST as gerarEventos } from "@/app/api/reajuste-salarial/eventos/gerar/route";
import { POST as gerar } from "@/app/api/reajuste-salarial/gerar/route";
import { POST as analisarReajuste } from "@/app/api/reajuste-salarial/reajuste/analisar/route";
import { POST as gerarReajuste } from "@/app/api/reajuste-salarial/reajuste/gerar/route";
import { config, proxy } from "@/proxy";

// As rotas respondem antes de tocar em sessão ou banco; os módulos reais não carregam neste teste.
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

beforeEach(() => vi.stubEnv("REAJUSTE_SALARIAL_ENABLED", undefined));
afterEach(() => vi.unstubAllEnvs());

describe("Reajuste module suspension", () => {
  it.each([
    ["/reajuste-salarial", "GET"],
    ["/reajuste-salarial/acesso?next=%2Freajuste-salarial", "GET"],
    ["/reajuste-salarial/relatorio.pdf", "HEAD"],
    ["/api/reajuste-salarial/access/session", "POST"],
    ["/api/reajuste-salarial/access/session", "DELETE"],
  ])("blocks %s (%s) before the request reaches its handler", async (path, method) => {
    const url = `https://example.test${path}`;
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    const response = proxy(new NextRequest(url, { method }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "REAJUSTE_DISABLED" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(response.headers.get("x-middleware-next")).toBeNull();
  });

  // Envios de arquivo ficam fora do proxy, que cortaria o corpo em 10 MB: cada rota confere o módulo.
  it.each([
    ["gerar", gerar],
    ["eventos/analisar", analisarEventos],
    ["eventos/gerar", gerarEventos],
    ["reajuste/analisar", analisarReajuste],
    ["reajuste/gerar", gerarReajuste],
  ])("a rota %s recusa o envio com o módulo desativado", async (path, handler) => {
    const url = `https://example.test/api/reajuste-salarial/${path}`;
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
    const response = await handler(new Request(url, { method: "POST" }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "REAJUSTE_DISABLED" });
  });

  it.each(["/api/unimed/imports", "/api/unimed/imports/payroll-loans", "/api/fotos/lote"])("não deixa o proxy cortar o envio de %s", path => {
    expect(unstable_doesMiddlewareMatch({ config, url: `https://example.test${path}` })).toBe(false);
  });

  it.each(["/api/unimed/configuration", "/api/fotos/processar", "/api/reajuste-salarial/access/session", "/api/fotos/lotes"])("mantém o proxy em %s", path => {
    expect(unstable_doesMiddlewareMatch({ config, url: `https://example.test${path}` })).toBe(true);
  });

  it.each(["/escala", "/api/escalas", "/unimed", "/api/unimed", "/pdf", "/api/pdf/jobs", "/jornada/validar", "/api/reajuste-salarial-outro"])(
    "keeps %s outside the suspension",
    path => {
      expect(proxy(new NextRequest(`https://example.test${path}`)).headers.get("x-middleware-next")).toBe("1");
    },
  );

  it("reactivates only Reajuste without enabling Eventos", async () => {
    vi.stubEnv("REAJUSTE_SALARIAL_ENABLED", "true");
    vi.stubEnv("EVENTS_ENABLED", "false");
    expect(proxy(new NextRequest("https://example.test/reajuste-salarial")).headers.get("x-middleware-next")).toBe("1");
    const response = proxy(new NextRequest("https://example.test/api/presenca"));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "EVENTS_DISABLED" });
  });
});
