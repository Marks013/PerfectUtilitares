import { strToU8, zipSync } from "fflate";
import { expect, type Page, type Route, test } from "./fixtures";
import { waitForHydration } from "./hydration";

// State of the salary screens: what is sent, what is discarded and what stays after a failure.
test.use({ screenshot: "off", trace: "off", video: "off" });

const mimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
type Rows = Array<Array<string | null>>;

function workbook(rows: Rows) {
  const xml = rows
    .map(
      (row, index) =>
        `<row r="${index + 1}">${row.map((value, column) => (value === null ? "" : `<c r="${String.fromCharCode(65 + column)}${index + 1}" t="inlineStr"><is><t>${value}</t></is></c>`)).join("")}</row>`,
    )
    .join("");
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
      "_rels/.rels": strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>'),
      "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Plan1" r:id="rId1"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
      "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${xml}</sheetData></worksheet>`),
    }),
  );
}

const month = (value: number) => ({
  name: `0${value}-2026.xlsx`,
  mimeType,
  buffer: workbook([
    ["0001", "EMPRESA FICTICIA", "Pág.:", "1"],
    ["FOLHA DE PAGAMENTO"],
    ["Local:", "01 MATRIZ"],
    ["Tipo:", "1", "Colaborador:", "1 - ANA FICTICIA"],
    ["565", "01", "Bonus Convenc. SINDECOMU", null, "1,00", "80,00"],
    [null, null, null, null, null, null, null, null, "901", "01", "Indenização Compensatória", null, "", null, "170,00"],
    ["INSS Proc:", "1.000,00"],
  ]),
});

const password = process.env.E2E_UNIMED_STANDARD_PASSWORD;

test.beforeEach(() => {
  test.skip(process.env.E2E_MUTATION !== "1" || !password, "Run with the isolated database runner");
  test.setTimeout(150_000);
});

async function unlock(page: Page) {
  await page.goto("/reajuste-salarial/acesso");
  const response = await page.request.post("/api/reajuste-salarial/access/session", {
    headers: { origin: new URL(page.url()).origin },
    data: { password },
  });
  expect(response.status()).toBe(200);
  await page.goto("/reajuste-salarial");
  await waitForHydration(page.locator("#salary-adjustment-percentage"));
}

/** Holds the first requests to a route until each one is released. */
async function hold(page: Page, url: string, answer: (route: Route) => Promise<void>) {
  const releases: Array<() => void> = [];
  await page.route(url, async route => {
    await new Promise<void>(resolve => releases.push(resolve));
    await answer(route).catch(() => undefined);
  });
  return releases;
}

const pdf = (route: Route) => route.fulfill({ contentType: "application/pdf", body: "%PDF-1.4\n%%EOF\n" });
const names = (body: string) => [...body.matchAll(/; name="([^"]+)"/g)].map(match => match[1]);
const field = (body: string, name: string) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(body)?.[1];

const detailed = (page: Page) => page.getByRole("button", { name: "Detalhado", exact: true });
const clear = (page: Page) => page.getByRole("button", { name: "Limpar", exact: true });
const percentage = (page: Page) => page.locator("#salary-adjustment-percentage");
const packer = (page: Page) => page.locator("#salary-adjustment-packer-percentage");
const absent = (page: Page) => page.getByRole("checkbox", { name: "Excluir colaboradores sem base na última competência" });
const union = (page: Page) => page.getByRole("checkbox", { name: "Apurar somente Motoristas e Operador de Empilhadeira" });
const events = (page: Page) => page.getByRole("checkbox", { name: "Incluir diferenças de bônus e domingos" });
const analyzeEvents = (page: Page) => page.getByRole("button", { name: /^Apur(ar|ando) eventos/ });
const totals = (page: Page) => page.getByRole("heading", { name: "Totais de todas as bases", exact: true });
const removeFile = (page: Page, value: number) => page.getByRole("button", { name: `Remover 0${value}-2026.xlsx`, exact: true });

