import { expect, type Page, test } from "./fixtures";
import { waitForHydration } from "./hydration";

const password = process.env.E2E_UNIMED_ADMIN_PASSWORD;

test.beforeEach(() => {
  test.skip(!password, "Isolated Unimed password is required");
});

const stored = {
  ageBrackets: [{ code: "ALL", label: "Todas", minAge: 0, maxAge: null, sortOrder: 1 }],
  planPrices: [
    {
      planCode: "UNIFIED",
      ageBracketCode: "ALL",
      companyAmount: "100.00",
      employeeAmount: "80.00",
      validFrom: "2026-08-01",
      validTo: null,
    },
  ],
  addonPrices: [],
  reasons: [{ code: 1, label: "Desligamento", documentKind: "NONE" }],
  priceHistory: [],
  billing: { closure: "OPEN", closingDay: null, validFrom: "2026-08-01", validTo: null },
  rules: { annualAdjustmentPercent: 10, differencePercent: 5, validFrom: "2026-08-01", validTo: null },
  email: { enabled: true, recipients: ["unimed@example.test"], subjectTemplate: "Unimed" },
};

type Answer = { status: number; json: unknown } | "offline";

async function openConfiguration(page: Page, answers: { get?: Answer[]; put?: Answer[]; unavailable?: boolean } = {}) {
  const calls: string[] = [];
  const saved: Array<Record<string, unknown>> = [];
  await page.goto("/unimed/acesso");
  const response = await page.request.post("/api/unimed/access/session", {
    headers: { origin: new URL(page.url()).origin },
    data: { password },
  });
  expect(response.status()).toBe(200);
  await page.route("**/api/unimed/configuration", async route => {
    const method = route.request().method();
    calls.push(method);
    if (method === "PUT") saved.push(route.request().postDataJSON() as Record<string, unknown>);
    const queue = method === "PUT" ? answers.put : answers.get;
    const answer =
      method === "GET" && answers.unavailable
        ? { status: 503, json: { error: { message: "Base indisponível." } } }
        : (queue?.shift() ?? { status: 200, json: method === "PUT" ? { validFrom: "2026-08-01" } : stored });
    if (answer === "offline") return route.abort("connectionrefused");
    return route.fulfill(answer);
  });
  await page.goto("/unimed/configuracoes");
  await waitForHydration(page.getByRole("button", { name: "Salvar configurações" }));
  const loaded = calls.length;
  return { calls, saved, answers, sinceLoad: () => calls.slice(loaded) };
}

const save = (page: Page) => page.getByRole("button", { name: "Salvar configurações" }).click();
const section = (page: Page, id: string) => page.locator(`#${id} > summary`).click();

test("configuration saves every section and reloads what was stored", async ({ page }) => {
  const { saved, sinceLoad } = await openConfiguration(page);
  await expect(page.locator("#config-valid-from")).toHaveValue("2026-08-01");
  await expect(page.locator("#config-adjustment")).toHaveValue("10,00");

  await page.locator("#config-valid-from").fill("2026-12-01");
  await page.locator("#config-closure").selectOption("AUTOMATIC_DAY_25");
  await page.locator("#config-difference").fill("7,5");

  await section(page, "config-age-brackets-section");
  const brackets = page.locator("#config-age-brackets-section");
  await brackets.getByRole("button", { name: "Adicionar faixa" }).click();
  const code = brackets.locator('input[id^="age-code-"]').nth(1);
  await code.fill("59+");
  await brackets.locator('input[id^="age-label-"]').nth(1).fill("Acima de 59");
  await brackets.locator('input[id^="age-min-"]').nth(1).fill("59");
  await brackets.locator('input[id^="age-company-"]').nth(1).fill("300");
  await brackets.locator('input[id^="age-employee-"]').nth(1).fill("250,5");
  // The price follows its bracket when the code changes.
  await code.fill("60+");
  await expect(brackets.locator('input[id^="age-company-"]').nth(1)).toHaveValue(/^300/);

  await section(page, "config-addons-section");
  const addons = page.locator("#config-addons-section");
  await addons.getByRole("button", { name: "Adicionar", exact: true }).click();
  await addons.getByLabel("Código").fill("AERO");
  await addons.getByLabel("Nome").fill("Aeromédico");
  await addons.getByLabel("Valor").fill("12,3");

  await section(page, "config-reasons-section");
  const reasons = page.locator("#config-reasons-section");
  await reasons.getByRole("button", { name: "Adicionar motivo" }).click();
  await reasons.getByLabel("Motivo", { exact: true }).nth(1).fill("Aposentadoria");
  // Code 2 has an official form, which cannot be changed.
  await expect(reasons.getByLabel("Documento obrigatório").nth(1)).toBeDisabled();
  await reasons.getByRole("button", { name: "Adicionar motivo" }).click();
  await reasons.getByLabel("Motivo", { exact: true }).nth(2).fill("Transferência");
  await reasons.getByLabel("Documento obrigatório").nth(2).selectOption("RN561");

  await section(page, "config-email-section");
  await page.getByLabel("Destinatários *").fill("A@exemplo.test, b@exemplo.test");

  await save(page);
  await expect(page.getByRole("status").filter({ hasText: "Configurações salvas e recarregadas." })).toBeVisible();
  expect(sinceLoad()).toEqual(["PUT", "GET"]);
  expect(saved[0]).toEqual({
    validFrom: "2026-12-01",
    billingClosure: "AUTOMATIC_DAY_25",
    annualAdjustmentPercent: 10,
    differencePercent: 7.5,
    ageBrackets: [
      { code: "ALL", label: "Todas", minAge: 0, maxAge: null, sortOrder: 1 },
      { code: "60+", label: "Acima de 59", minAge: 59, maxAge: null, sortOrder: 2 },
    ],
    planPrices: [
      { planCode: "UNIFIED", ageBracketCode: "ALL", companyAmount: 100, employeeAmount: 80 },
      { planCode: "UNIFIED", ageBracketCode: "60+", companyAmount: 300, employeeAmount: 250.5 },
    ],
    addonPrices: [{ code: "AERO", label: "Aeromédico", amount: 12.3 }],
    reasons: [
      { code: 1, label: "Desligamento", documentKind: "NONE" },
      { code: 2, label: "Aposentadoria", documentKind: "NONE" },
      { code: 3, label: "Transferência", documentKind: "RN561" },
    ],
    email: {
      enabled: true,
      recipients: ["a@exemplo.test", "b@exemplo.test"],
      subjectTemplate: expect.any(String),
    },
  });
  // What is on screen is what the server answered, not the unsaved rows.
  await expect(page.locator("#config-valid-from")).toHaveValue("2026-08-01");
});

