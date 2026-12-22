import { expect, test } from "./fixtures";

const adminEmail = process.env.ADMIN_EMAIL;
const adminPassword = process.env.ADMIN_PASSWORD;

test.beforeEach(() => {
  test.skip(!adminEmail || !adminPassword, "Admin credentials are required");
});

test("login, session projection and authenticated navigation", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto("/login?callbackUrl=%2Fconta");
  const login = page.getByRole("form", { name: "Entrar" });
  await login.getByLabel("E-mail").fill(adminEmail!);
  await login.getByLabel("Senha", { exact: true }).fill(adminPassword!);
  await login.getByRole("button", { name: "Entrar", exact: true }).click();

  await expect(page).toHaveURL(/\/conta(?:\?|$)/, { timeout: 30_000 });
  await expect(page.getByRole("form", { name: "Perfil" }).getByLabel("Nome do usuário")).not.toHaveValue("");
  await expect(page.getByRole("form", { name: "Senha" }).getByRole("button", { name: "Trocar senha" })).toBeEnabled();
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("link", { name: "Administração", exact: true }).click();
  const adminNav = page.getByRole("navigation", { name: "Administração", exact: true });
  await expect(adminNav.getByRole("link", { name: "Usuários", exact: true })).toHaveAttribute("href", "/admin/usuarios");
  const events = adminNav.getByRole("link", { name: "Convites e eventos", exact: true });
  if (process.env.EVENTS_ENABLED === "true") {
    await expect(events).toHaveAttribute("href", "/admin/presencas");
  } else {
    await expect(events).toHaveCount(0);
  }
  await expect(page.locator("body")).not.toContainText("Credenciais inválidas");

  const cookies = await page.context().cookies();
  expect(
    cookies.some(
      (cookie) =>
        cookie.name.includes("authjs.session-token") &&
        cookie.httpOnly &&
        cookie.sameSite === "Lax",
    ),
  ).toBe(true);

  // In the isolated dev runner this endpoint may still need its first compile.
  const accountResponse = await page.request.get("/api/account", { timeout: 30_000 });
  expect(accountResponse.status()).toBe(405);
  expect(accountResponse.headers().allow).toContain("PATCH");
});

test("external callback URL cannot become an open redirect", async ({ page }) => {
  await page.goto(
    "/login?callbackUrl=https%3A%2F%2Fattacker.example%2Fphishing",
  );
  await page.locator('input[name="email"]').fill(adminEmail!);
  await page.locator('input[name="password"]').fill(adminPassword!);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();

  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/);
  expect(new URL(page.url()).hostname).not.toBe("attacker.example");
});
