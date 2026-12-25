import { expect, test, type Page } from "./fixtures";
import {
  clearPdfWork,
  download,
  gate,
  imageUpload,
  jobBody,
  mockPdfApi,
  openPdfScreen,
  outputArtifact,
  recordDownloads,
  reportHalfUpload,
  textUpload,
} from "./pdf-screens-support";

const input = (page: Page) => page.getByLabel("Selecionar imagens para o PDF");
const create = (page: Page) => page.getByRole("button", { name: "Criar PDF", exact: true });
const alert = (page: Page) => page.locator('[data-testid="pdf-workspace"]').getByRole("alert");

test("JPG para PDF: valida a seleção, envia os ajustes e a ordem, mostra o avanço e baixa", async ({ page }) => {
  await reportHalfUpload(page);
  const downloads = recordDownloads(page);
  const second = gate();
  const finish = gate();
  let polls = 0;
  const api = await mockPdfApi(page, async ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody("img", "DRAFT") };
    if (path === "/img/images") {
      const sentNow = api.sent("POST", "/img/images").length;
      if (sentNow === 2) await second.closed;
      return { status: 201, json: { artifactId: `a${sentNow}` } };
    }
    if (path === "/img/queue") return { json: jobBody("img", "QUEUED") };
    if (path === "/img/outputs/out") return download;
    if (++polls === 1) return { json: jobBody("img", "RUNNING", { progress: 40 }) };
    await finish.closed;
    return { json: jobBody("img", "SUCCEEDED", { progress: 100, artifacts: [outputArtifact("out", "imagens.pdf")] }) };
  });
  await openPdfScreen(page, "/pdf/jpg-para-pdf");

  await input(page).setInputFiles(textUpload("nota.txt"));
  await expect(alert(page)).toContainText("Selecione imagens JPG, PNG ou WEBP válidas.");
  await input(page).setInputFiles(await Promise.all(Array.from({ length: 21 }, (_, i) => imageUpload(`x${i}.png`))));
  await expect(alert(page)).toContainText("Cabe mais 20 imagens. Você selecionou 21.");
  await alert(page).getByTitle("Fechar").click();
  await expect(alert(page)).toHaveCount(0);

  await input(page).setInputFiles([await imageUpload("primeira.png"), await imageUpload("segunda.png")]);
  await expect(page.locator('[data-testid="pdf-image-card"]')).toHaveCount(2);
  const handle = page.getByTitle("Mover imagem").first();
  await handle.focus();
  await page.keyboard.press("Space");
  await page.waitForTimeout(200);
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(200);
  await page.keyboard.press("Space");
  await expect(page.locator('[data-testid="pdf-image-card"] footer')).toHaveText(["segunda.png", "primeira.png"]);

  await page.getByRole("button", { name: "Ajustar à imagem" }).click();
  await page.getByRole("button", { name: "Otimizar para impressão" }).click();
  await expect(page.getByText(/DPI em A4/)).toHaveCount(0);
  await page.getByRole("button", { name: "A4", exact: true }).click();
  await expect(page.getByText(/DPI em A4/)).toBeVisible();
  await page.getByRole("button", { name: "Ajustar à imagem" }).click();
  await page.getByRole("slider").fill("40");
  await expect(page.getByText("Margem 40 pt")).toBeVisible();

  await create(page).click();
  const panel = page.locator('[data-testid="pdf-processing-panel"]');
  await expect(panel).toContainText("Enviando primeira.png");
  await expect(panel).toContainText("75%");
  await expect(page.getByRole("button", { name: "Criando PDF" })).toBeDisabled();
  await expect(page.getByRole("slider")).toBeDisabled();
  second.open();
  await expect(panel).toContainText("Montando páginas");
  await expect(panel).toContainText("40%");
  finish.open();
  await expect(page.getByText("PDF pronto", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Baixar novamente" })).toHaveAttribute("href", "/api/pdf/jobs/img/outputs/out");
  await expect.poll(() => downloads).toEqual(["/api/pdf/jobs/img/outputs/out"]);
  await expect(create(page)).toBeDisabled();

  expect(api.sent("POST", "")[0]?.body).toEqual({ operation: "JPG_TO_PDF", options: { imageMode: "PRINT", margin: 40, pageSize: "IMAGE" } });
  const uploads = api.sent("POST", "/img/images");
  expect(uploads.map(call => [call.headers["x-file-name"], call.headers["content-type"]])).toEqual([
    ["segunda.png", "image/png"],
    ["primeira.png", "image/png"],
  ]);
  expect(api.sent("POST", "/img/queue")).toHaveLength(1);
});

