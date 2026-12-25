import { expect, test, type Page } from "./fixtures";
import {
  clearPdfWork,
  download,
  gate,
  jobBody,
  mockPdfApi,
  openPdfScreen,
  outputArtifact,
  pdfUpload,
  recordDownloads,
  reportHalfUpload,
  textUpload,
} from "./pdf-screens-support";

const input = (page: Page) => page.getByLabel("Selecionar arquivos PDF");
const submit = (page: Page) => page.locator('[data-testid="pdf-compress-files"] [data-testid="pdf-primary-button"]');
const alert = (page: Page) => page.locator('[data-testid="pdf-compression-workspace"]').getByRole("alert");
const compressed = (id: string, outcome: "COMPRESSED" | "UNCHANGED") =>
  outputArtifact(id, `${id}.pdf`, {
    sizeBytes: "1024",
    metadata: { compression: { outcome, sourceSizeBytes: "2048" } },
  });

test("Comprimir: valida, envia os ajustes escolhidos, mostra o avanço e baixa o resultado", async ({ page }) => {
  await reportHalfUpload(page);
  const downloads = recordDownloads(page);
  const upload = gate();
  const finish = gate();
  let polls = 0;
  const api = await mockPdfApi(page, async ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody("cmp", "DRAFT") };
    if (path === "/cmp/files") {
      await upload.closed;
      return { status: 201, json: { artifactId: "in" } };
    }
    if (path === "/cmp/queue") return { json: jobBody("cmp", "QUEUED", { progress: 5 }) };
    if (path === "/cmp/outputs/result") return download;
    if (++polls === 1) return { json: jobBody("cmp", "RUNNING", { progress: 60 }) };
    await finish.closed;
    return { json: jobBody("cmp", "SUCCEEDED", { progress: 100, artifacts: [compressed("result", "COMPRESSED")] }) };
  });
  await openPdfScreen(page, "/pdf/comprimir");

  await input(page).setInputFiles(textUpload("nota.txt"));
  await expect(alert(page)).toContainText("Selecione somente arquivos PDF válidos.");
  await input(page).setInputFiles(await pdfUpload("relatorio.pdf"));
  await expect(submit(page)).toBeEnabled({ timeout: 30_000 });
  await input(page).setInputFiles(await Promise.all(Array.from({ length: 21 }, (_, i) => pdfUpload(`x${i}.pdf`))));
  await expect(alert(page)).toContainText("Comprima até 20 PDFs por vez.");
  await expect(page.locator('[data-testid="pdf-compress-file-row"]')).toHaveCount(1);
  await alert(page).getByRole("button", { name: "Fechar erro" }).click();
  await expect(page.locator('[data-testid="pdf-compress-settings__status"]')).toHaveText("Automático");
  await page.getByText("Equilibrado", { exact: true }).click();
  await page.locator('[data-testid="pdf-compression-advanced"] > summary').click();
  await page.getByText("Preto e branco", { exact: true }).click();
  await page.getByRole("combobox").selectOption("96");
  await page.getByRole("slider", { name: /Corte do preto/ }).fill("128");
  await expect(page.locator('[data-testid="pdf-compress-settings__status"]')).toHaveText("Personalizado");
  await expect(page.locator('[data-testid="pdf-compression-summary"]')).toContainText("Imagens: alvo de 96 DPI. Tratamento solicitado: Preto e branco.");

  await submit(page).click();
  const bar = page.getByRole("progressbar");
  await expect(bar).toHaveAttribute("aria-valuenow", "50");
  await expect(bar).toHaveAttribute("aria-label", "Enviando relatorio.pdf");
  await expect(submit(page)).toBeDisabled();
  upload.open();
  await expect(bar).toHaveAttribute("aria-label", "Analisando e compactando os arquivos");
  await expect(bar).toHaveAttribute("aria-valuenow", "60");
  finish.open();
  await expect(page.getByRole("heading", { name: "Compactação concluída com sucesso" })).toBeVisible();
  await expect(page.locator('[data-testid="pdf-output-panel"]')).toContainText("50% menor");
  await expect(submit(page)).toHaveText("Comprimir novamente");
  await expect.poll(() => downloads).toEqual(["/api/pdf/jobs/cmp/outputs/result"]);

  expect(api.sent("POST", "")[0]?.body).toEqual({
    operation: "COMPRESS",
    options: {
      quality: "CUSTOM",
      method: "AUTO",
      dpi: 96,
      colorMode: "MONOCHROME",
      imageQuality: 72,
      monochromeThreshold: 128,
      userOverrides: { method: false, dpi: true, colorMode: true, imageQuality: false, monochromeThreshold: true },
      preserveTextLayer: true,
      allowSemanticLoss: false,
    },
  });
  expect(api.sent("POST", "/cmp/files")[0]?.headers["x-file-name"]).toBe("relatorio.pdf");

  // A changed setting discards the finished result.
  await page.getByText("Impressão", { exact: true }).click();
  await expect(page.locator('[data-testid="pdf-output-panel"]')).toHaveCount(0);
  await expect(submit(page)).toHaveText("Comprimir arquivos");
});

