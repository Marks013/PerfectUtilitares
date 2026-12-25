import { expect, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { discardOpeningPreview, openEscalasArea, selectEscalasWorkspace } from "./escalas-selection";
import { newEmployee, newInput } from "../src/components/escalas/workspace/workspace-model";
import type { HolidayWorkEntry } from "../src/lib/escalas/holidays/holiday-work-hours";
import type { EscalaWorkspace } from "../src/lib/escalas/types";
import { pdfJsServerDocumentOptions } from "../src/lib/pdf/pdfjs-server";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("downloads one sector-paginated ENC PDF for two saved drafts", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Requires the disposable isolated E2E database");
  const repeatedKeys: string[] = [];
  page.on("console", message => {
    if (message.text().includes("Encountered two children with the same key")) repeatedKeys.push(message.text());
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginAsAdmin(page);
  const branch = "8" + Date.now().toString().slice(-7);
  const headers = { origin: new URL(page.url()).origin };
  const sources: EscalaWorkspace[] = [];
  try {
    for (const month of ["2026-10", "2026-11"]) {
      const input = newInput(branch, "Filial sintética", month, 40);
      input.generationMode = "HOURS_ONLY";
      const shiftId = input.shifts[0].id;
      input.employees = [
        ["0001", "Tereza Horário", "Açougue", "TIMED"],
        ["0002", "Zélia ENC", "Açougue", "UNTIMED"],
        ["0003", "Álvaro ENC", "Açougue", "UNTIMED"],
        ["0004", "Bia ENC", "Caixa", "UNTIMED"],
      ].map(([registration, name, sector, mode]) => ({
        ...newEmployee(40, shiftId),
        id: registration,
        registration,
        name,
        sector,
        role: "Repositor",
        scheduleMode: mode as "TIMED" | "UNTIMED",
        activeFrom: "2020-01-01",
        shiftIds: mode === "UNTIMED" ? [] : [shiftId],
      }));
      const created = await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } });
      expect(created.status()).toBe(201);
      sources.push((await created.json()) as EscalaWorkspace);
    }
    await page.goto("/escala");
    await selectEscalasWorkspace(page, sources[0]);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "files");
    const panel = page
      .locator("#escala-area-files details")
      .filter({
        has: page.getByText("Relatório de 21 a 20", { exact: true }),
      })
      .filter({ has: page.getByLabel("Outro planejamento da filial") });
    await expect(panel).toHaveCount(1);
    await panel.locator(":scope > summary").click();
    await panel.getByLabel("Outro planejamento da filial").selectOption(sources[1].id);
    await expect(panel.getByText("21/10/2026 a 20/11/2026")).toBeVisible();
    const kind = panel.getByLabel("Tipo de relatório", { exact: true });
    await expect(kind).toHaveValue("schedule");
    await kind.selectOption("operational");
    await expect(panel.getByRole("group", { name: "Seções do PDF do período" })).toBeVisible();
    const sections = panel.getByRole("group", { name: "Seções do PDF do período" });
    const journeys = sections.getByRole("checkbox", { name: "Jornadas e turnos" });
    await expect(journeys).toBeChecked();
    await journeys.uncheck();
    await expect(sections.getByRole("status")).toHaveText("Selecione pelo menos uma seção para gerar o PDF.");
    await expect(panel.getByRole("button", { name: "Gerar PDF de 21 a 20" })).toBeDisabled();
    await journeys.check();
    await expect(panel.getByRole("button", { name: "Gerar PDF de 21 a 20" })).toBeEnabled();
    await expect(panel.getByLabel("Outro planejamento da filial")).toHaveValue(sources[1].id);
    await expect(panel.getByRole("button", { name: "Gerar XLSX de 21 a 20" })).toHaveCount(0);
    await kind.selectOption("schedule");
    await expect(panel.getByText("21/10/2026 a 20/11/2026")).toBeVisible();
    await panel.getByLabel("Colaboradores", { exact: true }).selectOption("enc");
    const generate = panel.getByRole("button", { name: "Gerar PDF de 21 a 20" });
    await expect(generate).toBeEnabled();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const pendingResponse = page.waitForResponse(result => new URL(result.url()).pathname === "/api/escalas/period-report");
    const pendingDownload = page.waitForEvent("download").catch(() => null);
    await generate.click();
    const response = await pendingResponse;
    expect(response.status(), response.ok() ? undefined : await response.text()).toBe(200);
    const download = await pendingDownload;
    if (!download) throw new Error("O navegador não recebeu o PDF após a resposta bem-sucedida.");
    try {
      expect(download.suggestedFilename()).toMatch(/2026-10-21-a-2026-11-20.*-enc\.pdf$/);
      expect(await download.failure()).toBeNull();
      const stream = await download.createReadStream();
      if (!stream) throw new Error("Arquivo PDF indisponível no navegador.");
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const task = pdfjs.getDocument(pdfJsServerDocumentOptions(new Uint8Array(Buffer.concat(chunks))));
      try {
        const document = await task.promise;
        expect(document.numPages).toBe(2);
        const pages = await Promise.all(
          [1, 2].map(async index => {
            const content = await (await document.getPage(index)).getTextContent();
            return content.items.flatMap(item => ("str" in item ? [item.str] : [])).join(" ");
          }),
        );
        expect(pages[0]).toContain("Setor: Açougue");
        expect(pages[1]).toContain("Setor: Caixa");
        expect(pages[0].indexOf("Álvaro ENC")).toBeGreaterThanOrEqual(0);
        expect(pages[0].indexOf("Álvaro ENC")).toBeLessThan(pages[0].indexOf("Zélia ENC"));
        expect(pages.join(" ")).not.toContain("Tereza Horário");
      } finally {
        await task.destroy();
      }
    } finally {
      await download.delete();
    }
    for (const source of sources) {
      const current = (await page.request.get("/api/escalas?id=" + source.id).then(response => response.json())) as EscalaWorkspace;
      expect(current.revision).toBe(source.revision);
      expect(current.status).toBe("DRAFT");
    }
    expect(repeatedKeys).toEqual([]);
  } finally {
    for (const source of sources) {
      const current = (await page.request.get("/api/escalas?id=" + source.id).then(response => response.json())) as EscalaWorkspace;
      expect(current.input.branchCode).toBe(branch);
      expect(current.status).toBe("DRAFT");
      expect((await page.request.delete("/api/escalas", { headers, data: { workspaceId: current.id, expectedRevision: current.revision } })).status()).toBe(
        200,
      );
    }
  }
});

