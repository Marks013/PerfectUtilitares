import { expect, type Page, type Route, test } from "./fixtures";
import { waitForHydration } from "./hydration";

const password = process.env.E2E_UNIMED_ADMIN_PASSWORD;

test.beforeEach(() => {
  test.skip(!password, "Isolated Unimed password is required");
});

async function openImport(page: Page) {
  await page.goto("/unimed/acesso");
  const response = await page.request.post("/api/unimed/access/session", {
    headers: { origin: new URL(page.url()).origin },
    data: { password },
  });
  expect(response.status()).toBe(200);
  await page.goto("/unimed/importar");
  await waitForHydration(page.getByLabel(/^Mês e ano/));
}

const csv = (name: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from("CODIGO;NOME\n1;A\n") });
const xlsx = (name: string) => ({
  name,
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  buffer: Buffer.from("PK"),
});

function fields(route: Route) {
  const raw = route.request().postDataBuffer()?.toString("utf8") ?? "";
  return [...raw.matchAll(/name="([^"]+)"(?:; filename="([^"]+)")?\r\n(?:Content-Type: [^\r]+\r\n)?\r\n([^\r]*)/g)].map(([, name, file, value]) => [
    name,
    file ?? value,
  ]);
}

const published = {
  idempotent: false,
  competencyId: "c1",
  batchId: "b1",
  ready: false,
  missingSources: ["INVOICES"],
  summary: {
    beneficiaries: 1234,
    invoiceItems: 0,
    addresses: 0,
    branches: 2,
    skippedRows: 0,
    warnings: { unmatchedInvoiceItems: 0, unmatchedDependents: 1, ambiguousPlanCodes: 0 },
    warningDetails: {
      unmatchedInvoiceItems: [],
      unmatchedDependents: [{ sourceKey: "d1", branchCode: "001", fullName: "Dependente Exemplo", reason: "x" }],
      ambiguousPlanCodes: [],
    },
    information: { addressOnlyRows: 3 },
  },
};

