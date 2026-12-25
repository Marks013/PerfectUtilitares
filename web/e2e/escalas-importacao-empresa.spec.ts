import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { ensureSyntheticFpre136Clock } from "./escalas-access-fixtures";

const workforce = "/api/escalas/workforce";

function report(company: string, branch: string, registrations: string[]) {
  return {
    name: "colaboradores-sinteticos.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      [
        `"${company}","-","Empresa sintética","Pág.:","1"`,
        '"Quadro de Horários"',
        '"","Nome","Cargo","Horário"',
        `"${branch}.01 , FILIAL, Loja"`,
        '"Horário:","101","-","Curto"',
        ...registrations.flatMap(registration => [
          `"${registration}","-","Pessoa base ${registration}","Atendente","07:10","-","11:10","12:10","-","15:30"`,
          '"Sábado:","07:10","-","11:10","12:10","-","15:30"',
        ]),
      ].join("\r\n"),
      "utf8",
    ),
  };
}

const sent = (page: Page) => page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === workforce);
// The browser does not expose a multipart body with a file, so the command is read where it is sent.
async function recordCommands(page: Page) {
  await page.addInitScript(() => {
    const send = window.fetch;
    window.fetch = (input, init) => {
      const command = init?.body instanceof FormData ? init.body.get("command") : null;
      if (typeof command === "string")
        (window as unknown as { commands: string[] }).commands = [...((window as unknown as { commands?: string[] }).commands ?? []), command];
      return send(input, init);
    };
  });
}
const command = async (page: Page) =>
  JSON.parse(await page.evaluate(() => (window as unknown as { commands?: string[] }).commands?.at(-1) ?? "null")) as Record<string, unknown>;

