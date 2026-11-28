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
  await page.locator('input[name="email"]').fill(adminEmail!);
  await page.locator('input[name="password"]').fill(adminPassword!);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();

  await expect(page).toHaveURL(/\/conta(?:\?|$)/, { timeout: 30_000 });
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const events = page.getByRole("link", { name: "Eventos", exact: true });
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

test("login focuses the error summary after an invalid submission", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/login");
  await page.locator('input[name="email"]').fill("invalid-login@example.test");
  await page.locator('input[name="password"]').fill("invalid-password");
  await page.getByRole("button", { name: "Entrar", exact: true }).click();

  const summary = page.locator("form").getByRole("alert");
  await expect(summary).toContainText("E-mail ou senha não conferem.");
  await expect(summary).toBeFocused();
  await expect(summary).toBeInViewport();
  await expect(page.locator("form")).toHaveAttribute("aria-describedby", "login-error");
  await page.keyboard.press("Tab");
  await expect(page.locator('input[name="email"]')).toBeFocused();
});
