import { PDFDocument, rgb } from "pdf-lib";
import { expect, test, type Page } from "./fixtures";
import { waitForHydration } from "./hydration";

const PAGE_COUNT = 80;

async function makePdf(name: string, pageCount: number) {
  const pdf = await PDFDocument.create();
  for (let index = 0; index < pageCount; index++) {
    const page = pdf.addPage([400, 500]);
    page.drawRectangle({
      width: 400,
      height: 500,
      color: index === pageCount - 1 ? rgb(0, 0, 1) : rgb(1, 0, 0),
    });
  }
  return { name, mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()) };
}

async function mockPdfJobs(page: Page, files: Awaited<ReturnType<typeof makePdf>>[]) {
  const byName = new Map(files.map((file, index) => [file.name, String(index + 1)]));
  const inputDownloads: string[] = [];
  await page.route("**/api/seo/web-vitals", route => route.fulfill({ status: 204 }));
  await page.route("**/api/pdf/jobs", route => route.fulfill({ status: 201, json: { job: { id: "preview-test" } } }));
  await page.route("**/api/pdf/jobs/preview-test/files", route => {
    const name = decodeURIComponent(route.request().headers()["x-file-name"] ?? "");
    const artifactId = byName.get(name);
    return artifactId ? route.fulfill({ status: 201, json: { artifactId } }) : route.fulfill({ status: 404 });
  });
  await page.route("**/api/pdf/jobs/preview-test/inputs/*", route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1) ?? "";
    inputDownloads.push(id);
    const file = files[Number(id) - 1];
    return file ? route.fulfill({ contentType: file.mimeType, body: file.buffer }) : route.fulfill({ status: 404 });
  });
  await page.route("**/api/pdf/jobs/preview-test", route =>
    route.fulfill({
      json: {
        job: {
          id: "preview-test",
          status: "DRAFT",
          progress: 0,
          artifacts: [],
          options: route.request().method() === "PATCH" ? route.request().postDataJSON() : undefined,
        },
      },
    }),
  );
  return inputDownloads;
}

test.use({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });

test("juntar keeps thumbnails near the viewport and allows deleting and undoing pages", async ({ page }) => {
  test.setTimeout(60_000);
  const files = await Promise.all([makePdf("primeiro.pdf", PAGE_COUNT / 2), makePdf("segundo.pdf", PAGE_COUNT / 2)]);
  const downloads = await mockPdfJobs(page, files);
  await page.goto("/pdf/juntar");
  await waitForHydration(page.getByLabel("Selecionar arquivos PDF"));
  await page.getByLabel("Selecionar arquivos PDF").setInputFiles(files);

  const grid = page.getByRole("region", { name: "Páginas do documento" });
  const articles = grid.locator('[data-testid="pdf-page-card"]');
  await expect(articles).toHaveCount(PAGE_COUNT, { timeout: 25_000 });
  const first = articles.first().locator('[data-testid="pdf-page-thumbnail"]');
  const last = articles.last().locator('[data-testid="pdf-page-thumbnail"]');
  await articles.first().scrollIntoViewIfNeeded();
  await expect(first).toHaveAttribute("data-preview", "ready");
  await expect(last.locator("canvas")).toHaveCount(0);

  await grid.getByRole("button", { name: "Selecionar página 1: primeiro.pdf", exact: true }).click();
  await page.getByRole("button", { name: "Excluir", exact: true }).click();
  await expect(articles).toHaveCount(PAGE_COUNT - 1);
  await expect(first.locator("canvas")).toHaveAttribute("aria-label", "Página 2");
  await page.getByRole("button", { name: "Desfazer", exact: true }).click();
  await expect(articles).toHaveCount(PAGE_COUNT);
  await articles.first().scrollIntoViewIfNeeded();
  await expect(first.locator("canvas")).toHaveAttribute("aria-label", "Página 1");

  await articles.last().scrollIntoViewIfNeeded();
  await expect(last).toHaveAttribute("data-preview", "ready");
  await expect(first.locator("canvas")).toHaveCount(0);
  await expect.poll(() => grid.locator('[data-testid="pdf-page-thumbnail"] canvas').count()).toBeLessThan(PAGE_COUNT / 2);
  expect(downloads).toEqual([]);
});

