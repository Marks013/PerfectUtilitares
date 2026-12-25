import { expect, test, type Page } from "./fixtures";
import {
  clearPdfWork,
  download,
  gate,
  jobBody,
  mockPdfApi,
  openPdfScreen,
  outputArtifact,
  type PdfCall,
  pdfUpload,
  recordDownloads,
  reportHalfUpload,
  textUpload,
} from "./pdf-screens-support";

const input = (page: Page) => page.getByLabel("Selecionar um arquivo PDF");
const overlay = (page: Page) => page.locator('[data-testid="pdf-editor-canvas__overlay"]');
const save = (page: Page) => page.getByRole("button", { name: "Salvar PDF", exact: true });
const state = (page: Page) => page.locator('[data-testid="pdf-save-state"]');
const alert = (page: Page) => page.locator('[data-testid="pdf-workspace__error"]');
const ready = (page: Page) => expect(page.locator('[data-testid="pdf-editor-canvas"][data-preview="ready"]')).toBeVisible({ timeout: 30_000 });

/** A draft that keeps what is saved, like the server does. */
function draft(id: string) {
  let options: unknown;
  return ({ method, body }: PdfCall) => {
    if (method === "PATCH") options = body;
    return { json: jobBody(id, "DRAFT", { operation: "EDIT", options }) };
  };
}

async function drag(page: Page, from: number, to: number) {
  const box = await overlay(page).boundingBox();
  if (!box) throw new Error("Página sem área");
  await page.mouse.move(box.x + from, box.y + from);
  await page.mouse.down();
  await page.mouse.move(box.x + to, box.y + to, { steps: 4 });
  await page.mouse.up();
}