test("Comprimir: mostra a recusa do servidor, a falha de conexão e descarta o rascunho", async ({ page }) => {
  let attempt = 0;
  const api = await mockPdfApi(page, ({ method, path }) => {
    if (path === "" && method === "POST") {
      attempt += 1;
      if (attempt === 1) return { status: 429, json: { error: { message: "Limite de trabalhos abertos." } } };
      if (attempt === 2) return "offline";
      return { status: 201, json: jobBody(`j${attempt}`, "DRAFT") };
    }
    if (path === "/j3/files") return { status: 422, json: { error: { message: "PDF recusado." } } };
    if (path === "/j4/files") return { status: 201, json: { artifactId: "a" } };
    if (path === "/j4/queue") return "offline";
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/comprimir");
  await input(page).setInputFiles(await pdfUpload("relatorio.pdf"));
  await expect(submit(page)).toBeEnabled({ timeout: 30_000 });
  await submit(page).click();
  await expect(alert(page)).toContainText("Limite de trabalhos abertos.");
  await submit(page).click();
  await expect(alert(page)).toContainText("Não foi possível comprimir os PDFs.");
  await submit(page).click();
  await expect(alert(page)).toContainText("PDF recusado.");
  await submit(page).click();
  await expect(alert(page)).toContainText("Não foi possível comprimir os PDFs.");
  await expect.poll(() => api.sent("DELETE", /^\/j\d$/).map(call => call.path)).toEqual(["/j3", "/j4"]);
});

test("Comprimir: avisa a falha do processamento, mantém originais sem baixar e oferece ZIP", async ({ page }) => {
  const downloads = recordDownloads(page);
  let attempt = 0;
  await mockPdfApi(page, ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody(`j${++attempt}`, "DRAFT") };
    if (path.endsWith("/files")) return { status: 201, json: { artifactId: crypto.randomUUID() } };
    if (path.endsWith("/queue")) return { json: jobBody(`j${attempt}`, "QUEUED") };
    if (path === "/j1") return { json: jobBody("j1", "FAILED", { errorMessage: "O PDF está corrompido." }) };
    return { json: jobBody("j2", "SUCCEEDED", { artifacts: [compressed("um", "UNCHANGED"), compressed("dois", "UNCHANGED")] }) };
  });
  await openPdfScreen(page, "/pdf/comprimir");
  await input(page).setInputFiles([await pdfUpload("um.pdf"), await pdfUpload("dois.pdf", 2)]);
  await expect(submit(page)).toBeEnabled({ timeout: 30_000 });
  await submit(page).click();
  await expect(alert(page)).toContainText("O PDF está corrompido.");
  await submit(page).click();
  await expect(page.getByRole("heading", { name: "Nenhuma redução segura foi obtida" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Baixar todos em ZIP" })).toHaveAttribute("href", "/api/pdf/jobs/j2/outputs/zip");
  await expect(alert(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Remover um.pdf" }).click();
  await expect(page.locator('[data-testid="pdf-output-panel"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="pdf-compress-file-row"]')).toHaveCount(1);
  expect(downloads).toEqual([]);
});

test("Comprimir: limpar com o envio pendente descarta o rascunho e ignora a resposta", async ({ page }) => {
  const held = gate();
  const downloads = recordDownloads(page);
  const api = await mockPdfApi(page, async ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody("old", "DRAFT") };
    if (path === "/old/files") {
      await held.closed;
      return { status: 201, json: { artifactId: "a" } };
    }
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/comprimir");
  await input(page).setInputFiles(await pdfUpload("antigo.pdf"));
  await expect(submit(page)).toBeEnabled({ timeout: 30_000 });
  await submit(page).click();
  await expect.poll(() => api.sent("POST", "/old/files").length).toBe(1);
  await clearPdfWork(page);
  await expect.poll(() => api.sent("DELETE", "/old").length).toBe(1);
  held.open();
  await input(page).setInputFiles(await pdfUpload("novo.pdf"));
  await expect(submit(page)).toBeEnabled({ timeout: 30_000 });
  await page.waitForTimeout(500);
  await expect(page.locator('[data-testid="pdf-processing-panel"]')).toHaveCount(0);
  await expect(alert(page)).toHaveCount(0);
  expect(api.sent("POST", "/old/queue")).toHaveLength(0);
  expect(downloads).toEqual([]);
});

test("Comprimir: um envio que cai encerra o lote, e a nova tentativa mantém o ajuste", async ({ page }) => {
  const siblings = gate();
  let jobs = 0;
  const api = await mockPdfApi(page, async ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody(`j${++jobs}`, "DRAFT") };
    if (path === "/j1/files") {
      if (api.sent("POST", "/j1/files").length === 1) return "offline";
      await siblings.closed;
      return { status: 201, json: { artifactId: crypto.randomUUID() } };
    }
    if (path === "/j2/files") return { status: 201, json: { artifactId: crypto.randomUUID() } };
    if (path === "/j2/queue") return { json: jobBody("j2", "QUEUED") };
    if (path === "/j2") return { json: jobBody("j2", "SUCCEEDED", { artifacts: [compressed("um", "UNCHANGED")] }) };
    return { json: jobBody("j1", "DRAFT") };
  });
  await openPdfScreen(page, "/pdf/comprimir");
  await input(page).setInputFiles(await Promise.all([1, 2, 3, 4].map(n => pdfUpload(`documento-${n}.pdf`))));
  await expect(submit(page)).toBeEnabled({ timeout: 30_000 });
  await submit(page).click();
  await expect(alert(page)).toContainText("A conexão foi interrompida ao enviar");
  siblings.open();
  await expect(submit(page)).toBeEnabled();
  await page.waitForTimeout(500);
  await expect(page.locator('[data-testid="pdf-processing-panel"]')).toHaveCount(0);
  expect(api.sent("POST", "/j1/files")).toHaveLength(3);
  expect(api.sent("POST", "/j1/queue")).toHaveLength(0);
  await expect.poll(() => api.sent("DELETE", "/j1").length).toBe(1);

  await page.locator('[data-testid="pdf-compression-advanced"] > summary').click();
  await page.getByRole("combobox").selectOption("96");
  await submit(page).click();
  await expect(page.getByRole("heading", { name: "Nenhuma redução segura foi obtida" })).toBeVisible();
  expect(api.sent("POST", "")[1]?.body).toMatchObject({ options: { quality: "AUTOMATIC", dpi: 96, userOverrides: { dpi: true } } });
  expect(api.sent("POST", "/j2/files")).toHaveLength(4);

  // A refused drop keeps the finished result.
  await input(page).setInputFiles(textUpload("nota.txt"));
  await expect(alert(page)).toContainText("Selecione somente arquivos PDF válidos.");
  await expect(page.locator('[data-testid="pdf-output-panel"]')).toBeVisible();
});

test("Comprimir: sem a pré-análise no navegador, começa pelo perfil equilibrado", async ({ page }) => {
  await openPdfScreen(page, "/pdf/comprimir");
  await input(page).setInputFiles({ name: "ilegivel.pdf", mimeType: "application/pdf", buffer: Buffer.from("nada") });
  await expect(submit(page)).toBeEnabled({ timeout: 30_000 });
  await expect(page.locator('[data-testid="pdf-compress-settings__status"]')).toHaveText("Equilibrado");
  await expect(page.locator('[data-testid="pdf-alert"]').first()).toContainText(
    "1 arquivo(s) não puderam ser pré-analisados no navegador. A análise final será feita no servidor.",
  );
});

test("Comprimir: retirar o arquivo ilegível também retira o aviso sobre ele", async ({ page }) => {
  await openPdfScreen(page, "/pdf/comprimir");
  await input(page).setInputFiles({ name: "ilegivel.pdf", mimeType: "application/pdf", buffer: Buffer.from("nada") });
  await expect(page.locator('[data-testid="pdf-alert"]')).toContainText("1 arquivo(s) não puderam ser pré-analisados");
  await page.getByRole("button", { name: "Remover ilegivel.pdf" }).click();
  await expect(page.locator('[data-testid="pdf-alert"]')).toHaveCount(0);
});