async function prepare(page: Page, months = [6]) {
  await page.locator("#salary-adjustment-files").setInputFiles(months.map(month));
  await percentage(page).fill("1,08");
  await packer(page).fill("2,26550");
}

test("the report request carries exactly the current choices and survives failures", async ({ page }) => {
  await unlock(page);
  const bodies: string[] = [];
  let failure: "none" | "offline" | "refused" = "none";
  await page.route("**/api/reajuste-salarial/gerar", route => {
    bodies.push(route.request().postDataBuffer()?.toString() ?? "");
    if (failure === "offline") return route.abort("connectionrefused");
    if (failure === "refused")
      return route.fulfill({ status: 422, json: { error: { message: "Base inválida", details: [{ message: "Competência duplicada" }] } } });
    return pdf(route);
  });
  await expect(detailed(page)).toBeDisabled();
  await prepare(page);
  await packer(page).fill("2,265555");
  await expect(detailed(page)).toBeDisabled();
  await packer(page).fill("2.26550");
  await expect(packer(page)).toHaveValue("2,26550");

  const download = page.waitForEvent("download");
  await detailed(page).click();
  expect((await download).suggestedFilename()).toBe("antecipacao-salarial-detalhado.pdf");
  expect(names(bodies[0])).toEqual(["files", "percentage", "packerPercentage", "reportType", "salaryScope", "excludeAbsentLatest"]);
  expect([
    field(bodies[0], "percentage"),
    field(bodies[0], "packerPercentage"),
    field(bodies[0], "reportType"),
    field(bodies[0], "salaryScope"),
    field(bodies[0], "excludeAbsentLatest"),
  ]).toEqual(["1,08000", "2,26550", "detailed", "standard", "false"]);

  await union(page).check();
  await expect(detailed(page)).toBeDisabled();
  await page.getByLabel("Percentual para Motoristas e Operador de Empilhadeira (%)").fill("1,2345");
  await absent(page).check();
  const second = page.waitForEvent("download");
  await page.getByRole("button", { name: "Resumo Consolidado", exact: true }).click();
  expect((await second).suggestedFilename()).toBe("antecipacao-salarial-resumo-consolidado.pdf");
  expect([
    field(bodies[1], "reportType"),
    field(bodies[1], "salaryScope"),
    field(bodies[1], "driverPercentage"),
    field(bodies[1], "excludeAbsentLatest"),
  ]).toEqual(["summary", "drivers-forklift", "1,23450", "true"]);

  const alert = page.getByRole("alert").filter({ hasText: "Confira os dados antes de gerar o PDF" });
  failure = "offline";
  await detailed(page).click();
  await expect(alert).toContainText("Falha de conexão. Tente novamente.");
  await expect(removeFile(page, 6)).toBeVisible();
  failure = "refused";
  await detailed(page).click();
  await expect(alert.getByRole("listitem")).toHaveText(["Base inválida", "Competência duplicada"]);
  await expect(detailed(page)).toBeEnabled();

  await clear(page).click();
  await expect(alert).toHaveCount(0);
  await expect(union(page)).not.toBeChecked();
  await expect(absent(page)).not.toBeChecked();
  await expect(percentage(page)).toHaveValue("");
  await expect(packer(page)).toHaveValue("");
  await expect(removeFile(page, 6)).toHaveCount(0);
});

test("any change of choice discards the report still being built", async ({ page }) => {
  await unlock(page);
  const releases = await hold(page, "**/api/reajuste-salarial/gerar", pdf);
  let downloads = 0;
  page.on("download", () => {
    downloads += 1;
  });
  const changes: Array<[string, () => Promise<void>, () => Promise<void>]> = [
    ["last competency filter", () => absent(page).check(), () => absent(page).uncheck()],
    ["union scope", () => union(page).check(), () => union(page).uncheck()],
    ["optional events", () => events(page).check(), () => events(page).uncheck()],
    [
      "tab",
      () => page.getByRole("tab", { name: "Reajuste Salarial", exact: true }).click(),
      () => page.getByRole("tab", { name: "Antecipação Salarial", exact: true }).click(),
    ],
    ["clear", () => clear(page).click(), () => prepare(page)],
  ];
  await prepare(page);
  for (const [name, change, restore] of changes) {
    const held = releases.length;
    await detailed(page).click();
    await expect.poll(() => releases.length, name).toBe(held + 1);
    await change();
    releases[held]();
    await restore();
    await expect(detailed(page), name).toBeEnabled();
    await page.waitForTimeout(300);
    await expect(page.getByRole("status").filter({ hasText: "PDF gerado." }), name).toHaveCount(0);
    expect(downloads, name).toBe(0);
  }
});

