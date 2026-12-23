import { expect, type Page, test } from "./fixtures";
import { waitForHydration } from "./hydration";

const password = process.env.E2E_UNIMED_ADMIN_PASSWORD;

test.beforeEach(() => {
  test.skip(!password, "Isolated Unimed password is required");
});

async function unlock(page: Page) {
  await page.goto("/unimed/acesso");
  const response = await page.request.post("/api/unimed/access/session", {
    headers: { origin: new URL(page.url()).origin },
    data: { password },
  });
  expect(response.status()).toBe(200);
}

function body(page: Page, method: string, path: string) {
  return page.waitForRequest((request) => request.method() === method && new URL(request.url()).pathname === path)
    .then((request) => (request.postData() ? (request.postDataJSON() as unknown) : null));
}

test("module access unlocks with the password and locks again", async ({ page }) => {
  await page.goto("/unimed/acesso");
  const field = page.getByLabel("Senha");
  await waitForHydration(field);
  await field.fill("senha-errada");
  const rejected = body(page, "POST", "/api/unimed/access/session");
  await page.getByRole("button", { name: "Desbloquear módulo" }).click();
  expect(await rejected).toEqual({ password: "senha-errada" });
  await expect(page.getByRole("alert").filter({ hasText: /\S/ })).toBeVisible();

  await page.route("**/api/unimed/access/session", (route) => route.abort("connectionrefused"), { times: 1 });
  await page.getByRole("button", { name: "Desbloquear módulo" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Falha de conexão. Tente novamente." })).toBeVisible();

  await field.fill(password ?? "");
  await page.getByRole("button", { name: "Desbloquear módulo" }).click();
  await expect(page.getByRole("heading", { name: "Cálculo de exclusão" })).toBeVisible();

  const lock = page.getByRole("button", { name: "Bloquear módulo Unimed" });
  await waitForHydration(lock);
  await page.route("**/api/unimed/access/session", (route) => route.abort("connectionrefused"), { times: 1 });
  await lock.click();
  await expect(page.getByRole("alert").filter({ hasText: "Não foi possível bloquear o módulo Unimed." })).toBeVisible();
  await lock.click();
  await expect(page).toHaveURL(/\/unimed\/acesso/);
});

test("beneficiary search waits for typing, explains failures and empty answers", async ({ page }) => {
  await unlock(page);
  const asked: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/unimed/beneficiaries") asked.push(url.search);
  });
  await page.goto("/unimed");
  const search = page.getByLabel("Pesquisar beneficiário");
  await waitForHydration(search);
  await search.pressSequentially("Zzz inexistente", { delay: 20 });
  await expect(page.getByText("Nenhum beneficiário encontrado.")).toBeVisible();
  await expect(page.getByText("Pesquisa identificada: nome.")).toBeVisible();
  expect(asked).toEqual(["?q=Zzz%20inexistente"]);

  await page.route("**/api/unimed/beneficiaries?**", (route) => route.abort("connectionrefused"), { times: 1 });
  await search.fill("987654");
  await expect(page.getByRole("alert").filter({ hasText: "Não foi possível pesquisar beneficiários. Tente novamente." })).toBeVisible();
  await expect(page.getByText("Pesquisa identificada: matrícula exata.")).toBeVisible();
  await search.press("Enter");
  await expect(page.getByText("Nenhum beneficiário encontrado.")).toBeVisible();

  await search.fill("");
  await expect(page.getByText("Nenhum beneficiário encontrado.")).toHaveCount(0);
});

test("spreadsheet authorizations are created, listed and revoked", async ({ page }) => {
  await unlock(page);
  await page.goto("/unimed/configuracoes");
  const section = page.locator("#config-excel-section");
  const name = section.getByLabel("Nome desta planilha");
  await waitForHydration(name);
  await expect(section.getByText("Carregando autorizações…")).toHaveCount(0);
  const label = `Planilha ${Date.now()}`;
  await name.fill(label);
  await section.getByLabel("Validade em dias").fill("90");
  await section.getByLabel(/Autorizar dados completos/).check();

  await page.route("**/api/unimed/excel/devices", (route) => route.request().method() === "POST"
    ? route.abort("connectionrefused")
    : route.fallback(), { times: 1 });
  await section.getByRole("button", { name: "Autorizar planilha" }).click();
  await expect(section.getByRole("alert")).toHaveText("A conexão com o servidor falhou. Confira a internet e tente novamente.");

  const created = body(page, "POST", "/api/unimed/excel/devices");
  await section.getByRole("button", { name: "Autorizar planilha" }).click();
  expect(await created).toEqual({ label, expiresInDays: 90, snapshotScope: "FULL" });
  await expect(section.getByRole("status")).toHaveText("Autorização criada. Use o código abaixo na planilha.");
  await expect(section.getByText("Código exibido somente agora")).toBeVisible();

  const row = section.locator("div.grid").filter({ hasText: label }).last();
  await expect(row.getByText("Ativa", { exact: true })).toBeVisible();
  await expect(row).toContainText("Dados completos");
  await row.getByRole("button", { name: "Revogar autorização" }).click();
  await expect(section.getByRole("status")).toHaveText("Autorização revogada.");
  await expect(row.getByText("Revogada", { exact: true })).toBeVisible();
});

test("uncertain e-mail deliveries are checked and recorded", async ({ page }) => {
  await unlock(page);
  const endpoint = "**/api/unimed/email/reconciliacao";
  await page.route(endpoint, (route) => route.fulfill(route.request().method() === "GET"
    ? { json: { attempts: [{ id: "envio-teste-1", updatedAt: "2026-12-01T12:00:00.000Z", subjectSequence: 2 }] } }
    : { json: { reconciled: true } }));
  await page.goto("/unimed/configuracoes");
  const section = page.getByRole("region", { name: "Envios de e-mail a conferir" });
  const load = section.getByRole("button", { name: "Consultar envios" });
  await waitForHydration(load);
  await load.click();
  await section.getByLabel("Envio a conferir").selectOption("envio-teste-1");
  const confirmation = section.getByLabel("Conferi o resultado para todos os destinatários.");
  await confirmation.check();
  await section.getByRole("button", { name: "Registrar resultado" }).click();
  await expect(section.getByRole("alert")).toHaveText("Informe de 1 a 10 destinatários conferidos no total.");
  await section.getByLabel("Destinatários que receberam").fill("2");
  await section.getByLabel("Destinatários que não receberam").fill("1");
  const recorded = body(page, "POST", "/api/unimed/email/reconciliacao");
  await section.getByRole("button", { name: "Registrar resultado" }).click();
  expect(await recorded).toEqual({ eventId: "envio-teste-1", deliveredRecipients: 2, rejectedRecipients: 1, confirmed: true });
  await expect(section.getByRole("status")).toHaveText("Resultado registrado. Nenhum e-mail foi reenviado.");
  await expect(section.getByText("Nenhum envio aguardando conferência.")).toBeVisible();
});