test("records distinct ENC and ordinary holiday hours without changing the saved FE or revision", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Requires the disposable isolated E2E database");
  await page.setViewportSize({ width: 390, height: 844 });
  await loginAsAdmin(page);
  const branch = "81" + Date.now().toString().slice(-6);
  const headers = { origin: new URL(page.url()).origin };
  const input = newInput(branch, "Filial sintética ENC", "2027-01", 42);
  const date = "2027-01-01";
  input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [date], closedDates: [date], paidHolidayDates: [date] };
  const employee = {
    ...newEmployee(42, input.shifts[0].id),
    id: "enc-teste",
    registration: "0001",
    activeFrom: date,
    name: "Encarregada de teste",
    role: "ENC. CAIXA",
    sector: "Caixa",
    scheduleMode: "UNTIMED" as const,
    shiftIds: [],
  };
  const colleague = {
    ...employee,
    id: "pessoa-teste",
    registration: "0002",
    name: "Colaborador de teste",
    role: "CAIXA",
    scheduleMode: "TIMED" as const,
    shiftIds: [input.shifts[0].id],
  };
  input.employees = [employee, colleague];
  input.assignments = input.employees.map(person => ({ employeeId: person.id, date, kind: "HOLIDAY" }));
  const created = await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } });
  expect(created.status()).toBe(201);
  const source = (await created.json()) as EscalaWorkspace;
  try {
    await page.goto("/escala");
    await selectEscalasWorkspace(page, source);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "roster");
    await page.getByRole("button", { name: /Encarregada de teste, 01\/01\/2027: feriado fechado.*Conferir feriado e exceção de folga/ }).click();
    const form = page.getByRole("region", { name: "Trabalho no feriado" });
    await expect(form).toContainText("Categoria do lançamento: ENC");
    await form.getByLabel("Total trabalhado").fill("04:20");
    await form.getByRole("button", { name: "Salvar horas" }).click();
    await expect(form.getByRole("status")).toContainText("04:20");
    await page.getByRole("button", { name: "Voltar à grade" }).click();
    await page.getByRole("button", { name: /Colaborador de teste, 01\/01\/2027: feriado fechado.*Conferir feriado e exceção de folga/ }).click();
    await expect(form).toContainText("Categoria do lançamento: Colaborador");
    await expect(form.getByRole("button", { name: "Marcar trabalho", exact: true })).toBeVisible();
    await expect(form.getByLabel("Total trabalhado")).toHaveCount(0);
    await form.getByRole("button", { name: "Marcar trabalho", exact: true }).click();
    await expect(form.getByRole("status")).toContainText("Trabalho");
    await page.reload();
    await selectEscalasWorkspace(page, source);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "roster");
    await expect(page.getByRole("button", { name: /Encarregada de teste, 01\/01\/2027: feriado fechado, ENC 04:20/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Colaborador de teste, 01\/01\/2027: feriado fechado, T trabalho registrado/ })).toBeVisible();
    const read = await page.request.get(`/api/escalas?id=${source.id}`);
    expect(read.status()).toBe(200);
    expect(await read.json()).toMatchObject({ revision: source.revision, status: "DRAFT", input: { assignments: source.input.assignments } });
  } finally {
    // Drafts with active holiday entries are protected from deletion, even after a partial test run.
    const endpoint = "/api/escalas/holiday-work-hours";
    const scope = { id: source.id, revision: source.revision };
    const hours = await page.request.get(endpoint, { params: scope });
    expect(hours.status()).toBe(200);
    const { entries } = (await hours.json()) as { entries: HolidayWorkEntry[] };
    for (const entry of entries) {
      if (entry.date !== date || ![employee.id, colleague.id].includes(entry.employeeId)) continue;
      const removed = await page.request.post(endpoint, {
        headers,
        data: { ...scope, employeeId: entry.employeeId, date, expectedVersion: entry.version, value: null },
      });
      expect(removed.status()).toBe(200);
    }
    expect((await page.request.delete("/api/escalas", { headers, data: { workspaceId: source.id, expectedRevision: source.revision } })).status()).toBe(200);
  }
});
