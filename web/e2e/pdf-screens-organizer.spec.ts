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

const input = (page: Page) => page.getByLabel("Selecionar arquivos PDF");
const cards = (page: Page) => page.locator('[data-testid="pdf-page-card"]');
const footer = (page: Page) => page.locator('[data-testid="pdf-workspace__status"]');
const alert = (page: Page) => page.locator('[data-testid="pdf-workspace"]').getByRole("alert");

function draft(id: string, operation = "ORGANIZE") {
  let options: unknown;
  return ({ method, body }: PdfCall) => {
    if (method === "PATCH") options = body;
    return { json: jobBody(id, "DRAFT", { operation, options }) };
  };
}

test("PDF para JPG: valida, envia, salva a ordem e a qualidade, conclui e baixa o ZIP", async ({ page }) => {
  await reportHalfUpload(page);
  const downloads = recordDownloads(page);
  const upload = gate();
  const finish = gate();
  let queued = false;
  const keep = draft("org", "PDF_TO_JPG");
  const api = await mockPdfApi(page, async call => {
    if (call.path === "" && call.method === "POST") return { status: 201, json: jobBody("org", "DRAFT") };
    if (call.path === "/org/files") {
      await upload.closed;
      return { status: 201, json: { artifactId: "in" } };
    }
    if (call.path === "/org/queue") {
      queued = true;
      return { json: jobBody("org", "RUNNING", { progress: 30 }) };
    }
    if (call.path === "/org/outputs/zip") return download;
    if (!queued) return keep(call);
    await finish.closed;
    return {
      json: jobBody("org", "SUCCEEDED", {
        progress: 100,
        artifacts: [outputArtifact("um", "pagina-1.jpg"), outputArtifact("dois", "pagina-2.jpg")],
      }),
    };
  });
  await openPdfScreen(page, "/pdf/para-jpg");

  await input(page).setInputFiles(textUpload("nota.txt"));
  await expect(alert(page)).toContainText("Selecione arquivos PDF válidos.");
  await input(page).setInputFiles(await pdfUpload("album.pdf", 3));
  const status = page.locator('[data-testid="pdf-organizer__upload"]');
  await expect(status).toContainText("album.pdf");
  await expect(status).toContainText("50%");
  await expect(page.getByRole("button", { name: "Converter para JPG" })).toBeDisabled();
  upload.open();
  await expect(cards(page)).toHaveCount(3);
  await expect(footer(page)).toHaveText("Alterações salvas");
  await expect(alert(page)).toHaveCount(0);

  await page.getByRole("combobox", { name: "Resolução JPG" }).selectOption("300");
  await page.getByRole("slider", { name: /Qualidade JPG/ }).fill("75");
  await page.getByRole("button", { name: "Ações da página 3" }).click();
  await page.getByRole("button", { name: "Mover para posição" }).click();
  const position = page.getByRole("spinbutton", { name: "Posição (1 a 3)" });
  await expect(position).toBeFocused();
  await position.fill("9");
  await page.getByRole("button", { name: "Mover", exact: true }).click();
  await expect(position).toBeVisible();
  await position.fill("1");
  await position.press("Enter");
  await expect(cards(page).first()).toContainText("Original: 3");
  await page.getByRole("button", { name: "Selecionar página 2: album.pdf" }).click();
  await page.getByRole("button", { name: "Girar", exact: true }).click();
  await page.getByRole("button", { name: "Duplicar", exact: true }).click();
  await expect(cards(page)).toHaveCount(4);
  await expect(footer(page)).toHaveText("Alterações salvas");

  const saved = () => api.sent("PATCH", "/org").at(-1)?.body as { jpg: unknown; manifest: { pages: Array<Record<string, unknown>> } };
  await expect
    .poll(() => saved().manifest.pages.map(item => [item.sourcePage, item.rotation]))
    .toEqual([
      [3, 0],
      [1, 90],
      [1, 90],
      [2, 0],
    ]);
  expect(saved().jpg).toEqual({ dpi: 300, quality: 75 });
  expect(saved().manifest.pages[0]).toEqual({ id: expect.any(String), artifactId: "in", sourcePage: 3, rotation: 0 });

  await page.getByRole("button", { name: "Converter para JPG" }).click();
  await expect(page.getByRole("progressbar", { name: "Progresso do PDF" })).toHaveAttribute("aria-valuenow", "30");
  await expect(page.locator('[data-testid="pdf-organizer__finish"]')).toHaveText("Processando 30%");
  await expect(input(page)).toBeDisabled();
  finish.open();
  await expect(page.getByText("2 imagens prontas")).toBeVisible();
  await expect(page.locator('[data-testid="pdf-organizer__finish"]')).toHaveText("Concluído");
  await expect.poll(() => downloads).toEqual(["/api/pdf/jobs/org/outputs/zip"]);
  await expect(page.getByRole("link", { name: "pagina-1.jpg" })).toHaveAttribute("href", "/api/pdf/jobs/org/outputs/um");
  expect(api.sent("POST", "")[0]?.body).toEqual({ operation: "PDF_TO_JPG" });
  expect(api.sent("POST", "/org/files")[0]?.headers["x-file-name"]).toBe("album.pdf");
});

