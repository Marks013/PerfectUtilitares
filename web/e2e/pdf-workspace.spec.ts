import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "./fixtures";
import { PDFDocument } from "pdf-lib";
import { loginAsAdmin } from "./admin-session";

test.beforeEach(async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Requires the isolated database");
  test.setTimeout(120_000);
  await loginAsAdmin(page);
});

async function inputPdf() {
  if (process.env.PDF_REGRESSION_SOURCE) {
    return readFile(process.env.PDF_REGRESSION_SOURCE);
  }
  const document = await PDFDocument.create();
  document.addPage([3264, 1185]).drawText("PDF crop regression", { x: 400, y: 500 });
  return Buffer.from(await document.save());
}

async function upload(page: Page, buffer: Buffer, name = "documento.pdf") {
  await page.locator('input[type="file"]').setInputFiles({
    name,
    mimeType: "application/pdf",
    buffer,
  });
  await expect(page.getByRole("region", { name: "Páginas do documento" })).toBeVisible({ timeout: 60_000 });
}

async function clearWorkspace(page: Page, accept: boolean) {
  await page.getByRole("button", { name: "Limpar trabalho", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("sairão desta tela");
  if (accept) await dialog.getByRole("button", { name: "Limpar trabalho", exact: true }).click();
  else await dialog.getByRole("button", { name: "Cancelar", exact: true }).click();
  await expect(dialog).toBeHidden();
}

test("reverses every page, supports undo and downloads the previewed order", async ({ page }) => {
  const source = await PDFDocument.create();
  for (const width of [240, 320, 400]) source.addPage([width, 500]);
  await page.goto("/pdf/organizar");
  const reverse = page.getByRole("button", { name: "Inverter ordem", exact: true });
  await expect(reverse).toBeDisabled();
  await upload(page, Buffer.from(await source.save()));
  const grid = page.getByRole("region", { name: "Páginas do documento" });
  await grid.getByRole("button", { name: /^Selecionar página 1:/ }).click();
  await reverse.press("Enter");
  await expect(grid.getByRole("article").first()).toContainText("Original: 3");
  await expect(grid.getByRole("button", { name: /^Selecionar página 3:/ })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Desfazer", exact: true }).click();
  await expect(grid.getByRole("article").first()).not.toContainText("Original: 3");
  await page.getByRole("button", { name: "Refazer", exact: true }).click();
  await expect(grid.getByRole("article").first()).toContainText("Original: 3");
  const download = page.waitForEvent("download", { timeout: 90_000 });
  await page.getByRole("button", { name: "Finalizar PDF" }).click();
  const result = await PDFDocument.load(await readFile(await (await download).path()));
  expect(result.getPages().map(p => p.getWidth())).toEqual([400, 320, 240]);
  await expect(reverse).toBeDisabled();
});

test("crop saves the visible adjustment without a separate Apply click", async ({ page }) => {
  const input = await inputPdf();
  const source = await PDFDocument.load(input);
  const box = source.getPage(0).getCropBox();
  await page.goto("/pdf/recortar");
  await upload(page, input);
  await page.getByRole("spinbutton", { name: "Superior %", exact: true }).fill("10");
  await page.getByRole("spinbutton", { name: "Direita %", exact: true }).fill("10");
  await page.getByRole("spinbutton", { name: "Inferior %", exact: true }).fill("10");
  await page.getByRole("spinbutton", { name: "Esquerda %", exact: true }).fill("10");
  const downloadPromise = page.waitForEvent("download", { timeout: 90_000 });
  await page.getByRole("button", { name: "Salvar PDF recortado", exact: true }).click();
  const download = await downloadPromise;
  const output = await PDFDocument.load(await readFile((await download.path())!));
  expect(output.getPageCount()).toBe(source.getPageCount());
  const cropped = output.getPage(0).getCropBox();
  expect(cropped.width).toBeCloseTo(box.width * 0.8, 3);
  expect(cropped.height).toBeCloseTo(box.height * 0.8, 3);
  expect(cropped.x).toBeCloseTo(box.x + box.width * 0.1, 3);
  expect(cropped.y).toBeCloseTo(box.y + box.height * 0.1, 3);
});

test("long PDF names process and a completed workspace can be cleared and reused", async ({ page }) => {
  await page.goto("/pdf/recortar");
  await upload(page, await inputPdf(), `${"Relatorio 100% %20 ".repeat(15)}.pdf`);
  await page.getByRole("spinbutton", { name: "Direita %", exact: true }).fill("15");
  const downloadPromise = page.waitForEvent("download", { timeout: 90_000 });
  await page.getByRole("button", { name: "Salvar PDF recortado", exact: true }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename().length).toBeLessThanOrEqual(180);
  expect(download.suggestedFilename()).toMatch(/\.pdf$/i);
  expect(download.suggestedFilename()).toContain("100% %20");
  await clearWorkspace(page, false);
  await expect(page.getByText("PDF pronto", { exact: true })).toBeVisible();
  await clearWorkspace(page, true);
  await expect(page.getByText("Adicione o PDF que será recortado", { exact: true })).toBeVisible();
  await expect(page.getByText("PDF pronto", { exact: true })).toHaveCount(0);
  await upload(page, await inputPdf(), "novo.pdf");
  await expect(page.getByRole("button", { name: "Salvar PDF recortado", exact: true })).toBeEnabled();
  await expect(page.getByRole("spinbutton", { name: "Direita %", exact: true })).toHaveValue("0");
});

test("crop explains a missing adjustment instead of returning the original", async ({ page }) => {
  await page.goto("/pdf/recortar");
  await upload(page, await inputPdf());
  let queueCalls = 0;
  page.on("request", request => {
    if (request.url().endsWith("/queue")) queueCalls += 1;
  });
  await page.getByRole("button", { name: "Salvar PDF recortado", exact: true }).click();
  await expect(page.locator('[data-testid="pdf-workspace"]').getByRole("alert")).toContainText("Ajuste a área de recorte antes de salvar o PDF.");
  expect(queueCalls).toBe(0);
  await clearWorkspace(page, true);
  await expect(page.locator('[data-testid="pdf-workspace"]').getByRole("alert")).toHaveCount(0);
  await expect(page.getByText("Adicione o PDF que será recortado", { exact: true })).toBeVisible();
});

test.describe("organizer on touch screens", () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 700 } });

  test("moves a page to a position and undoes or redoes the change", async ({ page }) => {
    const document = await PDFDocument.create();
    document.addPage();
    document.addPage();
    document.addPage();
    await page.goto("/pdf/organizar");
    await expect(page.getByRole("heading", { name: "Organizar páginas" })).toBeVisible();
    const chooserPromise = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Adicionar PDFs" }).tap();
    const chooser = await chooserPromise;
    await chooser.setFiles({ name: "documento.pdf", mimeType: "application/pdf", buffer: Buffer.from(await document.save()) });
    const pages = page.getByRole("region", { name: "Páginas do documento" });
    const toolbar = page.getByRole("group", { name: "Ações das páginas" });
    const firstPage = pages.getByRole("button", { name: /^Selecionar página 1:/ });
    await firstPage.tap();
    await expect(firstPage).toHaveAttribute("aria-pressed", "true");
    await expect(toolbar.getByRole("status")).toHaveText("1 página selecionada");
    await expect(toolbar.getByRole("button", { name: "Duplicar" })).toBeVisible();
    await toolbar.getByRole("button", { name: "Limpar seleção" }).tap();
    await expect(firstPage).toHaveAttribute("aria-pressed", "false");
    const firstActions = pages.getByRole("button", { name: "Ações da página" }).first();
    await firstActions.tap();
    await pages.getByRole("button", { name: "Girar", exact: true }).tap();
    const rotatedPage = pages.getByRole("article").filter({ hasText: "90°" });
    const selection = (position: number) => rotatedPage.getByRole("button", { name: new RegExp(`^Selecionar página ${position}:`) });
    await expect(selection(1)).toBeVisible();

    await firstActions.tap();
    await pages.getByRole("button", { name: "Mover para posição", exact: true }).tap();
    const position = pages.getByRole("spinbutton", { name: "Posição (1 a 3)", exact: true });
    await expect(position).toBeFocused();
    await position.fill("3");
    await pages.getByRole("button", { name: "Mover", exact: true }).tap();
    await expect(selection(3)).toBeVisible();
    await expect(rotatedPage.getByRole("button", { name: "Ações da página" })).toBeFocused();

    await page.getByRole("button", { name: "Desfazer", exact: true }).tap();
    await expect(selection(1)).toBeVisible();
    await page.getByRole("button", { name: "Refazer", exact: true }).tap();
    await expect(selection(3)).toBeVisible();
    const finish = page.getByRole("button", { name: "Finalizar PDF" });
    await expect(finish).toBeEnabled();
    expect((await finish.boundingBox())?.y).toBeGreaterThan((await pages.boundingBox())?.y ?? 0);
    await expect.poll(() => page.evaluate(() => window.document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});
