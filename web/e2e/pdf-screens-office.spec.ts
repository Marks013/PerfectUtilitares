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

const docx = (name: string) => ({
  name,
  mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  buffer: Buffer.from(name),
});
const input = (page: Page) => page.locator('input[type="file"]');
const alert = (page: Page) => page.locator('[data-testid="pdf-workspace__error"]');
const convert = (page: Page) => page.locator('[data-testid="pdf-primary-action"]');
const panel = (page: Page) => page.locator('[data-testid="pdf-convert-progress"]');

test("Word para PDF: valida, envia, acompanha e baixa", async ({ page }) => {
  await reportHalfUpload(page);
  const downloads = recordDownloads(page);
  const upload = gate();
  const finish = gate();
  let polls = 0;
  const api = await mockPdfApi(page, async ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody("word", "DRAFT") };
    if (path === "/word/documents") {
      await upload.closed;
      return { status: 201, json: { artifactId: "in" } };
    }
    if (path === "/word/queue") return { json: jobBody("word", "QUEUED") };
    if (path === "/word/outputs/out") return download;
    polls += 1;
    if (polls === 1) return { json: jobBody("word", "DRAFT", { operation: "WORD_TO_PDF" }) };
    if (polls === 2) return { json: jobBody("word", "RUNNING", { operation: "WORD_TO_PDF", progress: 50 }) };
    await finish.closed;
    return {
      json: jobBody("word", "SUCCEEDED", {
        operation: "WORD_TO_PDF",
        progress: 100,
        artifacts: [outputArtifact("out", "carta.pdf", { metadata: { officeExport: { imagePages: [2] } } })],
      }),
    };
  });
  await openPdfScreen(page, "/pdf/word-para-pdf");

  await expect(convert(page)).toBeDisabled();
  await input(page).setInputFiles(textUpload("nota.txt"));
  await expect(alert(page)).toHaveText("Selecione arquivos .docx válidos.");
  await input(page).setInputFiles(docx("carta.docx"));
  await expect(alert(page)).toHaveCount(0);
  await expect(page.getByText("1 arquivo para converter")).toBeVisible();
  await convert(page).click();
  await expect(panel(page)).toContainText("Enviando carta.docx");
  await expect(panel(page)).toContainText("23%");
  await expect(convert(page)).toBeDisabled();
  await expect(page.getByTitle("Remover arquivo")).toBeDisabled();
  upload.open();
  await expect(panel(page)).toContainText("Convertendo arquivos", { timeout: 15_000 });
  await expect(panel(page)).toContainText("74%");
  await expect(page).toHaveURL(/[?&]job=word/);
  finish.open();
  await expect(page.getByText("Arquivos prontos")).toBeVisible({ timeout: 15_000 });
  await expect(panel(page)).toContainText("Conversão concluída");
  await expect(page.getByText("carta.pdf: página 2")).toBeVisible();
  await expect.poll(() => downloads).toEqual(["/api/pdf/jobs/word/outputs/out"]);
  await page.getByRole("button", { name: /^carta\.pdf/ }).click();
  await expect.poll(() => downloads.length).toBe(2);
  await expect(convert(page)).toBeDisabled();
  await page.getByRole("button", { name: "Nova conversão" }).click();
  await expect(page).not.toHaveURL(/[?&]job=/);
  await expect(page.getByText("carta.docx")).toHaveCount(0);

  expect(api.sent("POST", "")[0]?.body).toEqual({ operation: "WORD_TO_PDF" });
  expect(api.sent("POST", "/word/documents")[0]?.headers).toMatchObject({
    "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "x-file-name": "carta.docx",
  });
  expect(api.sent("POST", "/word/queue")).toHaveLength(1);
});

