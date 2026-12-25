import { randomInt, randomUUID } from "node:crypto";
import { loginAsAdmin } from "./admin-session";
import { expect, type Page, test } from "./fixtures";
import { waitForHydration } from "./hydration";

const OFFLINE_MESSAGE = "A conexão com o servidor falhou.";

test.beforeEach(() => {
  test.skip(!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD, "Admin credentials are required");
});

/** Body of the next request of this method to this path, as the page sent it. */
async function sentBody(page: Page, method: string, path: string, action: () => Promise<unknown>) {
  const [request] = await Promise.all([
    page.waitForRequest(candidate => candidate.method() === method && new URL(candidate.url()).pathname.startsWith(path)),
    action(),
  ]);
  return request.postData() ?? "";
}

test("validation sends the same request for each mode and manages the history", async ({ page }) => {
  test.setTimeout(150_000);
  await loginAsAdmin(page);
  await page.goto("/jornada/validar");
  const main = page.getByRole("textbox", { name: "Marcações de segunda a sexta" });
  await waitForHydration(main);
  await page.request.delete("/api/jornada/historico?scope=mine", { headers: { origin: new URL(page.url()).origin } });
  await page.reload();
  await waitForHydration(main);
  const submit = page.getByRole("button", { name: "Validar jornada", exact: true });
  const diagnostic = page.getByRole("region", { name: "Diagnóstico da validação" });

  await main.fill("0800 1200 1300 1600");
  await main.blur();
  await expect(main).toHaveValue("08:00 12:00 13:00 16:00");
  const simple = await sentBody(page, "POST", "/api/jornada/validar", () => submit.click());
  expect(JSON.parse(simple)).toEqual({ modo: "simples", horarios: "08:00 12:00 13:00 16:00" });
  await expect(diagnostic.getByRole("heading", { name: "Segunda a sexta" })).toBeVisible();

  await main.fill("0800 1200 1300 1700");
  await main.blur();
  await submit.click();
  await expect(page.getByRole("alert").filter({ hasText: "Digite a jornada de sábado com exatamente 04:00." })).toBeVisible();
  const saturday = page.getByRole("textbox", { name: "Complemento de sábado" });
  await saturday.fill("0800 1200");
  await saturday.blur();
  const combined = await sentBody(page, "POST", "/api/jornada/validar", () => submit.click());
  expect(JSON.parse(combined)).toEqual({
    modo: "sabado-combinado",
    horarios: "08:00 12:00 13:00 17:00",
    horarios2: "08:00 12:00",
    validarInterjornada: false,
    requestId: expect.any(String),
  });
  await expect(diagnostic.getByRole("heading", { name: "Sábado" })).toBeVisible();

  await page.getByRole("button", { name: "Descanso entre jornadas" }).click();
  await expect(saturday).toHaveCount(0);
  await submit.click();
  await expect(page.getByRole("alert").filter({ hasText: "Digite a segunda jornada" })).toBeVisible();
  const second = page.getByRole("textbox", { name: "Segunda jornada" });
  await second.fill("0900 1300 1400 1700");
  await second.blur();
  const rest = await sentBody(page, "POST", "/api/jornada/validar", () => submit.click());
  expect(JSON.parse(rest)).toEqual({
    modo: "interjornada",
    horarios: "08:00 12:00 13:00 17:00",
    horarios2: "09:00 13:00 14:00 17:00",
    validarInterjornada: true,
    requestId: expect.any(String),
  });
  await expect(diagnostic.getByRole("heading", { name: "Segunda jornada" })).toBeVisible();

  await page.route("**/api/jornada/validar", route => route.abort("connectionfailed"));
  await submit.click();
  await expect(diagnostic.getByRole("alert")).toContainText(OFFLINE_MESSAGE);
  await page.unroute("**/api/jornada/validar");

  // History: build the PDF for one valid schedule, then delete it.
  const history = page.locator('[data-testid="jornada-history-panel"]');
  const firstValid = history.locator('[data-testid="jornada-history-item"][data-valid="true"]').first();
  await firstValid.getByRole("checkbox").check();
  await history.getByLabel("Nome", { exact: true }).fill("  Pessoa do PDF ");
  await history.getByLabel("Matrícula (opcional)").fill("123");
  await history.getByLabel("Data de alteração").fill("2026-12-20");
  const download = page.waitForEvent("download");
  const exported = await sentBody(page, "POST", "/api/jornada/historico/exportar", () => history.getByRole("button", { name: "Gerar PDF" }).click());
  expect(JSON.parse(exported)).toEqual({
    entries: [{ ids: expect.any(Array), nome: "Pessoa do PDF", matricula: "123", dataAlteracao: "2026-12-20" }],
  });
  expect((await download).suggestedFilename()).toBe("alteracao-de-jornada.pdf");

  await history.getByRole("button", { name: "Excluir selecionados" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Excluir" }).click();
  await expect(history.getByText("Registros selecionados removidos:", { exact: false })).toBeVisible();
  await history.getByRole("button", { name: "Limpar meu histórico" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Limpar histórico" }).click();
  await expect(history.getByText("Nenhuma validação registrada ainda.")).toBeVisible();
});

test("batch spreadsheet sends the chosen options and shows the report", async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto("/jornada/validar");
  await waitForHydration(page.getByRole("textbox", { name: "Marcações de segunda a sexta" }));
  await page.locator('[data-testid="jornada-batch-summary"]').click();
  const batch = page.locator('[data-testid="jornada-batch-panel"]');
  const validate = batch.getByRole("button", { name: "Validar planilha" });
  const report = batch.getByRole("button", { name: "Gerar relatório PDF" });
  await expect(validate).toBeDisabled();
  await expect(report).toBeDisabled();

  await page.route("**/api/jornada/validar-lote", async route => {
    const body = route.request().postData() ?? "";
    if (body.includes('name="formato"')) return route.fulfill({ contentType: "application/pdf", body: "%PDF-1.4\n%%EOF\n" });
    await route.fulfill({
      json: {
        arquivoOrigem: "lote.xlsx",
        nomePlanilha: "Plan1",
        totalLinhas: 3,
        validos: 2,
        erros: 1,
        avisos: 0,
        linhas: [],
        linhasComErro: [
          {
            numeroLinha: 5,
            matricula: "77",
            nome: "",
            cargo: "",
            horariosOriginais: "",
            jornadaCompleta: "08:00 12:00",
            resultado: { valido: false, mensagem: "Jornada incompleta", horasSemanais: 0, horasMensais: 0 },
          },
        ],
        jornadasRepetidas: { "08:00 17:00": 2 },
      },
    });
  });
  const field = (body: string, name: string) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(body)?.[1];

  await batch.getByLabel("Arquivo .xlsx").setInputFiles({ name: "lote.xlsx", mimeType: "application/octet-stream", buffer: Buffer.from("x") });
  await batch.getByRole("checkbox", { name: /^Validar períodos/ }).uncheck();
  await batch.getByRole("checkbox", { name: /^Horários agrupados/ }).check();
  const validated = await sentBody(page, "POST", "/api/jornada/validar-lote", () => validate.click());
  expect({
    validarPeriodos: field(validated, "validarPeriodos"),
    validarJornada: field(validated, "validarJornada"),
    validarIntervalos: field(validated, "validarIntervalos"),
    usarHorariosAgrupados: field(validated, "usarHorariosAgrupados"),
    formato: field(validated, "formato"),
    pdfDetalhado: field(validated, "pdfDetalhado"),
  }).toEqual({
    validarPeriodos: "false",
    validarJornada: "true",
    validarIntervalos: "true",
    usarHorariosAgrupados: "true",
    formato: undefined,
    pdfDetalhado: undefined,
  });
  await expect(batch.getByRole("cell", { name: "Jornada incompleta" })).toBeVisible();
  await expect(batch.getByText("08:00 17:00 - 2")).toBeVisible();

  await batch.getByRole("checkbox", { name: /^PDF Detalhado/ }).check();
  const download = page.waitForEvent("download");
  const printed = await sentBody(page, "POST", "/api/jornada/validar-lote", () => report.click());
  expect([field(printed, "formato"), field(printed, "pdfDetalhado"), field(printed, "validarPeriodos")]).toEqual(["pdf", "true", "false"]);
  expect((await download).suggestedFilename()).toBe("relatorio-validacao-jornada.pdf");

  // Validating again while the report is still being built keeps it pending and reports its failure.
  await page.unroute("**/api/jornada/validar-lote");
  let failReport = () => {};
  const reportHeld = new Promise<void>(resolve => {
    failReport = resolve;
  });
  await page.route("**/api/jornada/validar-lote", async route => {
    if ((route.request().postData() ?? "").includes('name="formato"')) {
      await reportHeld;
      return route.abort("connectionfailed");
    }
    await route.abort("connectionfailed");
  });
  await report.click();
  await validate.click();
  await expect(batch.getByRole("alert")).toContainText(OFFLINE_MESSAGE);
  await expect(batch.getByRole("button", { name: "Gerando relatório..." })).toBeDisabled();
  failReport();
  await expect(batch.getByRole("alert")).toHaveCount(2);

  await page.unroute("**/api/jornada/validar-lote");
  await page.route("**/api/jornada/validar-lote", route => route.abort("connectionfailed"));
  await validate.click();
  // The two earlier messages stay on screen for an instant after the click.
  await expect(batch.getByRole("alert")).toHaveCount(1);
  await expect(batch.getByRole("alert")).toContainText(OFFLINE_MESSAGE);
  await report.click();
  await expect(batch.getByRole("alert")).toHaveCount(2);
  await expect(batch.getByRole("alert").nth(1)).toContainText(OFFLINE_MESSAGE);
});

test("payroll codes, rules and authorized exceptions", async ({ page }) => {
  test.setTimeout(150_000);
  await loginAsAdmin(page);
  await page.goto("/jornada/codigos");
  const code = String(randomInt(2000, 9000));
  const codeField = page.getByLabel("Código", { exact: true });
  await waitForHydration(codeField);
  const hours = page.getByLabel("Horários", { exact: true });
  const save = page.getByRole("button", { name: "Salvar", exact: true });

  await codeField.fill(code);
  await hours.fill("07:10 11:10 12:10 16:10");
  await page.route("**/api/jornada/codigos", route => (route.request().method() === "POST" ? route.abort("connectionfailed") : route.continue()));
  await save.click();
  await expect(page.getByText(OFFLINE_MESSAGE, { exact: false })).toBeVisible();
  await page.unroute("**/api/jornada/codigos");
  const created = await sentBody(page, "POST", "/api/jornada/codigos", () => save.click());
  expect(JSON.parse(created)).toEqual({ codigo: code, horariosOriginal: "07:10 11:10 12:10 16:10", horariosNormalizado: "07:10 11:10 12:10 16:10" });
  await expect(codeField).toHaveValue("");

  await page.getByLabel("Buscar por código ou horário").fill(code);
  await page.getByRole("button", { name: "Buscar", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: code });
  await row.getByRole("button", { name: "Editar" }).click();
  await expect(codeField).toHaveValue(code);
  await hours.fill("07:20 11:20 12:20 16:20");
  const changed = await sentBody(page, "PATCH", "/api/jornada/codigos/", () => save.click());
  expect(JSON.parse(changed)).toEqual({ codigo: code, horariosOriginal: "07:20 11:20 12:20 16:20", horariosNormalizado: "07:20 11:20 12:20 16:20" });
  await expect(row).toContainText("07:20 11:20 12:20 16:20");

  // Saving one code must not wipe the editor of another one opened while it was being saved.
  let release = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route("**/api/jornada/codigos", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await held;
    await route.continue();
  });
  await codeField.fill(String(randomInt(9000, 9999)));
  await hours.fill("06:00 10:00 11:00 15:00");
  await save.click();
  await row.getByRole("button", { name: "Editar" }).click();
  const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/jornada/codigos"));
  release();
  await saved;
  await expect(page.getByRole("button", { name: "Salvar", exact: true })).toBeEnabled();
  await expect(codeField).toHaveValue(code);
  await page.unroute("**/api/jornada/codigos");

  await row.getByRole("button", { name: "Excluir" }).click();
  await expect(row).toHaveCount(0);

  const importButton = page.getByRole("button", { name: "Importar" });
  await page.getByLabel("Arquivo de códigos").setInputFiles({
    name: "codigos.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify([{ codigo: code, horarios: "07:30 11:30 12:30 16:30" }])),
  });
  await importButton.click();
  await expect(page.getByRole("status").filter({ hasText: "1 lidas" })).toBeVisible();
  await page.route("**/api/jornada/codigos/import", route => route.abort("connectionfailed"));
  await importButton.click();
  await expect(page.getByText(OFFLINE_MESSAGE, { exact: false })).toBeVisible();
  // The previous file's summary must not look like the result of the failed one.
  await expect(page.getByRole("status").filter({ hasText: "1 lidas" })).toHaveCount(0);

  await page.goto("/jornada/regras");
  const ruleName = `Regra ${randomUUID().slice(0, 8)}`;
  const name = page.getByLabel("Nome", { exact: true });
  await waitForHydration(name);
  await name.fill(ruleName);
  await page.getByLabel("Duração", { exact: true }).fill("361");
  await page.getByLabel("Horas semanais").fill("36");
  await expect(page.getByLabel("Horas mensais")).toHaveValue("180");
  await page.getByLabel("Intervalo mínimo").fill("15");
  await page.getByLabel("Intervalo máximo").fill("60");
  const ruleSave = page.getByRole("button", { name: "Salvar", exact: true });
  const rule = JSON.parse(await sentBody(page, "POST", "/api/jornada/regras", () => ruleSave.click()));
  expect(rule).toEqual({
    nome: ruleName,
    duracaoMinutos: 361,
    horasSemanais: 36,
    horasMensais: 180,
    intervaloMin: 15,
    intervaloMax: 60,
    limitePeriodoMinutos: 240,
    diasValidos: ["util"],
    active: true,
  });
  const ruleRow = page.getByRole("row").filter({ hasText: ruleName });
  await ruleRow.getByRole("button", { name: "Editar" }).click();
  await expect(page.getByLabel("Horas semanais")).toHaveValue("36");
  await name.fill(`${ruleName} B`);
  const edited = JSON.parse(await sentBody(page, "PATCH", "/api/jornada/regras/", () => ruleSave.click()));
  expect(edited).toEqual({ ...rule, nome: `${ruleName} B` });
  await expect(ruleRow).toContainText(`${ruleName} B`);
  await sentBody(page, "DELETE", "/api/jornada/regras/", () => ruleRow.getByRole("button", { name: "Inativar" }).click());
  await expect(ruleRow).toContainText("Inativa");

  const exceptionName = `Exceção ${randomUUID().slice(0, 8)}`;
  await page.getByLabel("Nome da exceção").fill(exceptionName);
  await page.getByLabel("Segunda a sexta").fill("0910 1200 1300 1810");
  const exception = JSON.parse(await sentBody(page, "POST", "/api/jornada/excecoes", () => page.getByRole("button", { name: "Autorizar" }).click()));
  expect(exception).toEqual({ userId: expect.any(String), nome: exceptionName, horarios: "0910 1200 1300 1810", sabadoHorarios: "", active: true });
  const exceptionRow = page.getByRole("row").filter({ hasText: exceptionName });
  await expect(exceptionRow).toContainText("Ativa");
  await exceptionRow.getByRole("button", { name: "Desativar" }).click();
  await expect(exceptionRow).toContainText("Inativa");
});

test("the history loads when the connection returns", async ({ page }) => {
  await loginAsAdmin(page);
  let down = true;
  let reads = 0;
  await page.route("**/api/jornada/historico**", route => {
    reads += 1;
    return down ? route.abort("connectionfailed") : route.fallback();
  });
  await page.goto("/jornada/validar");
  await waitForHydration(page.getByRole("textbox", { name: "Marcações de segunda a sexta" }));
  // The first read and its three retries.
  await expect.poll(() => reads, { timeout: 20_000 }).toBe(4);
  await page.waitForTimeout(500);
  down = false;
  await page.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
  });
  await expect.poll(() => reads, { timeout: 10_000 }).toBe(5);
});