test("event amounts require a current preview and drop answers that no longer apply", async ({ page }) => {
  await unlock(page);
  const asked: string[] = [];
  let holding = false;
  let failure: "none" | "offline" | "refused" = "none";
  const releases: Array<() => void> = [];
  await page.route("**/api/reajuste-salarial/eventos/analisar", async route => {
    asked.push(route.request().postDataBuffer()?.toString("latin1") ?? "");
    if (failure === "offline") return route.abort("connectionrefused");
    if (failure === "refused")
      return route.fulfill({ status: 422, json: { error: { message: "Base inválida", details: [{ message: "Competência duplicada" }] } } });
    if (holding) await new Promise<void>(resolve => releases.push(resolve));
    await route.fallback().catch(() => undefined);
  });
  let report = "";
  await page.route("**/api/reajuste-salarial/gerar", route => {
    report = route.request().postDataBuffer()?.toString("latin1") ?? "";
    return pdf(route);
  });
  await prepare(page, [6, 7]);
  await events(page).check();
  await page.getByLabel("Novo valor do bônus (R$)", { exact: true }).fill("90,00");
  await expect(detailed(page)).toBeDisabled();
  await page.getByText("Valores antigos por competência", { exact: true }).click();
  await page.getByLabel("Domingo antigo de 06-2026", { exact: true }).fill("85,00");
  await page.getByLabel("Domingo antigo de 07-2026", { exact: true }).fill("170,00");
  await analyzeEvents(page).click();
  await expect(totals(page)).toBeVisible();
  await expect(detailed(page)).toBeEnabled();
  const download = page.waitForEvent("download");
  await detailed(page).click();
  await download;
  expect(field(report, "includeEvents")).toBe("true");
  expect(field(report, "bonusNewValue")).toBe("90,00");
  expect(JSON.parse(field(report, "historicOverrides") ?? "[]")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ competencyKey: "06-2026", sundayOldValue: "85,00" }),
      expect.objectContaining({ competencyKey: "07-2026", sundayOldValue: "170,00" }),
    ]),
  );

  // A changed value or a removed base invalidates the preview, and the removed base takes its exception with it.
  await page.getByLabel("Novo valor do bônus (R$)", { exact: true }).fill("91,00");
  await expect(totals(page)).toHaveCount(0);
  await expect(detailed(page)).toBeDisabled();
  await removeFile(page, 7).click();
  await analyzeEvents(page).click();
  await expect(totals(page)).toBeVisible();
  expect(JSON.parse(field(asked.at(-1)!, "historicOverrides") ?? "[]").map((row: { competencyKey: string }) => row.competencyKey)).toEqual(["06-2026"]);
  await expect(page.getByLabel("Novo valor do bônus (R$)", { exact: true })).toHaveValue("91,00");

  holding = true;
  const changes: Array<[string, () => Promise<void>]> = [
    ["last competency filter", () => absent(page).check()],
    ["union scope", () => union(page).check()],
    [
      "tab",
      async () => {
        await page.getByRole("tab", { name: "Reajuste Salarial", exact: true }).click();
        await page.getByRole("tab", { name: "Antecipação Salarial", exact: true }).click();
      },
    ],
    [
      "switching events off",
      async () => {
        await events(page).uncheck();
        await events(page).check();
      },
    ],
  ];
  for (const [name, change] of changes) {
    const held = releases.length;
    await analyzeEvents(page).click();
    await expect.poll(() => releases.length, name).toBe(held + 1);
    await change();
    releases[held]();
    await expect(analyzeEvents(page), name).toBeEnabled();
    await page.waitForTimeout(500);
    await expect(totals(page), name).toHaveCount(0);
  }

  // Too many bases are refused without disturbing the analysis on its way.
  await union(page).uncheck();
  await page.locator("#salary-adjustment-files").setInputFiles([month(7), month(8), month(9)]);
  const held = releases.length;
  await analyzeEvents(page).click();
  await expect.poll(() => releases.length).toBe(held + 1);
  await expect(page.locator("#salary-adjustment-files")).toBeDisabled();
  releases[held]();
  holding = false;
  await expect(totals(page)).toBeVisible();

  const alert = page.getByRole("region", { name: "Diferenças opcionais dos eventos 565 e 901" }).getByRole("alert");
  await page.getByLabel("Valor antigo por domingo (R$)", { exact: true }).fill("0");
  const sent = asked.length;
  await analyzeEvents(page).click();
  await expect(alert).toBeVisible();
  expect(asked.length).toBe(sent);
  await page.getByLabel("Valor antigo por domingo (R$)", { exact: true }).fill("85,00");
  failure = "offline";
  await analyzeEvents(page).click();
  await expect(alert).toHaveText("Falha de conexão. Tente novamente.");
  failure = "refused";
  await analyzeEvents(page).click();
  await expect(alert.getByRole("listitem")).toHaveText(["Base inválida", "Competência duplicada"]);
  await expect(detailed(page)).toBeDisabled();
});

