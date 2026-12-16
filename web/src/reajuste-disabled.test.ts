import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, proxy } from "@/proxy";

beforeEach(() => vi.stubEnv("REAJUSTE_SALARIAL_ENABLED", undefined));
afterEach(() => vi.unstubAllEnvs());

describe("Reajuste module suspension", () => {
  it.each([
    ["/reajuste-salarial", "GET"], ["/reajuste-salarial/acesso?next=%2Freajuste-salarial", "GET"],
    ["/reajuste-salarial/relatorio.pdf", "HEAD"], ["/api/reajuste-salarial/access/session", "POST"],
    ["/api/reajuste-salarial/access/session", "DELETE"], ["/api/reajuste-salarial/gerar", "POST"],
    ["/api/reajuste-salarial/eventos/analisar", "POST"], ["/api/reajuste-salarial/eventos/gerar", "POST"],
    ["/api/reajuste-salarial/reajuste/analisar", "POST"], ["/api/reajuste-salarial/reajuste/gerar", "POST"],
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

  it.each(["/escala", "/api/escalas", "/unimed", "/api/unimed", "/pdf", "/api/pdf/jobs", "/jornada/validar", "/api/reajuste-salarial-outro"])(
    "keeps %s outside the suspension", path => {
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
