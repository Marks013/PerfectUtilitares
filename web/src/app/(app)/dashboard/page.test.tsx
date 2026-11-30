import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DashboardPage from "./page";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), findFirst: vi.fn() }));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/prisma", () => ({ prisma: { unimedUserAccess: { findFirst: mocks.findFirst } } }));

beforeEach(() => {
  vi.stubEnv("REAJUSTE_SALARIAL_ENABLED", undefined);
  mocks.auth.mockResolvedValue({ user: { role: "ADMIN", status: "ACTIVE" } });
});
afterEach(() => vi.unstubAllEnvs());

describe("dashboard module discovery", () => {
  it("hides Reajuste even from administrators by default", async () => {
    const view = renderToStaticMarkup(await DashboardPage());
    expect(view).not.toContain('href="/reajuste-salarial"');
    for (const route of ["/escala", "/unimed", "/pdf", "/fotos", "/jornada/validar"]) expect(view).toContain(`href="${route}"`);
  });

  it("restores the original admin-only discovery when Reajuste is enabled", async () => {
    vi.stubEnv("REAJUSTE_SALARIAL_ENABLED", "true");
    expect(renderToStaticMarkup(await DashboardPage())).toContain('href="/reajuste-salarial"');
    mocks.auth.mockResolvedValue(null);
    expect(renderToStaticMarkup(await DashboardPage())).not.toContain('href="/reajuste-salarial"');
  });
});
