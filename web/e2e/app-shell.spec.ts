import { loginAsAdmin } from "./admin-session";
import { expect, test } from "./fixtures";

test("the keyboard skip link reveals the dashboard heading below the sticky header", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 480 });
  await page.goto("/dashboard");

  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Ir para o conteúdo" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  await expect
    .poll(() =>
      page.getByRole("heading", { name: "Ferramentas online" }).evaluate(heading => {
        const header = heading.ownerDocument.querySelector("header");
        if (!header) throw new Error("Cabeçalho da aplicação ausente");
        return heading.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
      }),
    )
    .toBeGreaterThanOrEqual(0);
});

test("as respostas JSON do Escalas saem compactadas", async ({ request }) => {
  const response = await request.get("/api/escalas", { headers: { "accept-encoding": "gzip" } });

  expect(response.headers()["content-encoding"]).toBe("gzip");
});

test("a página não encontrada tem um só conteúdo principal", async ({ page }) => {
  // Endereço sem rota nenhuma: só o layout raiz.
  await page.goto("/endereco-que-nao-existe");
  await expect(page.getByRole("heading", { name: "Página não encontrada" })).toBeVisible();
  await expect(page.locator("main")).toHaveCount(1);

  // notFound() dentro do aplicativo.
  await loginAsAdmin(page);
  await page.goto("/admin/escalas/secao-que-nao-existe");
  await expect(page.getByRole("heading", { name: "Página não encontrada" })).toBeVisible();
  await expect(page.locator("main main")).toHaveCount(0);
  await expect(page.locator("main")).toHaveCount(1);
  await expect(page.getByRole("main")).toContainText("Página não encontrada");
});