test("PDF para Word: mostra a recusa, a falha de conexão e retoma o acompanhamento", async ({ page }) => {
  const downloads = recordDownloads(page);
  let attempt = 0;
  let allowed = false;
  const api = await mockPdfApi(page, ({ method, path }) => {
    if (path === "" && method === "POST") {
      attempt += 1;
      if (attempt === 1) return { status: 429, json: { error: { message: "Limite de trabalhos abertos." } } };
      if (attempt === 2) return "offline";
      return { status: 201, json: jobBody(`j${attempt}`, "DRAFT") };
    }
    if (path === "/j3/files") return { status: 422, json: { error: { message: "PDF recusado." } } };
    if (path === "/j4/files") return { status: 201, json: { artifactId: "a" } };
    if (path === "/j4/outputs/out") return download;
    if (path === "/j4" && method === "GET") {
      if (!allowed) return { status: 401, json: {} };
      return { json: jobBody("j4", "SUCCEEDED", { operation: "PDF_TO_WORD", artifacts: [outputArtifact("out", "a.docx")] }) };
    }
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/para-word");
  await input(page).setInputFiles(await pdfUpload("contrato.pdf"));
  await convert(page).click();
  await expect(alert(page)).toHaveText("Limite de trabalhos abertos.");
  await convert(page).click();
  await expect(alert(page)).toHaveText("A conversão não foi concluída. Confira se o documento abre normalmente e tente novamente.");
  await convert(page).click();
  await expect(alert(page)).toHaveText("PDF recusado.");
  await convert(page).click();
  await expect(alert(page)).toContainText("Não foi possível consultar este processamento. Confira sua sessão e seu acesso.");
  await expect(alert(page)).toContainText("O processamento original pode continuar no servidor.");
  await expect(convert(page)).toHaveText("Retomar acompanhamento");
  await expect.poll(() => api.sent("DELETE", /^\/j\d$/).map(call => call.path)).toEqual(["/j3"]);
  allowed = true;
  await convert(page).click();
  await expect(page.getByText("Arquivos prontos")).toBeVisible();
  await expect.poll(() => downloads).toEqual(["/api/pdf/jobs/j4/outputs/out"]);
  expect(api.sent("POST", "")).toHaveLength(4);
});

test("Office: retoma o trabalho do endereço sem baixar e recusa o de outra ferramenta", async ({ page }) => {
  const downloads = recordDownloads(page);
  let queued = false;
  const api = await mockPdfApi(page, ({ path }) => {
    if (path === "/back/queue") {
      queued = true;
      return { json: jobBody("back", "QUEUED") };
    }
    if (path === "/back") {
      if (!queued) return { json: jobBody("back", "DRAFT", { operation: "EXCEL_TO_PDF" }) };
      return {
        json: jobBody("back", "SUCCEEDED", { operation: "EXCEL_TO_PDF", artifacts: [outputArtifact("um", "um.pdf"), outputArtifact("dois", "dois.pdf")] }),
      };
    }
    return { json: jobBody("other", "RUNNING", { operation: "PDF_TO_WORD" }) };
  });
  await page.goto("/pdf/excel-para-pdf?job=back");
  await expect(page.getByText("Arquivos prontos")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Baixar ZIP" })).toBeVisible();
  expect(api.sent("POST", "/back/queue")).toHaveLength(1);
  expect(downloads).toEqual([]);
  await page.goto("/pdf/excel-para-pdf?job=other");
  await expect(alert(page)).toHaveText("Esta conversão pertence a outra ferramenta. Inicie uma conversão nesta página.");
  await expect(page).not.toHaveURL(/[?&]job=/);
  await expect(page.getByRole("button", { name: "Nova conversão" })).toBeVisible();
});

test("Office: limpar com o envio pendente descarta o rascunho e ignora a resposta", async ({ page }) => {
  const held = gate();
  const api = await mockPdfApi(page, async ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody("old", "DRAFT") };
    if (path === "/old/documents") {
      await held.closed;
      return { status: 201, json: { artifactId: "a" } };
    }
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/word-para-pdf");
  await input(page).setInputFiles(docx("antiga.docx"));
  await convert(page).click();
  await expect.poll(() => api.sent("POST", "/old/documents").length).toBe(1);
  await clearPdfWork(page);
  await expect.poll(() => api.sent("DELETE", "/old").length).toBe(1);
  held.open();
  await input(page).setInputFiles(docx("nova.docx"));
  await page.waitForTimeout(500);
  await expect(panel(page)).toHaveCount(0);
  await expect(alert(page)).toHaveCount(0);
  await expect(convert(page)).toBeEnabled();
  await expect(page).not.toHaveURL(/[?&]job=/);
});