const roster = {
  name: "FPRE131.xlsx",
  mimeType,
  buffer: workbook([
    ["Cadastro", "Nome", null, null, null, "Admissão", "Cargo", null, null, "Salário"],
    ["08 , TIRADENTES"],
    ["1", "ANA TESTE", null, null, null, "45000", "CAIXA", null, null, "2.143,70"],
    ["Total", "08 , TIRADENTES", null, null, null, null, "00001", null, null, "2.143,70"],
    ["Total Geral", null, null, null, null, null, "00001", null, null, "2.143,70"],
  ]),
};

test("salary revision sends the reviewed file and rules and discards old answers", async ({ page }) => {
  await unlock(page);
  await page.getByRole("tab", { name: "Reajuste Salarial", exact: true }).click();
  const input = page.locator("#salary-revision-file");
  const analyze = page.getByRole("button", { name: "Analisar arquivo", exact: true });
  const generate = page.getByRole("button", { name: "Gerar PDF de reajuste", exact: true });
  const alert = page.getByRole("alert").filter({ hasText: "Revise os dados:" });
  const done = page.getByRole("status").filter({ hasText: "PDF gerado." });
  const bodies: string[] = [];
  let mode: "pass" | "offline" | "hold" = "offline";
  const releases: Array<() => void> = [];
  await page.route("**/api/reajuste-salarial/reajuste/*", async route => {
    const generating = route.request().url().endsWith("/gerar");
    if (generating) bodies.push(route.request().postDataBuffer()?.toString("latin1") ?? "");
    if (mode === "offline") return route.abort("connectionrefused");
    if (mode === "hold") await new Promise<void>(resolve => releases.push(resolve));
    await (generating ? pdf(route) : route.fallback()).catch(() => undefined);
  });

  await input.setInputFiles(roster);
  await analyze.click();
  await expect(alert).toContainText("Falha de conexão durante a análise.");
  mode = "pass";
  await analyze.click();
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(alert).toBeVisible();
  expect(bodies).toHaveLength(0);
  await page.getByLabel("Percentual geral (%)").fill("4,42");
  await expect(alert).toHaveCount(0);
  const download = page.waitForEvent("download");
  await generate.click();
  expect((await download).suggestedFilename()).toBe("reajuste-salarial.pdf");
  await expect(done).toBeVisible();
  expect(names(bodies[0])).toEqual(["file", "fileHash", "scope", "percentage", "rules"]);
  expect([field(bodies[0], "scope"), field(bodies[0], "percentage"), field(bodies[0], "rules")]).toEqual(["all", "4,42", "[]"]);

  // Only rules with a fixed salary: the general percentage is not sent.
  await page.getByRole("button", { name: "Adicionar regra", exact: true }).click();
  await expect(done).toHaveCount(0);
  await page.getByRole("combobox", { name: /Cálculo da regra/ }).selectOption("fixed");
  await page.getByLabel("Novo salário fixo (R$)", { exact: true }).fill("2300");
  await page.getByRole("button", { name: "Selecionar faixa", exact: true }).click();
  await page.getByRole("radio", { name: /Somente selecionados nas regras/ }).check();
  await expect(page.getByLabel("Percentual geral (%)")).toBeDisabled();
  const second = page.waitForEvent("download");
  await generate.click();
  await second;
  expect(names(bodies[1])).toEqual(["file", "fileHash", "scope", "rules"]);
  expect(field(bodies[1], "scope")).toBe("rules_only");
  expect(JSON.parse(field(bodies[1], "rules") ?? "[]")).toEqual([
    expect.objectContaining({ calculation: "fixed", newSalaryCents: "230000", selectedRegistrations: ["1"] }),
  ]);

  mode = "offline";
  await generate.click();
  await expect(alert).toContainText("Falha de conexão durante a geração.");

  let downloads = 0;
  page.on("download", () => {
    downloads += 1;
  });
  mode = "hold";
  await generate.click();
  await expect.poll(() => releases.length).toBe(1);
  await clear(page).click();
  releases[0]();
  await page.waitForTimeout(500);
  await expect(done).toHaveCount(0);
  await expect(generate).toBeDisabled();
  expect(downloads).toBe(0);

  await input.setInputFiles(roster);
  await analyze.click();
  await expect.poll(() => releases.length).toBe(2);
  await clear(page).click();
  releases[1]();
  await page.waitForTimeout(500);
  await expect(page.getByRole("button", { name: "Adicionar regra", exact: true })).toHaveCount(0);
  await expect(alert).toHaveCount(0);
});