test("JPG para PDF: mostra a recusa do servidor, a falha de conexão e descarta o rascunho", async ({ page }) => {
  let attempt = 0;
  const api = await mockPdfApi(page, ({ method, path }) => {
    if (path === "" && method === "POST") {
      attempt += 1;
      if (attempt === 1) return { status: 429, json: { error: { message: "Limite de trabalhos abertos." } } };
      if (attempt === 2) return "offline";
      return { status: 201, json: jobBody(`j${attempt}`, "DRAFT") };
    }
    if (path === "/j3/images") return { status: 422, json: { error: { message: "Imagem recusada." } } };
    if (path === "/j4/images") return { status: 201, json: { artifactId: "a" } };
    if (path === "/j4/queue") return { status: 409, json: {} };
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/jpg-para-pdf");
  await input(page).setInputFiles(await imageUpload("foto.png"));
  await create(page).click();
  await expect(alert(page)).toContainText("Limite de trabalhos abertos.");
  await create(page).click();
  await expect(alert(page)).toContainText("Não foi possível criar o PDF.");
  await create(page).click();
  await expect(alert(page)).toContainText("Imagem recusada.");
  await create(page).click();
  await expect(alert(page)).toContainText("Não foi possível criar o PDF.");
  await expect.poll(() => api.sent("DELETE", /^\/j\d$/).map(call => call.path)).toEqual(["/j3", "/j4"]);
  await expect(create(page)).toBeEnabled();
});

test("JPG para PDF: limpar com o envio pendente descarta o rascunho e ignora a resposta", async ({ page }) => {
  const held = gate();
  const downloads = recordDownloads(page);
  const api = await mockPdfApi(page, async ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody("old", "DRAFT") };
    if (path === "/old/images") {
      await held.closed;
      return { status: 201, json: { artifactId: "a" } };
    }
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/jpg-para-pdf");
  await input(page).setInputFiles(await imageUpload("antiga.png"));
  await create(page).click();
  await expect.poll(() => api.sent("POST", "/old/images").length).toBe(1);
  await clearPdfWork(page);
  await expect.poll(() => api.sent("DELETE", "/old").length).toBe(1);
  held.open();
  await input(page).setInputFiles(await imageUpload("nova.png"));
  await page.waitForTimeout(500);
  await expect(page.locator('[data-testid="pdf-image-card"]')).toHaveCount(1);
  await expect(create(page)).toBeEnabled();
  await expect(alert(page)).toHaveCount(0);
  expect(api.sent("POST", "/old/queue")).toHaveLength(0);
  expect(downloads).toEqual([]);
});

test("JPG para PDF: ajustes e imagens ficam travados desde o clique em Criar PDF", async ({ page }) => {
  const held = gate();
  const api = await mockPdfApi(page, async ({ path }) => {
    if (path === "") await held.closed;
    return { status: 429, json: { error: { message: "Limite de trabalhos abertos." } } };
  });
  await openPdfScreen(page, "/pdf/jpg-para-pdf");
  await input(page).setInputFiles(await imageUpload("foto.png"));
  await create(page).click();
  await expect(page.getByRole("button", { name: "Criando PDF" })).toBeDisabled();
  await expect(page.locator('[data-testid="pdf-processing-panel"]')).toContainText("Preparando o envio das imagens");
  await expect(input(page)).toBeDisabled();
  await expect(page.getByRole("slider")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Ajustar à imagem" })).toBeDisabled();
  await expect(page.getByTitle("Remover foto.png")).toBeDisabled();
  held.open();
  await expect(alert(page)).toContainText("Limite de trabalhos abertos.");
  await expect(create(page)).toBeEnabled();
  await expect(page.getByRole("slider")).toBeEnabled();
  expect(api.sent("POST", "")).toHaveLength(1);
});
