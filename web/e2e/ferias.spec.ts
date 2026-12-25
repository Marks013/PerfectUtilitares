import { expect, type Page, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { waitForHydration } from "./hydration";

const adminEmail = process.env.ADMIN_EMAIL;
const adminPassword = process.env.ADMIN_PASSWORD;
const fixture = {
  competency: "2026-09",
  revision: "revision-1",
  sources: [
    { name: "Cadastro Unimed", ready: true, competency: "2026-09", fallback: false },
    { name: "Fatura e coparticipação", ready: true, competency: "2026-09", fallback: false },
    { name: "Consignado Digital", ready: true, competency: "2026-09", fallback: false },
  ],
  pricePeriods: ["2026-08-01"],
  issues: [],
  rows: [
    {
      row: 4,
      registration: "1234",
      branch: "MATRIZ",
      name: "Colaboradora de teste",
      start: "2026-09-01",
      end: "2026-09-30",
      days: 30,
      highlight: false,
      unimedText: "Mens.: 61,26",
      loanText: "Consig.R$ 100,00",
      issues: [],
      warnings: [],
      holderId: "holder-test",
      loanIdentity: "loan-test",
      holderCandidates: [],
      loanCandidates: [],
    },
  ],
  summary: { total: 1, unimed: 1, loans: 1, pending: 0, highlighted: 0 },
  canExport: true,
};

async function upload(page: Page) {
  await page.getByLabel("Arquivo de férias", { exact: true }).setInputFiles({
    name: "ferias.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from("mocked-upload-not-sent-to-backend"),
  });
  await page.getByRole("button", { name: "Analisar planilha", exact: true }).click();
}

test("Ferias is inaccessible without an administrative session", async ({ page }) => {
  await page.goto("/admin/ferias");
  await expect(page).not.toHaveURL(/\/admin\/ferias(?:\?|$)/);
  await expect(page.getByRole("link", { name: "Férias", exact: true })).toHaveCount(0);
});

test.describe("Ferias administrative UI with isolated mocked operations", () => {
  test.beforeEach(async ({ page }) => {
    test.skip(!adminEmail || !adminPassword, "Admin credentials are required");
    // Interception guarantees fixtures cannot reach real calculation endpoints.
    await page.route("**/api/admin/ferias/**", route =>
      route.fulfill({
        status: 500,
        json: { error: { code: "UNMOCKED", message: "Operação não configurada no teste." } },
      }),
    );
    await loginAsAdmin(page);
    await page.goto("/admin/ferias");
    await expect(page.getByRole("heading", { name: "Férias", exact: true })).toBeVisible();
  });

  test("requires an explicit identity choice, reanalyzes and downloads", async ({ page }) => {
    let analyses = 0;
    await page.route("**/api/admin/ferias/analisar", async route => {
      analyses++;
      const resolved = analyses > 1;
      if (resolved) expect(route.request().postDataBuffer()?.toString()).toContain('"holderId":"holder-test"');
      await route.fulfill({
        json: {
          ...fixture,
          canExport: resolved,
          summary: { ...fixture.summary, pending: resolved ? 0 : 1 },
          rows: [
            {
              ...fixture.rows[0],
              holderId: resolved ? "holder-test" : undefined,
              holderCandidates: [{ id: "holder-test", label: "Colaboradora de teste · ***.***.***-00 · MATRIZ" }],
              issues: resolved ? [] : ["Confirme o titular correspondente."],
            },
          ],
        },
      });
    });
    await page.route("**/api/admin/ferias/exportar", async route => {
      const request = route.request().postDataBuffer()?.toString();
      expect(request).toContain('name="revision"');
      expect(request).toContain("revision-1");
      await route.fulfill({ contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", body: Buffer.from("PK-mocked-download") });
    });
    await upload(page);
    await expect(page.getByRole("button", { name: "Baixar planilha", exact: true })).toBeDisabled();
    await expect(page.getByLabel("Titular Unimed · linha 4")).toHaveValue("");
    await page.getByLabel("Titular Unimed · linha 4").selectOption("holder-test");
    await expect(page.getByText("Correções prontas para validar.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Baixar planilha", exact: true })).toHaveCount(0);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Aplicar correções e baixar", exact: true }).click();
    expect((await download).suggestedFilename()).toBe("FERIAS-09-2026-CONFERIDO.xlsx");
    expect(analyses).toBe(2);
    await expect(page.getByRole("link", { name: "Baixar novamente", exact: true })).toBeVisible();
  });

  test("blocks stale exports and clears results when the upload changes", async ({ page }) => {
    let analyses = 0;
    let exports = 0;
    await page.route("**/api/admin/ferias/analisar", route => {
      analyses++;
      return route.fulfill({ json: { ...fixture, canExport: analyses === 1 } });
    });
    await page.route("**/api/admin/ferias/exportar", route => {
      exports++;
      return route.fulfill({ status: 409, json: { error: { code: "STALE", message: "As bases foram atualizadas. Analise novamente." } } });
    });
    await upload(page);
    await page.getByRole("button", { name: "Baixar planilha", exact: true }).click();
    await expect(page.getByRole("region", { name: "Planilha do mês" }).getByRole("alert")).toContainText("As bases foram atualizadas");
    await expect(page.getByRole("button", { name: "Baixar planilha", exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Baixar novamente", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Aplicar correções e baixar", exact: true }).click();
    await expect(page.getByRole("button", { name: "Baixar planilha", exact: true })).toBeDisabled();
    expect(analyses).toBe(2);
    expect(exports).toBe(1);
    await page.getByRole("button", { name: "Limpar dados", exact: true }).click();
    await expect(page.getByTestId("ferias-row-4")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Analisar planilha", exact: true })).toBeDisabled();
  });

  test("keeps rows and controls within mobile and desktop viewports", async ({ page }, testInfo) => {
    await page.route("**/api/admin/ferias/analisar", route =>
      route.fulfill({
        json: {
          ...fixture,
          canExport: false,
          rows: [
            {
              ...fixture.rows[0],
              name: "Colaboradora com nome completo longo para conferência de férias",
              issues: ["Confirme as pessoas correspondentes."],
              holderCandidates: [{ id: "holder-test", label: "Colaboradora com nome completo longo · ***.***.***-00 · MATRIZ" }],
              loanCandidates: [{ id: "loan-test", label: "Colaboradora com nome completo longo · ***.***.***-00 · MATRIZ" }],
            },
          ],
          summary: { ...fixture.summary, pending: 1 },
        },
      }),
    );
    await upload(page);
    for (const width of [390, 768, 1366]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByTestId("ferias-row-4")).toBeVisible();
      const dimensions = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
      expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width + 1);
      for (const label of ["Titular Unimed · linha 4", "Consignado Digital · linha 4"]) {
        const control = await page.getByLabel(label).boundingBox();
        expect(control).not.toBeNull();
        expect(control!.x + control!.width).toBeLessThanOrEqual(width);
      }
      await page.screenshot({ path: testInfo.outputPath(`ferias-${width}.png`), fullPage: true });
    }
  });
});

test.describe("Ferias request lifecycle with isolated mocked operations", () => {
  const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const unresolved = {
    ...fixture,
    canExport: false,
    rows: [
      {
        ...fixture.rows[0],
        holderId: undefined,
        loanIdentity: undefined,
        issues: ["Confirme."],
        holderCandidates: [{ id: "holder-test", label: "Titular candidato" }],
        loanCandidates: [{ id: "loan-test", label: "Contrato candidato" }],
      },
    ],
  };

  test.beforeEach(async ({ page }) => {
    test.skip(!adminEmail || !adminPassword, "Admin credentials are required");
    await page.route("**/api/admin/ferias/**", route =>
      route.fulfill({
        status: 500,
        json: { error: { code: "UNMOCKED", message: "Operação não configurada no teste." } },
      }),
    );
    await loginAsAdmin(page);
    await page.goto("/admin/ferias");
    await expect(page.getByRole("heading", { name: "Férias", exact: true })).toBeVisible();
  });

  const failure = (page: Page) => page.getByRole("region", { name: "Planilha do mês" }).getByRole("alert");
  const fileInput = (page: Page) => page.getByLabel("Arquivo de férias", { exact: true });
  const analyze = (page: Page) => page.getByRole("button", { name: "Analisar planilha", exact: true });
  const row = (page: Page) => page.getByTestId("ferias-row-4");

  test("sends the file with the confirmed identities and the newest revision", async ({ page }) => {
    const bodies: string[] = [];
    await page.route("**/api/admin/ferias/analisar", route => {
      bodies.push(route.request().postDataBuffer()?.toString() ?? "");
      return route.fulfill({ json: bodies.length === 1 ? unresolved : { ...fixture, revision: "revision-2" } });
    });
    let exported = "";
    await page.route("**/api/admin/ferias/exportar", route => {
      exported = route.request().postDataBuffer()?.toString() ?? "";
      return route.fulfill({ contentType: xlsx, body: Buffer.from("PK-test") });
    });
    await upload(page);
    await expect(row(page)).toBeVisible();
    const names = (body: string) => [...body.matchAll(/; name="([^"]+)"/g)].map(match => match[1]);
    expect(names(bodies[0])).toEqual(["file", "choices"]);
    expect(bodies[0]).toContain('name="choices"\r\n\r\n[]\r\n');
    const holder = page.getByLabel("Titular Unimed · linha 4");
    await page.getByLabel("Consignado Digital · linha 4").selectOption("loan-test");
    await holder.selectOption("holder-test");
    await holder.selectOption("");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Aplicar correções e baixar", exact: true }).click();
    await download;
    expect(bodies[1]).toContain('[{"row":4,"loanIdentity":"loan-test"}]');
    expect(names(exported)).toEqual(["file", "choices", "revision"]);
    expect(exported).toContain('name="revision"\r\n\r\nrevision-2\r\n');

    // The same link downloads the checked workbook again.
    const link = page.getByRole("link", { name: "Baixar novamente", exact: true });
    await expect(link).toHaveAttribute("download", "FERIAS-09-2026-CONFERIDO.xlsx");
    const again = page.waitForEvent("download");
    await link.click();
    expect((await again).suggestedFilename()).toBe("FERIAS-09-2026-CONFERIDO.xlsx");
  });

  test("a new file or a cancellation discards the answer still on its way", async ({ page }) => {
    const releases: Array<() => void> = [];
    await page.route("**/api/admin/ferias/analisar", async route => {
      await new Promise<void>(resolve => releases.push(resolve));
      await route.fulfill({ json: fixture }).catch(() => undefined);
    });
    await upload(page);
    await expect.poll(() => releases.length).toBe(1);
    await fileInput(page).setInputFiles({ name: "outra.xlsx", mimeType: xlsx, buffer: Buffer.from("other") });
    releases[0]();
    await page.waitForTimeout(500);
    await expect(page.getByText("outra.xlsx", { exact: true })).toBeVisible();
    await expect(row(page)).toHaveCount(0);

    await analyze(page).click();
    await expect.poll(() => releases.length).toBe(2);
    await page.getByRole("button", { name: "Cancelar", exact: true }).click();
    await expect(analyze(page)).toBeEnabled();
    releases[1]();
    await page.waitForTimeout(500);
    await expect(row(page)).toHaveCount(0);
    await expect(failure(page)).toHaveCount(0);
  });

  test("explains unreadable answers, lost connections and an invalid replacement", async ({ page }) => {
    let answer: unknown = { broken: true };
    await page.route("**/api/admin/ferias/analisar", route => route.fulfill({ json: answer }));
    await upload(page);
    await expect(failure(page)).toContainText("O servidor respondeu em um formato inesperado.");
    await expect(row(page)).toHaveCount(0);

    answer = fixture;
    await analyze(page).click();
    await expect(row(page)).toBeVisible();
    let downloads = 0;
    page.on("download", () => {
      downloads += 1;
    });
    await page.route("**/api/admin/ferias/exportar", route => route.fulfill({ contentType: "text/html", body: "login" }), { times: 1 });
    await page.getByRole("button", { name: "Baixar planilha", exact: true }).click();
    await expect(failure(page)).toContainText("O arquivo retornado não é uma planilha válida.");
    await page.route("**/api/admin/ferias/exportar", route => route.abort("connectionrefused"), { times: 1 });
    await page.getByRole("button", { name: "Baixar planilha", exact: true }).click();
    await expect(failure(page)).toContainText("Sua análise foi preservada");
    expect(downloads).toBe(0);

    await fileInput(page).setInputFiles({ name: "invalida.csv", mimeType: "text/csv", buffer: Buffer.from("x") });
    await expect(failure(page)).toContainText("Escolha uma planilha no formato XLSX.");
    await expect(row(page)).toHaveCount(0);
    await expect(analyze(page)).toBeDisabled();
  });

  test("gives up after two minutes and ignores the late answer", async ({ page }) => {
    await page.clock.install();
    await page.reload();
    let release = () => {};
    let started = false;
    await page.route("**/api/admin/ferias/analisar", async route => {
      started = true;
      await new Promise<void>(resolve => {
        release = resolve;
      });
      await route.fulfill({ json: fixture }).catch(() => undefined);
    });
    await expect(page.getByRole("heading", { name: "Férias", exact: true })).toBeVisible();
    await waitForHydration(fileInput(page));
    await upload(page);
    await expect.poll(() => started).toBe(true);
    await page.clock.fastForward(121_000);
    await expect(failure(page)).toContainText("A operação ultrapassou 2 minutos");
    await expect(analyze(page)).toBeEnabled();
    release();
    await expect(row(page)).toHaveCount(0);
  });
});