test("Organizar: mostra a recusa, a falha de conexão, a falha do processamento e refaz o salvamento", async ({ page }) => {
  let attempt = 0;
  let saves = 0;
  let queued = false;
  const keep = draft("j3");
  const api = await mockPdfApi(page, call => {
    if (call.path === "" && call.method === "POST") {
      attempt += 1;
      if (attempt === 1) return { status: 429, json: { error: { message: "Limite de trabalhos abertos." } } };
      if (attempt === 2) return "offline";
      return { status: 201, json: jobBody("j3", "DRAFT") };
    }
    if (call.path === "/j3/files") return { status: 201, json: { artifactId: "in" } };
    if (call.path === "/j3/queue") {
      queued = true;
      return { json: jobBody("j3", "QUEUED") };
    }
    if (call.method === "PATCH" && ++saves === 1) return "offline";
    if (queued) return { json: jobBody("j3", "FAILED", { errorMessage: "O PDF está corrompido." }) };
    return keep(call);
  });
  await openPdfScreen(page, "/pdf/organizar");
  const file = await pdfUpload("contrato.pdf");
  await input(page).setInputFiles(file);
  await expect(alert(page)).toContainText("Limite de trabalhos abertos.");
  await input(page).setInputFiles(file);
  await expect(alert(page)).toContainText("Não foi possível abrir o PDF. Confira se o arquivo abre normalmente e tente de novo.");
  await input(page).setInputFiles(file);
  await expect(cards(page)).toHaveCount(1);
  await expect(footer(page)).toHaveText("Alterações não salvas");
  await page.getByRole("button", { name: "Tentar salvar novamente" }).click();
  await expect(footer(page)).toHaveText("Alterações salvas");
  await page.getByRole("button", { name: "Finalizar PDF" }).click();
  await expect(alert(page)).toContainText("O PDF está corrompido.");
  await expect(page.locator('[data-testid="pdf-organizer__finish"]')).toHaveText("Finalizar PDF");
  expect(api.sent("POST", "/j3/queue")).toHaveLength(1);
});

test("Organizar: avisa que não reabre um rascunho de outra ferramenta", async ({ page }) => {
  await mockPdfApi(page, () => ({ json: jobBody("other", "DRAFT", { operation: "MERGE" }) }));
  await page.goto("/pdf/organizar?job=other");
  await expect(alert(page)).toContainText("Esta organização expirou. Adicione os PDFs novamente para continuar.");
});

test("Organizar: limpar com o envio pendente descarta o rascunho e ignora a resposta", async ({ page }) => {
  const held = gate();
  const api = await mockPdfApi(page, async ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody("old", "DRAFT") };
    if (path === "/old/files") {
      await held.closed;
      return { status: 201, json: { artifactId: "a" } };
    }
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/organizar");
  await input(page).setInputFiles(await pdfUpload("antigo.pdf"));
  await expect.poll(() => api.sent("POST", "/old/files").length).toBe(1);
  await clearPdfWork(page);
  await expect.poll(() => api.sent("DELETE", "/old").length).toBe(1);
  held.open();
  await page.waitForTimeout(500);
  await expect(page.getByText("Adicione o primeiro PDF")).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
  await expect(alert(page)).toHaveCount(0);
});

const firstLine = (page: Page) => cards(page).locator("footer strong + small");

test("Organizar: recusa o PDF grande demais antes de criar o trabalho e descarta o rascunho sem arquivo", async ({ page }) => {
  const api = await mockPdfApi(page, ({ method, path }) => {
    if (path === "" && method === "POST") return { status: 201, json: jobBody("novo", "DRAFT") };
    if (path === "/novo/files") return { status: 400, json: { error: { message: "PDF recusado" } } };
    return { status: 204 };
  });
  await openPdfScreen(page, "/pdf/organizar");
  await input(page).setInputFiles(await pdfUpload("enorme.pdf", 1001));
  await expect(alert(page)).toContainText("O documento pode ter até 1.000 páginas.");
  expect(api.calls).toEqual([]);
  await input(page).setInputFiles(await pdfUpload("novo.pdf"));
  await expect(alert(page)).toContainText("PDF recusado");
  await expect.poll(() => api.sent("DELETE", "/novo").length).toBe(1);
  await expect(cards(page)).toHaveCount(0);
});