test("import validates the selection before sending anything", async ({ page }) => {
  await openImport(page);
  let sent = 0;
  await page.route("**/api/unimed/imports**", route => {
    sent += 1;
    return route.abort();
  });

  await page.getByRole("button", { name: "Importar fontes selecionadas" }).click();
  const alert = page.getByRole("alert").filter({ hasText: "Importação não publicada" });
  await expect(alert).toContainText("Informe uma competência válida.");
  await expect(alert).toContainText("Selecione ao menos uma fonte para importar.");

  await page.getByLabel(/^Mês e ano/).fill("2026-11");
  await expect(alert).toBeHidden();

  await page.locator("#unimed-beneficiary-files").setInputFiles(xlsx("errado.xlsx"));
  await page.getByRole("button", { name: "Importar fontes selecionadas" }).click();
  await expect(alert).toContainText("Beneficiários e faturas aceitam somente arquivos CSV.");

  await page.getByRole("button", { name: "Importar consignados" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Consignados não importados" })).toContainText(
    "Selecione uma planilha XLSX de empréstimo consignado.",
  );
  expect(sent).toBe(0);
});

test("import publishes the chosen sources and releases the files", async ({ page }) => {
  await openImport(page);
  let received: string[][] = [];
  await page.route("**/api/unimed/imports", route => {
    received = fields(route);
    return route.fulfill({ status: 201, json: { import: published } });
  });

  await page.getByLabel(/^Mês e ano/).fill("2026-11");
  await page.locator("#unimed-beneficiary-files").setInputFiles([csv("loja-1.csv"), csv("loja-2.csv")]);
  await page.locator("#unimed-address-file").setInputFiles(xlsx("enderecos.xlsx"));
  await page.getByRole("button", { name: "Remover loja-2.csv" }).click();
  await page.getByRole("button", { name: "Importar fontes selecionadas" }).click();

  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("em 11/2026?");
  await expect(dialog).toContainText("Beneficiários, Endereços");
  await dialog.getByRole("button", { name: "Confirmar importação" }).click();

  await expect(page.getByRole("heading", { name: "Fontes guardadas; faltam fontes para concluir" })).toBeVisible();
  expect(received).toEqual([
    ["year", "2026"],
    ["month", "11"],
    ["beneficiaryFiles", "loja-1.csv"],
    ["addressFile", "enderecos.xlsx"],
  ]);
  // Competência incompleta: nomeia a fonte que falta e não mostra totais nem alertas.
  await expect(page.getByText(/^Faturas\. Importe cada fonte/)).toBeVisible();
  await expect(page.getByText("Os totais e os alertas de conciliação aparecem quando a competência estiver completa.")).toBeVisible();
  await expect(page.getByText("1.234")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remover loja-1.csv" })).toHaveCount(0);
});

test("import shows the server reason, connection failures and can be cancelled", async ({ page }) => {
  await openImport(page);
  await page.getByLabel(/^Mês e ano/).fill("2026-11");
  const submit = async () => {
    await page.locator("#unimed-beneficiary-files").setInputFiles(csv("loja-1.csv"));
    await page.getByRole("button", { name: "Importar fontes selecionadas" }).click();
    await page.getByRole("button", { name: "Confirmar importação" }).click();
  };
  const alert = page.getByRole("alert").filter({ hasText: "Importação não publicada" });

  await page.route(
    "**/api/unimed/imports",
    route =>
      route.fulfill({
        status: 422,
        json: { error: { message: "Arquivo recusado.", details: [{ message: "Falta a coluna CODIGO." }] } },
      }),
    { times: 1 },
  );
  await submit();
  await expect(alert).toContainText("Arquivo recusado.");
  await expect(alert).toContainText("Falta a coluna CODIGO.");
  await expect(page.getByRole("button", { name: "Remover loja-1.csv" })).toHaveCount(0);

  await page.route("**/api/unimed/imports", route => route.abort("connectionrefused"), { times: 1 });
  await submit();
  await expect(alert).toContainText("Falha de conexão durante a importação. Selecione os arquivos novamente.");

  let release: () => void = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route(
    "**/api/unimed/imports",
    async route => {
      await held;
      await route.fulfill({ status: 201, json: { import: published } }).catch(() => {});
    },
    { times: 1 },
  );
  await submit();
  await expect(page.getByRole("progressbar")).toBeVisible();
  await expect(page.getByRole("button", { name: "Importar consignados" })).toBeDisabled();
  await page.getByRole("button", { name: "Limpar" }).click();
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Importar consignados" })).toBeEnabled();
  await expect(page.getByLabel(/^Mês e ano/)).toHaveValue("");
  release();
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Fontes guardadas; faltam fontes para concluir" })).toHaveCount(0);
});

test("payroll loans import on their own", async ({ page }) => {
  await openImport(page);
  let received: string[][] = [];
  await page.route("**/api/unimed/imports/payroll-loans", route => {
    received = fields(route);
    return route.fulfill({
      status: 201,
      json: {
        import: {
          idempotent: false,
          competencyId: "c1",
          batchId: "b2",
          summary: {
            payrollLoans: 7,
            totalInstallmentAmount: 1500,
            matchedByCpf: 5,
            matchedByRegistration: 1,
            unmatched: 1,
            warnings: 2,
            sourceSheet: "Planilha1",
          },
        },
      },
    });
  });

  await page.getByLabel(/^Mês e ano/).fill("2026-11");
  await page.locator("#unimed-payroll-loan-file").setInputFiles(xlsx("consignados.xlsx"));
  await page.getByRole("button", { name: "Importar consignados" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Importar empréstimos consignados em 11/2026?");
  await dialog.getByRole("button", { name: "Confirmar importação" }).click();

  await expect(page.getByText("Consignados importados", { exact: true })).toBeVisible();
  await expect(page.getByText("2 alerta(s) de validação.")).toBeVisible();
  expect(received).toEqual([
    ["year", "2026"],
    ["month", "11"],
    ["payrollLoanFile", "consignados.xlsx"],
  ]);
  await expect(page.getByRole("button", { name: "Remover consignados.xlsx" })).toHaveCount(0);
});
