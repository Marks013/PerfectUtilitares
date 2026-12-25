import { calculateUnimed } from "../src/lib/unimed/calculation";
import { expect, type Page, test } from "./fixtures";
import { waitForHydration } from "./hydration";

const password = process.env.E2E_UNIMED_ADMIN_PASSWORD;

test.beforeEach(() => {
  test.skip(!password, "Isolated Unimed password is required");
});

const holder = {
  id: "calc-holder",
  registration: "4954",
  fullName: "Titular de teste",
  cpf: "12345678901",
  birthDate: "1990-01-01",
  inclusionDate: "2026-08-01",
  category: "HOLDER",
  relationship: null,
  planCode: "01",
  planName: "Unimed",
  accommodation: "Enfermaria",
  hasAddon: false,
  branch: null,
  pricing: { status: "RESOLVED", age: 36, planCode: "01", companyAmount: "210.00", employeeAmount: "61.26" },
  dependents: [],
};

type Input = { reasonCode: number; exclusionDate: string; planEnrollmentDate: string; billingClosure: "OPEN" };

function answer(input: Input) {
  const officialInput = {
    reasonCode: input.reasonCode,
    exclusionDate: input.exclusionDate,
    planEnrollmentDate: input.planEnrollmentDate,
    billingClosure: input.billingClosure,
    holder: { invoicePlanAmount: 210, payrollPlanAmount: 61.26, addonAmount: 0 },
    dependents: [],
  };
  return { calculation: calculateUnimed(officialInput), officialInput };
}

const refundDays = (exclusionDate: string) =>
  answer({
    reasonCode: 8,
    exclusionDate,
    planEnrollmentDate: "2026-08-01",
    billingClosure: "OPEN",
  }).calculation.totalRefundDays;

async function openCalculation(page: Page) {
  await page.goto("/unimed/acesso");
  const response = await page.request.post("/api/unimed/access/session", {
    headers: { origin: new URL(page.url()).origin },
    data: { password },
  });
  expect(response.status()).toBe(200);
  await page.route("**/api/unimed/beneficiaries?**", route =>
    route.fulfill({
      json: {
        beneficiaries: [holder],
        pricingContext: { referenceDate: "2026-08-20", billingClosure: "OPEN", dataCompetency: { year: 2026, month: 8 }, addonPrices: [] },
      },
    }),
  );
  const requests: Input[] = [];
  const hold: { date: string; release?: () => void } = { date: "" };
  await page.route("**/api/unimed/calculation", async route => {
    const input = route.request().postDataJSON() as Input;
    requests.push(input);
    if (input.exclusionDate === hold.date) {
      await new Promise<void>(resolve => {
        hold.release = resolve;
      });
    }
    await route.fulfill({ json: answer(input) }).catch(() => {});
  });
  await page.goto("/unimed");
  await waitForHydration(page.locator("#unimed-reason"), page.getByLabel("Pesquisar beneficiário"));
  return { requests, hold };
}

async function chooseHolder(page: Page) {
  await page.locator("#unimed-reason").selectOption("8");
  await page.locator("#unimed-exclusion").fill("2026-08-20");
  await page.getByLabel("Pesquisar beneficiário").fill("4954");
  await page.getByRole("button", { name: "Buscar agora" }).click();
  await page.getByRole("button", { name: /Titular de teste/ }).click();
  await expect(page.getByRole("button", { name: "Recalcular exclusão" })).toBeVisible();
}

const total = (page: Page, days: number) => page.getByLabel("Resultado financeiro").getByText(`Total estornado em fatura (${days} dias)`);

test("calculation runs by itself and keeps only the newest answer", async ({ page }) => {
  const { requests, hold } = await openCalculation(page);
  await chooseHolder(page);
  await expect(total(page, refundDays("2026-08-20"))).toBeVisible();
  expect(requests).toEqual([
    {
      beneficiaryId: "calc-holder",
      dependentIds: [],
      manualDependents: [],
      reasonCode: 8,
      exclusionDate: "2026-08-20",
      planEnrollmentDate: "2026-08-01",
      billingClosure: "OPEN",
    },
  ]);

  hold.date = "2026-08-21";
  await page.locator("#unimed-exclusion").fill("2026-08-21");
  await expect(total(page, refundDays("2026-08-20"))).toBeHidden();
  await expect.poll(() => Boolean(hold.release)).toBe(true);
  await page.locator("#unimed-exclusion").fill("2026-08-25");
  await expect(total(page, refundDays("2026-08-25"))).toBeVisible();
  hold.release?.();
  await page.waitForTimeout(500);
  await expect(total(page, refundDays("2026-08-25"))).toBeVisible();
  await expect(page.getByRole("alert", { name: "Não foi possível concluir" })).toHaveCount(0);

  const payrollLoans = page.getByLabel("Incluir Empréstimo Consignado no PDF");
  await expect(payrollLoans).toBeChecked();
  await payrollLoans.uncheck();
  await page.getByRole("button", { name: "Limpar formulário" }).click();
  await expect(page.locator("#unimed-exclusion")).toHaveValue("");
  await expect(page.locator("#unimed-name")).toHaveValue("");
  await expect(total(page, refundDays("2026-08-25"))).toHaveCount(0);
  const sent = requests.length;
  await chooseHolder(page);
  await expect(page.getByLabel("Incluir Empréstimo Consignado no PDF")).not.toBeChecked();
  expect(requests.length).toBe(sent + 1);
  await page
    .locator("summary")
    .filter({ hasText: /^Valores e dependentes$/ })
    .click();
  await page
    .locator("summary")
    .filter({ hasText: /^Titular/ })
    .click();
  const payroll = page.locator("#unimed-payroll");
  await payroll.fill("75,5");
  await payroll.blur();
  await expect(payroll).toHaveValue("75,50");
});