test("Editor: valida o arquivo, envia, salva os elementos, conclui e baixa", async ({ page }) => {
  await reportHalfUpload(page);
  const downloads = recordDownloads(page);
  const upload = gate();
  const finish = gate();
  let queued = false;
  const keep = draft("edit");
  const api = await mockPdfApi(page, async call => {
    if (call.path === "" && call.method === "POST") return { status: 201, json: jobBody("edit", "DRAFT") };
    if (call.path === "/edit/files") {
      await upload.closed;
      return { status: 201, json: { artifactId: "in" } };
    }
    if (call.path === "/edit/queue") {
      queued = true;
      return { json: jobBody("edit", "RUNNING", { progress: 30 }) };
    }
    if (call.path === "/edit/outputs/out") return download;
    if (!queued) return keep(call);
    await finish.closed;
    return { json: jobBody("edit", "SUCCEEDED", { progress: 100, artifacts: [outputArtifact("out", "editado.pdf")] }) };
  });
  await openPdfScreen(page, "/pdf/editar");

  await input(page).setInputFiles(textUpload("nota.txt"));
  await expect(alert(page)).toHaveText("Selecione um arquivo PDF válido.");
  await input(page).setInputFiles(await pdfUpload("contrato.pdf", 2));
  await expect(page.getByText("Enviando PDF")).toBeVisible();
  await expect(page.locator('[data-testid="pdf-editor-dropzone"] small')).toHaveText("50%");
  await expect(alert(page)).toHaveCount(0);
  upload.open();
  await ready(page);
  await expect(page.locator('[data-testid="pdf-editor-pages__title"]')).toContainText("2 páginas");
  await expect(state(page)).toHaveText("Alterações salvas");

  await page.locator('[data-testid="pdf-editor-properties"] input[type="color"]').fill("#ff0000");
  await page.getByRole("textbox", { name: "Texto" }).fill("  Aprovado  ");
  await page.getByRole("slider", { name: /Tamanho/ }).fill("24");
  await overlay(page).click({ position: { x: 40, y: 40 } });
  await page.getByRole("button", { name: "Desenhar", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Texto" })).toHaveCount(0);
  await page.getByRole("slider", { name: /Espessura/ }).fill("5");
  await page.getByRole("slider", { name: /Opacidade/ }).fill("0.8");
  await drag(page, 60, 120);
  await page.getByRole("button", { name: "Retângulo", exact: true }).click();
  await drag(page, 130, 180);
  await expect(page.getByText("3 elementos no documento")).toBeVisible();
  await page.getByTitle("Desfazer").click();
  await expect(page.getByText("2 elementos no documento")).toBeVisible();
  await page.getByTitle("Refazer").click();
  await expect(page.getByText("3 elementos no documento")).toBeVisible();
  await expect(page.getByTitle("Refazer")).toBeDisabled();
  await page.getByRole("button", { name: "Texto", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Texto" })).toHaveValue("  Aprovado  ");
  await expect(page.getByRole("slider", { name: /Tamanho/ })).toHaveValue("24");
  await expect(state(page)).toHaveText("Alterações salvas");
  // One write per change: an idle editor does not keep saving.
  await page.waitForTimeout(1200);
  const writes = api.sent("PATCH", "/edit").length;
  await page.waitForTimeout(1200);
  expect(api.sent("PATCH", "/edit")).toHaveLength(writes);

  await save(page).click();
  await expect(page.getByText("Aplicando suas alterações")).toBeVisible();
  await expect(save(page)).toBeDisabled();
  finish.open();
  await expect(page.getByText("PDF pronto para download")).toBeVisible();
  await expect.poll(() => downloads).toEqual(["/api/pdf/jobs/edit/outputs/out"]);
  await page.getByRole("button", { name: "Baixar novamente" }).click();
  await expect.poll(() => downloads.length).toBe(2);

  expect(api.sent("POST", "")[0]?.body).toEqual({ operation: "EDIT" });
  const saved = api.sent("PATCH", "/edit").at(-1)?.body as { annotations: unknown[]; manifest: unknown };
  const pageId = expect.any(String);
  expect(saved.manifest).toEqual({
    version: 1,
    pages: [1, 2].map(sourcePage => ({ id: pageId, artifactId: "in", sourcePage, rotation: 0 })),
  });
  const point = { x: expect.any(Number), y: expect.any(Number) };
  expect(saved.annotations).toEqual([
    { id: pageId, pageId, type: "TEXT", color: "#ff0000", fontSize: 24, text: "Aprovado", ...point },
    { id: pageId, pageId, type: "DRAW", color: "#ff0000", opacity: 0.8, width: 5, points: expect.any(Array) },
    { id: pageId, pageId, type: "RECTANGLE", color: "#ff0000", opacity: 0.8, width: point.x, height: point.y, ...point },
  ]);
  expect(api.sent("POST", "/edit/queue")).toHaveLength(1);
});

test("Editor: mostra a recusa do servidor, a falha de conexão e descarta o rascunho", async ({ page }) => {
  let attempt = 0;
  const api = await mockPdfApi(page, ({ method, path }) => {
    if (path === "" && method === "POST") {
      attempt += 1;
      if (attempt === 1) return { status: 429, json: { error: { message: "Limite de trabalhos abertos." } } };
      if (attempt === 2) return "offline";
      return { status: 201, json: jobBody("j3", "DRAFT") };
    }
    if (path === "/j3/files") return { status: 422, json: { error: { message: "PDF recusado." } } };
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/editar");
  const file = await pdfUpload("contrato.pdf");
  await input(page).setInputFiles(file);
  await expect(alert(page)).toHaveText("Limite de trabalhos abertos.");
  await input(page).setInputFiles(file);
  await expect(alert(page)).toHaveText("Não foi possível abrir o arquivo selecionado.");
  await input(page).setInputFiles(file);
  await expect(alert(page)).toHaveText("PDF recusado.");
  await expect.poll(() => api.sent("DELETE", "/j3").length).toBe(1);
  await expect(page.getByText("Solte um PDF aqui")).toBeVisible();
});

test("Anotar: reabre o rascunho salvo e recusa um trabalho expirado", async ({ page }) => {
  const source = await pdfUpload("salvo.pdf");
  const annotation = { id: "a1", pageId: "p1", type: "TEXT", color: "#000000", fontSize: 18, text: "Guardado", x: 0.1, y: 0.1 };
  const held = gate();
  await mockPdfApi(page, async ({ path }) => {
    if (path === "/kept/inputs/in") return { contentType: "application/pdf", body: source.buffer };
    if (path === "/gone") return { json: jobBody("gone", "EXPIRED", { operation: "ANNOTATE" }) };
    await held.closed;
    return {
      json: jobBody("kept", "DRAFT", {
        operation: "ANNOTATE",
        artifacts: [{ id: "in", kind: "INPUT", originalName: "salvo.pdf" }],
        options: { annotations: [annotation], manifest: { version: 1, pages: [{ id: "p1", artifactId: "in", sourcePage: 1, rotation: 0 }] } },
      }),
    };
  });
  await page.goto("/pdf/anotar?job=kept");
  await expect(page.getByText("Reabrindo edição")).toBeVisible({ timeout: 30_000 });
  await expect(input(page)).toBeDisabled();
  held.open();
  await ready(page);
  await expect(page.locator('[data-testid="pdf-editor-annotation--text"]')).toHaveText("Guardado");
  await expect(page.locator('[data-testid="pdf-editor-pages__title"]')).toContainText("salvo.pdf");
  await expect(state(page)).toHaveText("Alterações salvas");
  await expect(page.getByRole("button", { name: "Destacar", exact: true })).toHaveAttribute("data-active", "true");
  await page.goto("/pdf/anotar?job=gone");
  await expect(alert(page)).toHaveText("Esta edição expirou. Abra o PDF novamente para continuar.");
});

test("Editor: limpar com o envio pendente descarta o rascunho e ignora a resposta", async ({ page }) => {
  const held = gate();
  const api = await mockPdfApi(page, async ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody("old", "DRAFT") };
    if (path === "/old/files") {
      await held.closed;
      return { status: 201, json: { artifactId: "a" } };
    }
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/editar");
  await input(page).setInputFiles(await pdfUpload("antigo.pdf"));
  await expect.poll(() => api.sent("POST", "/old/files").length).toBe(1);
  await clearPdfWork(page);
  await expect.poll(() => api.sent("DELETE", "/old").length).toBe(1);
  held.open();
  await page.waitForTimeout(500);
  await expect(page.getByText("Solte um PDF aqui")).toBeVisible();
  await expect(alert(page)).toHaveCount(0);
});

test("Editor: continua salvando depois que a consulta antes de concluir falha", async ({ page }) => {
  let offline = false;
  const keep = draft("edit");
  const api = await mockPdfApi(page, call => {
    if (call.path === "" && call.method === "POST") return { status: 201, json: jobBody("edit", "DRAFT") };
    if (call.path === "/edit/files") return { status: 201, json: { artifactId: "in" } };
    if (call.method === "GET" && offline) {
      offline = false;
      return "offline";
    }
    return keep(call);
  });
  await openPdfScreen(page, "/pdf/editar");
  await input(page).setInputFiles(await pdfUpload("contrato.pdf"));
  await ready(page);
  await expect(state(page)).toHaveText("Alterações salvas");
  offline = true;
  await save(page).click();
  await expect(alert(page)).toHaveText("Não foi possível confirmar o processamento. Tente novamente para consultar o mesmo trabalho.");
  await overlay(page).click({ position: { x: 40, y: 40 } });
  await expect.poll(() => (api.sent("PATCH", "/edit").at(-1)?.body as { annotations: unknown[] }).annotations.length).toBe(1);
  expect(api.sent("POST", "/edit/queue")).toHaveLength(0);
});

test("Editor: ao soltar dois PDFs, abre o primeiro e explica por que o outro ficou de fora", async ({ page }) => {
  const keep = draft("edit");
  const api = await mockPdfApi(page, call => {
    if (call.path === "" && call.method === "POST") return { status: 201, json: jobBody("edit", "DRAFT") };
    if (call.path === "/edit/files") return { status: 201, json: { artifactId: "in" } };
    return keep(call);
  });
  await openPdfScreen(page, "/pdf/editar");
  const files = [await pdfUpload("primeiro.pdf"), await pdfUpload("segundo.pdf")];
  const dataTransfer = await page.evaluateHandle(
    items => {
      const transfer = new DataTransfer();
      for (const item of items) transfer.items.add(new File([Uint8Array.from(item.bytes)], item.name, { type: "application/pdf" }));
      return transfer;
    },
    files.map(file => ({ name: file.name, bytes: [...file.buffer] })),
  );
  await page.locator('[data-testid="pdf-editor-dropzone"]').dispatchEvent("drop", { dataTransfer });
  await expect(alert(page)).toHaveText("Abra um PDF por vez. Só o primeiro foi aberto.");
  await ready(page);
  await expect(page.locator('[data-testid="pdf-editor-pages__title"]')).toContainText("primeiro.pdf");
  expect(api.sent("POST", "/edit/files").map(call => call.headers["x-file-name"])).toEqual(["primeiro.pdf"]);
});