test("brackets still without code keep their own prices", async ({ page }) => {
  const { saved } = await openConfiguration(page);
  await section(page, "config-age-brackets-section");
  const brackets = page.locator("#config-age-brackets-section");
  await brackets.getByRole("button", { name: "Adicionar faixa" }).click();
  await brackets.getByRole("button", { name: "Adicionar faixa" }).click();
  for (const [row, code] of [
    [1, "59"],
    [2, "70"],
  ] as const) {
    await brackets.locator('input[id^="age-code-"]').nth(row).fill(code);
    await brackets.locator('input[id^="age-label-"]').nth(row).fill(`Faixa ${code}`);
    await brackets.locator('input[id^="age-min-"]').nth(row).fill(code);
    await brackets.locator('input[id^="age-company-"]').nth(row).fill(`${code}0`);
    await brackets.locator('input[id^="age-employee-"]').nth(row).fill(code);
  }
  await brackets.getByRole("button", { name: "Remover faixa 1" }).click();
  await save(page);
  await expect(page.getByRole("status").filter({ hasText: "Configurações salvas e recarregadas." })).toBeVisible();
  expect(saved[0]?.planPrices).toEqual([
    { planCode: "UNIFIED", ageBracketCode: "59", companyAmount: 590, employeeAmount: 59 },
    { planCode: "UNIFIED", ageBracketCode: "70", companyAmount: 700, employeeAmount: 70 },
  ]);
});

test("configuration points at the invalid field, from the screen and from the server", async ({ page }) => {
  const { sinceLoad } = await openConfiguration(page, {
    put: [{ status: 422, json: { error: { message: "Inválido", details: [{ path: "ageBrackets.0.label", message: "Nome já usado." }] } } }],
  });
  await page.locator("#config-valid-from").fill("");
  await save(page);
  await expect(page.locator("#config-valid-from-error")).toHaveText("Informe a data inicial da vigência.");
  await expect(page.locator("#config-valid-from")).toBeFocused();
  expect(sinceLoad()).toEqual([]);

  await page.locator("#config-valid-from").fill("2026-12-01");
  await expect(page.locator("#config-valid-from-error")).toHaveCount(0);
  await save(page);
  const label = page.locator('input[id^="age-label-"]').first();
  await expect(label).toBeFocused();
  await expect(page.getByText("Nome já usado.")).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Revise o campo destacado antes de salvar." })).toBeVisible();
  await expect(page.locator("#config-valid-from")).toHaveValue("2026-12-01");
});

test("configuration keeps edits, explains a lost connection and never saves twice", async ({ page }) => {
  const { answers, sinceLoad } = await openConfiguration(page, { put: ["offline"] });
  await page.locator("#config-difference").fill("8");
  // Coming back to the tab must not replace what is being edited.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
  await save(page);
  await expect(page.getByRole("alert").filter({ hasText: "Falha de conexão ao salvar as configurações." })).toBeVisible();
  await expect(page.locator("#config-difference")).toHaveValue("8,00");
  expect(sinceLoad()).toEqual(["PUT"]);

  answers.unavailable = true;
  await save(page);
  await expect(page.getByText("Configurações salvas, mas não foi possível atualizar a tela.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Salvar configurações" })).toBeDisabled();
  answers.unavailable = false;
  await page.getByRole("button", { name: "Recarregar" }).click();
  await expect(page.getByText("Configurações salvas, mas não foi possível atualizar a tela.")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Salvar configurações" })).toBeEnabled();
  expect(sinceLoad()).toEqual(["PUT", "PUT", "GET", "GET"]);
});

test("configuration says why it could not load", async ({ page }) => {
  const { answers } = await openConfiguration(page, { unavailable: true });
  await expect(page.getByRole("alert").filter({ hasText: "Base indisponível." })).toBeVisible();
  answers.unavailable = false;
  await page.getByRole("button", { name: "Recarregar" }).click();
  await expect(page.locator("#config-valid-from")).toHaveValue("2026-08-01");
  await expect(page.getByRole("alert").filter({ hasText: "Base indisponível." })).toHaveCount(0);
});