test("editar displays the final page after successive selections", async ({ page }) => {
  // The release harness can compile the editor on demand. Keep a separate
  // navigation budget so a slow first response does not consume the UI test.
  test.setTimeout(75_000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const file = await makePdf("edicao.pdf", PAGE_COUNT);
  const downloads = await mockPdfJobs(page, [file]);
  const response = await page.goto("/pdf/editar", { timeout: 45_000 });
  expect(response?.ok(), "A abertura do editor deve responder com sucesso.").toBe(true);
  await waitForHydration(page.locator('input[type="file"]'));
  await page.locator('input[type="file"]').setInputFiles(file);

  const pages = page.locator('[data-testid="pdf-editor-page"]');
  const editor = page.locator('[data-testid="pdf-editor-canvas"]');
  const preview = editor.locator("canvas");
  await expect(pages).toHaveCount(PAGE_COUNT);
  await expect(editor).toHaveAttribute("data-preview", "ready");
  await pages.last().scrollIntoViewIfNeeded();
  await pages.evaluateAll(async buttons => {
    for (const button of buttons.slice(-3)) {
      if (!(button instanceof HTMLButtonElement)) throw new Error("Seletor de página inválido.");
      button.click();
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }
  });

  await expect(pages.last()).toHaveAttribute("data-selected", "true");
  await expect(editor).toHaveAttribute("data-preview", "ready");
  await expect(preview).toHaveAttribute("aria-label", `Página ${PAGE_COUNT}`);
  await expect
    .poll(() =>
      preview.evaluate(element => {
        if (!(element instanceof HTMLCanvasElement) || !element.width || !element.height) return null;
        const context = element.getContext("2d");
        const pixel = context?.getImageData(Math.floor(element.width / 2), Math.floor(element.height / 2), 1, 1).data;
        return pixel ? Array.from(pixel) : null;
      }),
    )
    .toEqual([0, 0, 255, 255]);
  expect(downloads).toEqual([]);
  expect(errors).toEqual([]);
});

test("reopening organization keeps the crop and requests only inputs still in use", async ({ page }) => {
  const files = await Promise.all([makePdf("mantido.pdf", 2), makePdf("removido.pdf", 1)]);
  const downloads = await mockPdfJobs(page, files);
  await page.route("**/api/pdf/jobs/preview-test", route =>
    route.fulfill({
      json: {
        job: {
          id: "preview-test",
          status: "DRAFT",
          operation: "ORGANIZE",
          artifacts: files.map((file, index) => ({
            id: String(index + 1),
            originalName: file.name,
            kind: "INPUT",
          })),
          options: {
            manifest: {
              version: 1,
              pages: [
                { id: "page-1", artifactId: "1", sourcePage: 1, rotation: 0, crop: { x: 40, y: 50, width: 320, height: 400 } },
                { id: "page-2", artifactId: "1", sourcePage: 2, rotation: 0 },
              ],
            },
          },
        },
      },
    }),
  );
  await page.goto("/pdf/organizar?job=preview-test");

  const thumbnails = page.getByRole("region", { name: "Páginas do documento" }).locator('[data-testid="pdf-page-thumbnail"]');
  await expect(thumbnails).toHaveCount(2);
  await expect(thumbnails.first()).toHaveAttribute("data-preview", "ready");
  await expect(thumbnails.first().locator('[data-testid="pdf-page-thumbnail__crop"]')).toBeVisible();
  await expect(thumbnails.last().locator('[data-testid="pdf-page-thumbnail__crop"]')).toHaveCount(0);
  expect(downloads).toEqual(["1"]);
});