test("company base import asks for missing data, confirms the change and the departures", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(150_000);
  await recordCommands(page);
  await loginAsAdmin(page);
  await page.goto("/escala");
  await ensureSyntheticFpre136Clock(page, ["07:10", "11:10", "12:10", "15:30"]);
  const branch = "76",
    stamp = String(Date.now()).slice(-6),
    first = `761${stamp}`,
    second = `762${stamp}`;
  const base = await page.request.get(`${workforce}?branchCode=${branch}`);
  expect(base.status()).toBe(200);
  const { sourceCompanyCode = "1" } = (await base.json()) as { sourceCompanyCode?: string };

  await page.goto("/admin/escalas");
  await page.getByRole("button", { name: "Importar arquivos", exact: true }).click();
  await page.getByRole("button", { name: "Importar Colaboradores (FPRE136)", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Importar colaboradores" });
  const file = panel.getByLabel("Arquivo da base de pessoal", { exact: true });
  const check = panel.getByRole("button", { name: "Conferir todas as filiais do arquivo", exact: true });
  await expect(check).toBeDisabled();

  await file.setInputFiles(report(sourceCompanyCode, branch, [first, second]));
  await expect(panel.getByText("Selecionado: colaboradores-sinteticos.csv")).toBeVisible();
  await panel.getByLabel("Código da empresa na origem", { exact: true }).fill(sourceCompanyCode);
  let response = sent(page);
  await check.click();
  await response;
  let body = await command(page);
  expect(body).toMatchObject({ action: "IMPORT_PREVIEW", purpose: "EMPLOYEES", sourceCompanyCode });

  // The branch may already hold people from an earlier run; only the two new ones ask for data.
  await expect(panel.getByRole("heading", { name: "Dados cadastrais pendentes", exact: true })).toBeVisible();
  for (const registration of [first, second]) {
    const person = panel.getByRole("group", { name: `Pessoa base ${registration} · Filial ${branch} · Matrícula ${registration}` });
    await person.getByLabel("Sexo cadastral", { exact: true }).selectOption("F");
    await person.getByLabel("Data de admissão", { exact: true }).fill("2020-02-03");
  }
  await expect(panel.getByText("Os dados mudaram. Clique em Conferir arquivo para atualizar a prévia.")).toBeVisible();
  response = sent(page);
  await panel.getByRole("button", { name: "Conferir dados preenchidos", exact: true }).click();
  await response;
  body = await command(page);
  expect(body.employeeDetails).toEqual(
    expect.arrayContaining([
      { branchCode: branch, registration: first, sex: "F", activeFrom: "2020-02-03" },
      { branchCode: branch, registration: second, sex: "F", activeFrom: "2020-02-03" },
    ]),
  );
  const apply = panel.getByRole("button", { name: "Importar todas as filiais do arquivo", exact: true });
  await expect(apply).toBeDisabled();
  await panel.getByRole("checkbox", { name: "Conferi a prévia e confirmo as mudanças na base de pessoal.", exact: true }).check();
  const departures = panel.getByRole("checkbox", { name: "Confirmo também as saídas da equipe indicadas por filial.", exact: true });
  if (await departures.count()) await departures.check();
  response = sent(page);
  await apply.click();
  const applied = await response;
  expect(applied.status()).toBe(200);
  expect(await command(page)).toMatchObject({ action: "IMPORT_APPLY" });
  await expect(panel.getByRole("status").filter({ hasText: "Base de pessoal atualizada." })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Prévia da importação", exact: true })).toHaveCount(0);

  // A second file without one person asks for the departure to be confirmed, with its last day.
  await file.setInputFiles(report(sourceCompanyCode, branch, [first]));
  await expect(panel.getByRole("status").filter({ hasText: "Base de pessoal atualizada." })).toHaveCount(0);
  response = sent(page);
  await check.click();
  await response;
  const lastDay = panel
    .getByRole("listitem")
    .filter({ hasText: `${second} - ` })
    .locator('input[type="date"]');
  await lastDay.fill("2026-12-18");
  const confirm = panel.getByRole("checkbox", { name: "Conferi a prévia e confirmo as mudanças na base de pessoal.", exact: true });
  await confirm.check();
  await expect(apply).toBeDisabled();
  await departures.check();
  response = sent(page);
  await apply.click();
  const removed = await response;
  expect(removed.status()).toBe(200);
  expect(await command(page)).toMatchObject({
    action: "IMPORT_APPLY",
    confirmRemovals: true,
    dismissals: expect.arrayContaining([{ registration: second, lastDay: "2026-12-18" }]),
  });
});

test("choosing another report discards the preview of the previous one", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(120_000);
  await loginAsAdmin(page);
  await page.goto("/admin/escalas");
  await page.getByRole("button", { name: "Importar arquivos", exact: true }).click();
  await page.getByRole("button", { name: "Importar Sexo cadastral (FPRE129)", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Importar sexo cadastral" });
  const file = panel.getByLabel("Arquivo da base de pessoal", { exact: true });
  await file.setInputFiles({ name: "invalido.csv", mimeType: "text/csv", buffer: Buffer.from("sem relatório") });
  const response = sent(page);
  await panel.getByRole("button", { name: "Conferir arquivo", exact: true }).click();
  expect((await response).status()).toBeGreaterThanOrEqual(400);
  await expect(panel.getByRole("alert").first()).toBeVisible();
  await file.setInputFiles({ name: "outro.csv", mimeType: "text/csv", buffer: Buffer.from("outro") });
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel.getByText("Selecionado: outro.csv")).toBeVisible();
});

test("a report with an unknown clock blocks the import and cancelling clears the file", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(120_000);
  await loginAsAdmin(page);
  const base = await page.request.get(`${workforce}?branchCode=76`);
  const { sourceCompanyCode = "1" } = (await base.json()) as { sourceCompanyCode?: string };
  await page.goto("/admin/escalas");
  await page.getByRole("button", { name: "Importar arquivos", exact: true }).click();
  await page.getByRole("button", { name: "Importar Colaboradores (FPRE136)", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Importar colaboradores" });
  const file = panel.getByLabel("Arquivo da base de pessoal", { exact: true });
  const unknown = report(sourceCompanyCode, "76", [`763${String(Date.now()).slice(-6)}`]);
  unknown.buffer = Buffer.from(unknown.buffer.toString("utf8").replaceAll('"07:10"', '"05:53"').replaceAll('"15:30"', '"14:13"'), "utf8");
  await file.setInputFiles(unknown);
  await panel.getByLabel("Código da empresa na origem", { exact: true }).fill(sourceCompanyCode);
  await panel.getByRole("button", { name: "Conferir todas as filiais do arquivo", exact: true }).click();
  await expect(panel.getByRole("button", { name: "Conferir arquivo novamente", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Importar todas as filiais do arquivo", exact: true })).toHaveCount(0);
  await panel
    .getByRole("button", { name: /^Cancelar/ })
    .first()
    .click();
  await expect(panel.getByRole("heading", { name: "Prévia da importação", exact: true })).toHaveCount(0);
  await expect(panel.getByText("Selecionado: colaboradores-sinteticos.csv")).toHaveCount(0);
  await expect(file).toHaveValue("");
  await expect(file).toBeFocused();
});
