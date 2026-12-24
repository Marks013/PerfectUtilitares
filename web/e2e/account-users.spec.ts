import { randomUUID } from "node:crypto";
import { loginAsAdmin } from "./admin-session";
import { expect, type Page, test } from "./fixtures";
import { waitForHydration } from "./hydration";

const BYTES_MESSAGE = "no máximo 72 bytes em UTF-8";
// 40 characters, 80 bytes: passes the field length limit and exceeds what bcrypt reads.
const TOO_MANY_BYTES = "é".repeat(40);

test.beforeEach(() => {
  test.skip(!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD, "Admin credentials are required");
});

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\?|$)/, { timeout: 30_000 });
}

test("company, invitation, own account and user administration", async ({ page, browser }) => {
  test.setTimeout(150_000);
  const suffix = randomUUID().slice(0, 8);
  const company = `Empresa ${suffix}`;
  const email = `pessoa-${suffix}@example.test`;
  const password = `Senha-${suffix}-1`;
  const newPassword = `Senha-${suffix}-2`;

  await loginAsAdmin(page);
  await page.goto("/admin/usuarios");
  const companies = page.getByRole("button", { name: "Empresas", exact: true });
  await waitForHydration(companies);
  await companies.click();
  await page.getByLabel("Nome", { exact: true }).fill(company);
  await page.getByLabel("Nome", { exact: true }).blur();
  await expect(page.getByLabel("Apelido curto")).toHaveValue(`empresa-${suffix}`);
  await page.getByRole("button", { name: "Criar empresa" }).click();
  await expect(page.getByText(`empresa-${suffix}`, { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Convidar usuário" }).click();
  const invite = page.getByRole("dialog", { name: "Convidar usuário" });
  await invite.getByLabel("Nome", { exact: true }).fill("Pessoa Convidada");
  await invite.getByLabel("E-mail", { exact: true }).fill(email);
  await invite.getByLabel(/^Empresa/).selectOption({ label: company });
  await invite.getByRole("button", { name: "Gerar convite" }).click();
  await expect(invite.getByText(`Convite criado para ${email}.`)).toBeVisible();
  const inviteUrl = new URL(await invite.getByLabel("Link do convite").inputValue());
  await invite.getByRole("button", { name: "Fechar" }).click();

  const context = await browser.newContext();
  const person = await context.newPage();
  await person.goto(inviteUrl.pathname);
  const passwordField = person.getByLabel("Senha", { exact: true });
  await waitForHydration(passwordField);
  await passwordField.fill(TOO_MANY_BYTES);
  await person.getByLabel("Confirmar senha").fill(TOO_MANY_BYTES);
  await person.getByRole("button", { name: "Salvar senha" }).click();
  await expect(person.getByRole("alert").filter({ hasText: BYTES_MESSAGE })).toBeVisible();
  await passwordField.fill(password);
  await person.getByLabel("Confirmar senha").fill(password);
  await person.getByRole("button", { name: "Salvar senha" }).click();
  await expect(person).toHaveURL(/\/login(?:\?|$)/, { timeout: 30_000 });

  await signIn(person, email, password);
  await person.goto("/conta");
  const profile = person.getByRole("form", { name: "Perfil" });
  const name = profile.getByLabel("Nome do usuário");
  await waitForHydration(name);
  await name.fill("Pessoa Renomeada");
  await profile.getByRole("button", { name: "Salvar nome" }).click();
  await expect(profile.getByRole("status")).toHaveText("Nome atualizado.");

  const passwords = person.getByRole("form", { name: "Senha" });
  const change = passwords.getByRole("button", { name: "Trocar senha" });
  await passwords.getByLabel("Senha atual").fill(password);
  await passwords.getByLabel("Nova senha", { exact: true }).fill(TOO_MANY_BYTES);
  await passwords.getByLabel("Confirmar nova senha").fill(TOO_MANY_BYTES);
  await change.click();
  await expect(passwords.getByText(BYTES_MESSAGE)).toBeVisible();
  await passwords.getByLabel("Senha atual").fill("senha-errada");
  await passwords.getByLabel("Nova senha", { exact: true }).fill(newPassword);
  await passwords.getByLabel("Confirmar nova senha").fill(newPassword);
  await change.click();
  await expect(passwords.getByRole("alert")).toContainText("A senha atual não confere.");
  await passwords.getByLabel("Senha atual").fill(password);
  await change.click();
  await expect(person).toHaveURL(/\/login(?:\?|$)/, { timeout: 30_000 });
  await signIn(person, email, newPassword);
  await context.close();

  await page.goto(`/admin/usuarios?q=${encodeURIComponent(email)}`);
  const row = page.getByRole("row").filter({ hasText: email });
  await expect(row).toContainText("Pessoa Renomeada");
  const edit = row.getByRole("button", { name: "Editar" });
  await waitForHydration(edit);
  await edit.click();
  const panel = page.getByRole("dialog", { name: "Editar usuário" });
  await panel.getByLabel(/^Status/).selectOption("BLOCKED");
  await panel.getByRole("button", { name: "Salvar alterações" }).click();
  await expect(panel.getByRole("status")).toHaveText("Usuário atualizado.");
  await panel.getByRole("button", { name: "Fechar" }).click();
  await expect(row).toContainText("Bloqueado");

  await page.getByRole("button", { name: "Uso", exact: true }).click();
  await page.getByLabel("Buscar no uso por nome ou e-mail").fill(email);
  await page.getByRole("button", { name: "Buscar uso" }).click();
  await expect(page.getByRole("row").filter({ hasText: email })).toContainText("Bloqueado");

  await page.getByRole("button", { name: "Contas", exact: true }).click();
  await row.getByRole("button", { name: "Excluir" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Excluir" }).click();
  await expect(row).toHaveCount(0);
});
