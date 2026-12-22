import { expect, test } from "./fixtures";

test("the keyboard skip link reveals the dashboard heading below the sticky header", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 480 });
  await page.goto("/dashboard");

  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Ir para o conteúdo" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  await expect.poll(() => page.getByRole("heading", { name: "Ferramentas online" }).evaluate((heading) => {
    const header = heading.ownerDocument.querySelector("header");
    if (!header) throw new Error("Cabeçalho da aplicação ausente");
    return heading.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
  })).toBeGreaterThanOrEqual(0);
});

test("as respostas JSON do Escalas saem compactadas", async ({ request }) => {
  const response = await request.get("/api/escalas", { headers: { "accept-encoding": "gzip" } });

  expect(response.headers()["content-encoding"]).toBe("gzip");
});
