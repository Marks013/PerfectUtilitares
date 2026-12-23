import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import LoginPage from "./page";

vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("./actions", () => ({ loginAction: vi.fn() }));

async function render(searchParams: { callbackUrl?: string; error?: string }) {
  return renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve(searchParams) }));
}

describe("login page", () => {
  it("shows that access is temporarily unavailable instead of blaming the password", async () => {
    const html = await render({ error: "unavailable" });

    expect(html).toContain("O acesso está temporariamente indisponível");
    expect(html).not.toContain("senha não conferem");
  });

  it("does not carry an external callback into the form", async () => {
    expect(await render({ callbackUrl: "/\\attacker.example" })).toContain('name="callbackUrl" value="/dashboard"');
    expect(await render({ callbackUrl: "/jornada" })).toContain('name="callbackUrl" value="/jornada"');
  });
});