test("e-mail repeats the same confirmation key until the outcome is known", async ({ page }) => {
  await openCalculation(page);
  const sent: Array<Record<string, unknown>> = [];
  const answers: Array<"offline" | { status: number; json: unknown }> = [
    { status: 503, json: { error: { code: "UNIMED_EMAIL_CONNECTION_UNAVAILABLE" } } },
    "offline",
    { status: 200, json: { sent: { recipients: 1, rejectedRecipients: 1 } } },
  ];
  await page.route("**/api/unimed/email", route => {
    sent.push(route.request().postDataJSON() as Record<string, unknown>);
    const next = answers.shift() ?? "offline";
    return next === "offline" ? route.abort("connectionrefused") : route.fulfill(next);
  });
  await chooseHolder(page);
  await expect(total(page, refundDays("2026-08-20"))).toBeVisible();
  await page.getByRole("button", { name: "Confirmar e enviar e-mail" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Titular de teste");
  const confirm = dialog.getByRole("button", { name: "Confirmar e enviar" });
  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("O serviço de e-mail está sem conexão.");
  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("Não foi possível receber a confirmação do envio.");
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "Envio registrado" })).toBeDisabled();
  await expect(page.getByText(/Envio parcial\. O servidor aceitou 1 destinatário/)).toBeVisible();
  expect(sent).toHaveLength(3);
  expect(sent[0]).toEqual({ beneficiaryId: "calc-holder", idempotencyKey: expect.any(String), confirmed: true });
  expect(new Set(sent.map(body => body.idempotencyKey)).size).toBe(1);

  // Recalculating changes nothing in the form, so what is known about that send stays on screen.
  await page.getByRole("button", { name: "Recalcular exclusão" }).click();
  await expect(page.getByRole("button", { name: "Confirmar e enviar e-mail" })).toBeEnabled();
  await expect(page.getByText(/Envio parcial\. O servidor aceitou 1 destinatário/)).toBeVisible();
});

test("document follows the queue, opens the PDF and is discarded when the form changes", async ({ page }) => {
  await openCalculation(page);
  const posted: unknown[] = [];
  let polls = 0;
  let fail = false;
  let stall = false;
  await page.route("**/api/unimed/documents", route => {
    posted.push(route.request().postDataJSON());
    if (fail) return route.fulfill({ status: 422, json: { error: { message: "CPF incompleto no cadastro." } } });
    return route.fulfill({ status: 202, json: { job: { id: "job-1", progress: 10, status: "QUEUED" } } });
  });
  await page.route("**/api/unimed/documents/job-1", route => {
    polls += 1;
    if (stall || polls === 1) return route.fulfill({ status: 202, json: { job: { id: "job-1", progress: 50, status: "RUNNING" } } });
    return route.fulfill({ status: 200, contentType: "application/pdf", body: Buffer.from("%PDF-1.4\n%%EOF\n") });
  });
  await chooseHolder(page);
  await expect(total(page, refundDays("2026-08-20"))).toBeVisible();

  const popup = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Gerar documento obrigatório" }).click();
  const preview = await popup;
  await expect(page.getByRole("progressbar", { name: "Progresso da geração do documento" })).toBeVisible();
  await expect(preview).toHaveTitle("Termo de Inativo - Titular de teste.pdf");
  await expect(page.getByRole("button", { name: "Abrir PDF em nova aba" })).toBeEnabled();
  expect(posted).toEqual([
    {
      beneficiaryId: "calc-holder",
      dependentIds: [],
      manualDependents: [],
      reasonCode: 8,
      confirmed: true,
    },
  ]);
  await preview.close();

  await page.locator("#unimed-exclusion").fill("2026-08-25");
  await expect(total(page, refundDays("2026-08-25"))).toBeVisible();
  const generate = page.getByRole("button", { name: "Gerar documento obrigatório" });
  fail = true;
  const rejected = page.waitForEvent("popup");
  await generate.click();
  const closed = await rejected;
  await expect(page.getByRole("alert", { name: "Não foi possível concluir" })).toContainText("CPF incompleto no cadastro.");
  await expect.poll(() => closed.isClosed()).toBe(true);

  fail = false;
  stall = true;
  const abandoned = page.waitForEvent("popup");
  await generate.click();
  const waiting = await abandoned;
  await expect(page.getByRole("progressbar", { name: "Progresso da geração do documento" })).toBeVisible();
  await page.getByRole("button", { name: "Limpar formulário" }).click();
  await expect.poll(() => waiting.isClosed()).toBe(true);
  await expect(page.getByRole("alert", { name: "Não foi possível concluir" })).toHaveCount(0);
  const stopped = polls;
  await page.waitForTimeout(2_500);
  expect(polls).toBe(stopped);
});