test("module access explains refusals, outages and lost connections", async ({ page }) => {
  await page.goto("/reajuste-salarial/acesso");
  const input = page.getByLabel("Senha padrão");
  const submit = page.getByRole("button", { name: "Desbloquear módulo", exact: true });
  // The Next.js route announcer is also an alert.
  const alert = page.locator("p[role=alert]");
  await waitForHydration(input);
  await input.fill("senha-errada");
  await submit.click();
  await expect(alert).toBeVisible();
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await page.route("**/api/reajuste-salarial/access/session", route => route.abort("connectionrefused"), { times: 1 });
  await submit.click();
  await expect(alert).toHaveText("Falha de conexão. Verifique sua internet e tente novamente.");
  await page.route("**/api/reajuste-salarial/access/session", route => route.fulfill({ status: 503, json: { error: { message: "detalhe interno" } } }), {
    times: 1,
  });
  await submit.click();
  await expect(alert).toHaveText("O acesso está indisponível. Tente novamente em instantes ou fale com o administrador.");
  await input.fill(password!);
  await submit.click();
  await expect(page).toHaveURL(/\/reajuste-salarial$/, { timeout: 30_000 });

  const lock = page.getByRole("button", { name: "Bloquear módulo de reajuste salarial" });
  await waitForHydration(lock);
  await page.route("**/api/reajuste-salarial/access/session", route => route.abort("connectionrefused"), { times: 1 });
  await lock.click();
  await expect(alert).toHaveText("Falha de conexão. Verifique sua internet antes de tentar bloquear o módulo novamente.");
  await page.route("**/api/reajuste-salarial/access/session", route => route.fulfill({ status: 500, json: {} }), { times: 1 });
  await lock.click();
  await expect(alert).toHaveText("Não foi possível bloquear o módulo. Tente novamente.");
  await lock.click();
  await expect(page).toHaveURL(/\/reajuste-salarial\/acesso/);
});
