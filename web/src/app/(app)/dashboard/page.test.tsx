import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import DashboardPage from "./page";

const mocks = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const findFirst = dbFake.models.UnimedUserAccess.first;

beforeEach(() => {
  vi.stubEnv("REAJUSTE_SALARIAL_ENABLED", undefined);
  dbFake.reset();
  mocks.auth.mockResolvedValue({
    user: { id: "admin-id", tenantId: "tenant-id", role: "ADMIN", status: "ACTIVE" },
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("dashboard module discovery", () => {
  it("hides Reajuste even from administrators by default", async () => {
    const view = renderToStaticMarkup(await DashboardPage());
    expect(view).not.toContain('href="/reajuste-salarial"');
    for (const route of ["/escala", "/unimed", "/pdf", "/fotos", "/jornada/validar"]) {
      expect(view).toContain(`href="${route}"`);
    }
    expect(view.indexOf('href="/jornada/validar"')).toBeLessThan(view.indexOf('id="area-operacional"'));
  });

  it("keeps the prior discovery rules and exposes the Escalas entry to guests", async () => {
    vi.stubEnv("REAJUSTE_SALARIAL_ENABLED", "true");
    expect(renderToStaticMarkup(await DashboardPage())).toContain('href="/reajuste-salarial"');
    mocks.auth.mockResolvedValue(null);
    const guest = renderToStaticMarkup(await DashboardPage());
    for (const route of ["/reajuste-salarial", "/unimed"]) {
      expect(guest).not.toContain(`href="${route}"`);
    }
    for (const route of ["/jornada/validar", "/fotos", "/pdf", "/escala"]) {
      expect(guest).toContain(`href="${route}"`);
    }
    expect(guest.indexOf('href="/fotos"')).toBeLessThan(guest.indexOf('href="/pdf"'));
    expect(guest.indexOf('href="/pdf"')).toBeLessThan(guest.indexOf('href="/jornada/validar"'));
  });

  it("shows the Unimed shortcut for an operator with an active grant", async () => {
    mocks.auth.mockResolvedValue({
      user: { id: "operator-id", tenantId: "tenant-id", role: "OPERATOR", status: "ACTIVE" },
    });
    findFirst.mockResolvedValueOnce({ id: "grant" });
    expect(renderToStaticMarkup(await DashboardPage())).toContain('href="/unimed"');
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "operator-id", tenantId: "tenant-id", active: true },
      }),
    );
  });

  it("explains the restricted Escalas entry and preserves one link per public tool", async () => {
    mocks.auth.mockResolvedValue(null);
    const guest = renderToStaticMarkup(await DashboardPage());
    const entries = [...guest.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].filter(([, , content]) => content.includes("<strong>"));
    expect(entries.map(([, href]) => href)).toEqual(["/fotos", "/pdf", "/jornada/validar", "/escala"]);
    expect(entries.at(-1)?.[2]).toContain("Acesso restrito");
    // Sem aria-label, o nome falado do cartão é o próprio texto visível.
    for (const [link] of entries) expect(link).not.toMatch(/<a[^>]*aria-label/);
  });
});