test("Organizar: inverte e seleciona por página, repete o salvamento e não marca como salvo o que mudou depois", async ({ page }) => {
  const older = gate();
  let saves = 0;
  const keep = draft("org");
  const api = await mockPdfApi(page, async call => {
    if (call.path === "" && call.method === "POST") return { status: 201, json: jobBody("org", "DRAFT") };
    if (call.path === "/org/files") return { status: 201, json: { artifactId: "in" } };
    if (call.method === "PATCH") {
      saves += 1;
      if (saves === 2) return "offline";
      if (saves === 4) await older.closed;
    }
    return keep(call);
  });
  await openPdfScreen(page, "/pdf/organizar");
  await input(page).setInputFiles(await pdfUpload("quatro.pdf", 4));
  await expect(footer(page)).toHaveText("Alterações salvas");
  const reverse = page.getByRole("button", { name: "Inverter ordem" });
  const select = (position: number) => page.getByRole("button", { name: new RegExp(`^Selecionar página ${position}:`) });
  await select(1).click();
  await reverse.click();
  await expect(firstLine(page)).toHaveText(["Original: 4", "Original: 3", "Original: 2", "Original: 1"]);
  await expect(footer(page)).toHaveText("Alterações não salvas");
  await page.getByRole("button", { name: "Tentar salvar novamente" }).click();
  await expect(footer(page)).toHaveText("Alterações salvas");
  const bodies = api.sent("PATCH", "/org").map(call => JSON.stringify(call.body));
  expect(bodies[2]).toBe(bodies[1]);

  // Shift extends from the page that was clicked, wherever it moved.
  await select(3).click({ modifiers: ["Shift"] });
  await expect(page.locator('[data-testid="pdf-page-card"][data-selected="true"]')).toHaveCount(2);
  await expect(select(4)).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Limpar seleção" }).click();
  await select(2).click({ modifiers: ["Shift"] });
  await expect(page.locator('[data-testid="pdf-page-card"][data-selected="true"]')).toHaveCount(1);

  await page.getByRole("button", { name: "Girar", exact: true }).click();
  await expect(footer(page)).toHaveText("Salvando");
  await page.getByRole("button", { name: "Girar", exact: true }).click();
  await expect(footer(page)).toHaveText("Alterações não salvas");
  older.open();
  await expect(footer(page)).toHaveText("Alterações salvas");
  expect(api.sent("PATCH", "/org")).toHaveLength(5);
});

