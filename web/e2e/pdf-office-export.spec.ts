import { buffer } from "node:stream/consumers";
import { unzipSync } from "fflate";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { expect, test, type Page } from "./fixtures";
import { PDFDocument } from "pdf-lib";
import { loginAsAdmin } from "./admin-session";
import { waitForHydration } from "./hydration";
import { officeFile, officeFixtureText, officeFormats } from "./office-synthetic-fixture";

test.beforeEach(async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Office export checks use an isolated database");
  test.skip(!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD, "Admin credentials are required");
  test.setTimeout(120_000);
  await loginAsAdmin(page);
});

async function pdfFile(name: string) {
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 500]).drawText("Documento descartavel para selecionar");
  return { name, mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()) };
}

async function firstPageText(bytes: Uint8Array) {
  const task = getDocument({ data: Uint8Array.from(bytes), disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  try {
    const document = await task.promise;
    return (await (await document.getPage(1)).getTextContent()).items
      .map((item) => "str" in item ? item.str : "").join(" ").normalize("NFC");
  } finally {
    await task.destroy();
  }
}

async function clearWorkspace(page: Page, accept: boolean) {
  await page.getByRole("button", { name: "Limpar trabalho", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("sairão desta tela");
  if (accept) await dialog.getByRole("button", { name: "Limpar trabalho", exact: true }).click();
  else await dialog.getByRole("button", { name: "Cancelar", exact: true }).click();
  await expect(dialog).toBeHidden();
}

for (const format of officeFormats) {
  test(`${format.extension}: converte pelo sandbox Office e baixa o PDF real`, async ({ page }) => {
    test.skip(!process.env.E2E_PDF_WORKER_IMAGE && process.env.E2E_PDF_OFFICE_ISOLATED !== "1",
      "The developer-native worker has no isolated Office runtime");
    expect(process.env.E2E_PDF_OFFICE_ISOLATED).toBe("1");
    await page.goto(`/pdf/${format.tool}`);
    await page.locator('input[type="file"]').setInputFiles(officeFile(format));
    const created = page.waitForResponse((response) => response.request().method() === "POST"
      && new URL(response.url()).pathname === "/api/pdf/jobs");
    const downloaded = page.waitForEvent("download", { timeout: 90_000 });
    await page.getByRole("button", { name: "Converter para PDF", exact: true }).click();
    const creation = await created;
    expect(creation.status()).toBe(201);
    const jobId = (await creation.json()).job.id;
    await expect(page.getByText("Arquivos prontos", { exact: true })).toBeVisible({ timeout: 90_000 });
    expect((await downloaded).suggestedFilename()).toBe("office-sintetico.pdf");
    const result = await page.request.get(`/api/pdf/jobs/${jobId}`);
    expect(result.ok()).toBe(true);
    const job = (await result.json()).job;
    expect(job.status).toBe("SUCCEEDED");
    const output = job.artifacts.find((artifact: { id: string; kind: string }) => artifact.kind === "OUTPUT");
    expect(output).toBeDefined();
    const response = await page.request.get(`/api/pdf/jobs/${jobId}/outputs/${output.id}`);
    expect(response.ok()).toBe(true);
    expect(response.headers()["content-type"]).toMatch(/^application\/pdf\b/);
    const bytes = await response.body();
    const pdf = await PDFDocument.load(Uint8Array.from(bytes));
    expect(pdf.getPageCount()).toBe(1);
    const size = pdf.getPage(0).getSize();
    expect(Math.abs(size.width - 595.28)).toBeLessThan(2);
    expect(Math.abs(size.height - 841.89)).toBeLessThan(2);
    const text = await firstPageText(bytes);
    expect(text).toContain(officeFixtureText);
    if (format.extension === "xlsx") expect(text).toMatch(/\b125\b/);
  });
}

test("DOCX em lote: separa os dois PDFs no ZIP sem perder páginas ou acentos", async ({ page }) => {
  test.skip(!process.env.E2E_PDF_WORKER_IMAGE && process.env.E2E_PDF_OFFICE_ISOLATED !== "1",
    "The developer-native worker has no isolated Office runtime");
  expect(process.env.E2E_PDF_OFFICE_ISOLATED).toBe("1");
  const format = officeFormats[0];
  const files = [
    { stem: "lote-alfa", text: "Síntese de produção" },
    { stem: "lote-beta", text: "Memória de poções" },
  ];
  await page.goto(`/pdf/${format.tool}`);
  await page.locator('input[type="file"]').setInputFiles(files.map((file) => officeFile(format, file)));
  const created = page.waitForResponse((response) => response.request().method() === "POST"
    && new URL(response.url()).pathname === "/api/pdf/jobs");
  const downloaded = page.waitForEvent("download", { timeout: 90_000 });
  await page.getByRole("button", { name: "Converter para PDF", exact: true }).click();
  const creation = await created;
  expect(creation.status()).toBe(201);
  const jobId = (await creation.json()).job.id;
  await expect(page.getByText("Arquivos prontos", { exact: true })).toBeVisible({ timeout: 90_000 });
  const zip = await downloaded;
  expect(new URL(zip.url()).pathname).toBe(`/api/pdf/jobs/${jobId}/outputs/zip`);
  const outputs = unzipSync(await buffer(await zip.createReadStream()));
  expect(Object.keys(outputs).sort()).toEqual(files.map(({ stem }) => `${stem}.pdf`));
  for (const { stem, text } of files) {
    const filename = `${stem}.pdf`;
    await expect(page.getByRole("button", { name: filename, exact: false })).toBeVisible();
    const bytes = outputs[filename];
    if (!bytes) throw new Error(`PDF ausente no ZIP: ${filename}`);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
    const actualText = await firstPageText(bytes);
    expect(actualText).toContain(text);
    for (const other of files.filter((file) => file.stem !== stem)) {
      expect(actualText).not.toContain(other.text);
    }
  }
});

for (const format of ["Word", "Excel"] as const) {
  test(`PDF para ${format}: seleção, limite de lote e limpar trabalho`, async ({ page }) => {
    await page.goto("/pdf");
    await page.getByRole("link", { name: `PDF para ${format}`, exact: false }).click();
    await expect(page.getByRole("heading", { name: `PDF para ${format}`, exact: true })).toBeVisible();
    await expect(page.getByText(/Até 100 páginas por PDF/)).toBeVisible();
    const input = page.locator('input[type="file"]');
    const convert = page.getByRole("button", { name: `Converter para ${format}`, exact: true });
    await expect(convert).toBeDisabled();
    await input.setInputFiles(await pdfFile("primeiro.pdf"));
    await expect(page.getByText("primeiro.pdf", { exact: true })).toBeVisible();
    await expect(convert).toBeEnabled();
    await input.setInputFiles(await Promise.all(Array.from({ length: 5 }, (_, index) => pdfFile(`extra-${index}.pdf`))));
    await expect(page.locator('[data-testid="pdf-workspace"]').getByRole("alert")).toHaveText("Selecione no máximo 5 arquivos por conversão.");
    await expect(page.locator('[data-testid="pdf-convert-files"] article')).toHaveCount(1);
    await clearWorkspace(page, false);
    await expect(page.getByText("primeiro.pdf", { exact: true })).toBeVisible();
    await clearWorkspace(page, true);
    await expect(page.getByText("primeiro.pdf", { exact: true })).toHaveCount(0);
    await expect(convert).toBeDisabled();
    expect(await input.inputValue()).toBe("");
    await input.setInputFiles(await pdfFile("segundo.pdf"));
    await expect(page.getByText("segundo.pdf", { exact: true })).toBeVisible();
    await expect(convert).toBeEnabled();
  });
}

test("PDF para JPG: salva resolução e qualidade e restaura o padrão ao limpar", async ({ page }) => {
  await page.goto("/pdf/para-jpg");
  const resolution = page.getByRole("combobox", { name: "Resolução JPG", exact: true });
  const quality = page.getByRole("slider", { name: /Qualidade JPG/ });
  await expect(resolution).toHaveValue("200");
  await expect(quality).toHaveValue("90");
  // Selecting before React hydrates is lost: the controlled select snaps back to 200.
  await waitForHydration(resolution, quality);
  await resolution.selectOption("300");
  await quality.fill("95");
  await expect(resolution).toHaveValue("300");
  await expect(quality).toHaveValue("95");
  const saved = page.waitForResponse((response) => response.request().method() === "PATCH"
    && /\/api\/pdf\/jobs\/[^/]+$/.test(new URL(response.url()).pathname));
  await page.locator('input[type="file"]').setInputFiles(await pdfFile("imagem.pdf"));
  const response = await saved;
  expect(response.status()).toBe(200);
  const stored = await page.request.get(response.url());
  expect(stored.status()).toBe(200);
  const payload = await stored.json();
  expect(payload.job.options.jpg).toEqual({ dpi: 300, quality: 95 });
  await clearWorkspace(page, false);
  await expect(resolution).toHaveValue("300");
  await clearWorkspace(page, true);
  await expect(resolution).toHaveValue("200");
  await expect(quality).toHaveValue("90");
});