test("Organizar: reabre um rascunho cheio sem regravar e não duplica além do limite", async ({ page }) => {
  const source = await pdfUpload("cheio.pdf");
  const held = gate();
  const pages = Array.from({ length: 1000 }, (_, index) => ({ id: `p${index}`, artifactId: "in", sourcePage: 1, rotation: 0 }));
  const artifacts = [{ id: "in", kind: "INPUT", originalName: "cheio.pdf" }];
  const api = await mockPdfApi(page, async ({ path }) => {
    if (path === "/full/inputs/in") return { contentType: "application/pdf", body: source.buffer };
    if (path === "/full") {
      await held.closed;
      return { json: jobBody("full", "DRAFT", { operation: "ORGANIZE", artifacts, options: { manifest: { version: 1, pages } } }) };
    }
    return {
      json: jobBody("partial", "DRAFT", {
        operation: "ORGANIZE",
        artifacts,
        options: { manifest: { version: 1, pages: [pages[0], { ...pages[1], artifactId: "missing" }] } },
      }),
    };
  });
  await page.goto("/pdf/organizar?job=full");
  await expect(page.getByText("Reabrindo organização")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Inverter ordem" })).toBeDisabled();
  held.open();
  await expect(cards(page)).toHaveCount(1000, { timeout: 30_000 });
  await expect(footer(page)).toHaveText("Alterações salvas");
  await page.getByRole("button", { name: "Selecionar página 1: cheio.pdf" }).click();
  await page.getByRole("button", { name: "Duplicar", exact: true }).click();
  await expect(alert(page)).toContainText("O documento pode ter até 1.000 páginas.");
  await expect(page.getByRole("button", { name: "Desfazer" })).toBeDisabled();
  await page.waitForTimeout(1500);
  expect(api.sent("PATCH", "/full")).toEqual([]);

  await page.goto("/pdf/organizar?job=partial");
  await expect(alert(page)).toContainText("Falta um arquivo deste rascunho.");
  await expect(cards(page)).toHaveCount(0);
});

test("Juntar: ao passar do limite por envio, adiciona os primeiros e explica o que ficou de fora", async ({ page }) => {
  const keep = draft("many", "MERGE");
  const api = await mockPdfApi(page, call => {
    if (call.path === "" && call.method === "POST") return { status: 201, json: jobBody("many", "DRAFT") };
    if (call.path === "/many/files") return { status: 201, json: { artifactId: crypto.randomUUID() } };
    return keep(call);
  });
  await openPdfScreen(page, "/pdf/juntar");
  await input(page).setInputFiles(await Promise.all(Array.from({ length: 21 }, (_, index) => pdfUpload(`x${index}.pdf`))));
  await expect(cards(page)).toHaveCount(20, { timeout: 30_000 });
  await expect(alert(page)).toContainText("Envie até 20 PDFs por vez. Os excedentes não foram adicionados.");
  expect(api.sent("POST", "/many/files")).toHaveLength(20);
});

test("Recortar: campos, teclado, arraste e troca de página mantêm a área de cada uma", async ({ page }) => {
  const keep = draft("crop", "CROP");
  const api = await mockPdfApi(page, call => {
    if (call.path === "" && call.method === "POST") return { status: 201, json: jobBody("crop", "DRAFT") };
    if (call.path === "/crop/files") return { status: 201, json: { artifactId: "in" } };
    return keep(call);
  });
  await openPdfScreen(page, "/pdf/recortar");
  await input(page).setInputFiles(await pdfUpload("duas.pdf", 2));
  await expect(cards(page)).toHaveCount(2);
  const margin = (name: string) => page.getByRole("spinbutton", { name: `${name} %`, exact: true });
  const sides = ["Superior", "Direita", "Inferior", "Esquerda"];
  const values = () => Promise.all(sides.map(side => margin(side).inputValue()));

  await margin("Superior").fill("10");
  await margin("Esquerda").fill("200");
  await expect(margin("Esquerda")).toHaveValue("95");
  await margin("Direita").fill("20");
  await expect(margin("Direita")).toHaveValue("0");
  await page.getByRole("button", { name: "Redefinir área" }).click();
  expect(await values()).toEqual(["0", "0", "0", "0"]);

  await page.getByRole("button", { name: "Redimensionar borda direita" }).press("Shift+ArrowLeft");
  await expect(margin("Direita")).toHaveValue("5");
  // The preview is taller than the default window and the fixed header would cover the top handle.
  await page.setViewportSize({ width: 1280, height: 1600 });
  await page.locator('[data-testid="pdf-visual-crop__stage"]').evaluate(element => element.scrollIntoView({ block: "center" }));
  const box = await page.getByRole("button", { name: "Redimensionar canto superior esquerdo" }).boundingBox();
  const area = await page.locator('[data-testid="pdf-visual-crop__stage"]').boundingBox();
  if (!box || !area) throw new Error("Área de recorte sem tamanho");
  // The centre of a corner handle lies on the edge of the preview, so grab it just inside.
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.75);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 4, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Math.round(Number(await margin("Esquerda").inputValue()) / 5)).toBe(10);
  await expect.poll(async () => Math.round(Number(await margin("Superior").inputValue()) / 5)).toBe(5);

  await page.getByRole("button", { name: "Selecionar página 1: duas.pdf" }).click();
  // Os campos só acompanham a página escolhida no efeito seguinte ao clique: esperar em vez de ler de imediato.
  await expect.poll(values).toEqual(["0", "0", "0", "0"]);
  await margin("Inferior").fill("30");
  await page.getByRole("button", { name: "Aplicar nas selecionadas" }).click();
  await expect(footer(page)).toHaveText("Alterações salvas");
  await page.getByRole("button", { name: "Selecionar página 2: duas.pdf" }).click();
  expect(await values()).toEqual(["0", "0", "0", "0"]);
  await page.getByRole("button", { name: "Selecionar página 1: duas.pdf" }).click();
  await expect(margin("Inferior")).toHaveValue("30");
  await page.getByRole("button", { name: "Girar", exact: true }).click();
  await expect(margin("Esquerda")).toHaveValue("30");
  const saved = () => api.sent("PATCH", "/crop").at(-1)?.body as { manifest: { pages: Array<{ crop?: unknown; rotation: number }> } };
  await expect
    .poll(() => saved().manifest.pages.map(item => [item.rotation, Boolean(item.crop)]))
    .toEqual([
      [90, true],
      [0, false],
    ]);
});
