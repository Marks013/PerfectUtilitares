import { expect, test } from "./fixtures";
import { openEscalasArea, revealEscalasControl, selectEscalasWorkspace } from "./escalas-selection";
import { newInput } from "../src/components/escalas/workspace-model";
import { loginAsAdmin } from "./admin-session";
import type { EscalaInput, EscalaWorkspace } from "../src/lib/escalas/types";

test("guided controls, hours ordering, ENC and apprentice exclusion work in the real browser", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Requires the disposable isolated database");
  test.setTimeout(150_000);
  await loginAsAdmin(page);
  const origin = new URL(page.url()).origin;
  const input = newInput("POLISH-" + Date.now().toString(36), "Organização visual", "2026-11", 42);
  input.shifts = [
    { id: "early", name: "Manhã", segments: [{ start: 450, end: 680, kind: "WORK" }, { start: 680, end: 800, kind: "BREAK" }, { start: 800, end: 1074, kind: "WORK" }] },
    { id: "late", name: "Mais tarde", segments: [{ start: 480, end: 720, kind: "WORK" }, { start: 720, end: 840, kind: "BREAK" }, { start: 840, end: 1104, kind: "WORK" }] },
  ];
  const make = (id: string, name: string, sector: string, role: string, shiftId: string): EscalaInput["employees"][number] => ({
    id, name, registration: id, sector, role, weeklyHours: 42, weeklyHoursMode: "BRANCH", shiftIds: [shiftId], activeFrom: "", offMode: "VARIABLE", fixedOffDays: [], offPattern: "ANY", maxConsecutiveSundays: 1, sundayRestRule: "PROTECTIVE", preferredOffDays: [], historyKnown: false, history: [],
  });
  input.employees = [make("3", "Zoe Horário", "Açougue", "Auxiliar", "late"), make("2", "Bia Horário", "Açougue", "Operador", "early"), make("1", "Ana Horário", "Açougue", "Operador", "early"),
    make("4", "Lia Setor", "Zeladoria", "Auxiliar", "early"), make("5", "Aprendiz Teste", "Açougue", "AUX. DE SERVIÇOS EM SUPER", "early"),
    make("7", "Aline Horário Tarde", "Açougue", "Operador", "late")];
  const manager = make("6", "Encarregado Teste", "Zeladoria", "ENC. SETOR", "early");
  manager.shiftIds = []; manager.scheduleMode = "MISSING";
  manager.sourceSchedule = { report: "FPRE136", code: "0000", description: "Sem horário fixo", weekday: "00:00-00:00 / 00:00-00:00", saturday: "00:00-00:00 / 00:00-00:00" };
  input.employees.push(manager);
  const createdResponse = await page.request.post("/api/escalas", { headers: { origin }, data: { action: "CREATE", input } });
  expect(createdResponse.status()).toBe(201);
  const created: EscalaWorkspace = await createdResponse.json();
  try {
    await page.goto("/escala");
    await selectEscalasWorkspace(page, created);
    await openEscalasArea(page, "generate");
    const pauseShortcut = page.getByRole("button", { name: "Simular jornada de mais de 4h até 6h sem pausa de 15 min", exact: true, includeHidden: true });
    await revealEscalasControl(pauseShortcut);
    await pauseShortcut.click();
    const pause = page.getByLabel("Simular jornada de mais de 4h até 6h sem pausa de 15 minutos", { exact: true });
    await expect(pause).toBeVisible();
    await expect(pause).toBeEnabled({ timeout: 60_000 });
    await pause.check();
    await pause.uncheck();
    await openEscalasArea(page, "generate");
    const generated = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/escalas") && response.request().postDataJSON()?.action === "GENERATE", { timeout: 40_000 });
    await page.getByRole("button", { name: /^(Gerar escala e horários|Gerar folgas|Gerar nova proposta)$/ }).click();
    const response = await generated;
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(result.validation.valid).toBe(true);
    expect(result.proposalInput.employees.find((person: { id: string }) => person.id === "5").planningEnabled).toBe(false);
    expect(result.proposalInput.assignments.some((item: { employeeId: string }) => item.employeeId === "5")).toBe(false);
    await page.getByRole("button", { name: "Aplicar proposta à grade", exact: true }).click();
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    await openEscalasArea(page, "roster");
    const roster = page.getByRole("region", { name: "Grade mensal da filial", exact: true });
    await expect(roster.getByRole("row").filter({ hasText: "Aprendiz Teste" })).toHaveCount(0);
    await expect(roster.getByRole("row").filter({ hasText: "Encarregado Teste" })).toHaveCount(1);
    await openEscalasArea(page, "hours");
    const hours = page.getByRole("region", { name: "Tabela de horários da filial", exact: true });
    const order = hours.getByLabel("Ordenar por", { exact: true });
    await expect(order).toHaveValue("schedule");
    const names = await hours.locator('tbody th[scope="row"]').allTextContents();
    const savedResponse = await page.request.get("/api/escalas?id=" + created.id);
    expect(savedResponse.status()).toBe(200);
    const saved: EscalaWorkspace = await savedResponse.json();
    const month = saved.input.visibleMonth;
    if (!month) throw new Error("The saved ordering scenario must identify its visible month");
    // Independent oracle: explicit fixture sectors/roles and complete saved WORK geometries, not the production comparator.
    // Aline sorts after Ana/Bia despite her earlier name, while Zoe's earlier role wins over her later clock.
    const early = [450, 680, 800, 1074], late = [480, 720, 840, 1104];
    const expectedOrder = [
      { id: "3", name: "Zoe Horário", sector: "Açougue", role: "Auxiliar", clock: late },
      { id: "1", name: "Ana Horário", sector: "Açougue", role: "Operador", clock: early },
      { id: "2", name: "Bia Horário", sector: "Açougue", role: "Operador", clock: early },
      { id: "7", name: "Aline Horário Tarde", sector: "Açougue", role: "Operador", clock: late },
      { id: "4", name: "Lia Setor", sector: "Zeladoria", role: "Auxiliar", clock: early },
      { id: "6", name: "Encarregado Teste", sector: "Zeladoria", role: "ENC. SETOR", clock: null },
    ];
    expect(names).toHaveLength(expectedOrder.length);
    expect(saved.input.employees.filter(person => person.planningEnabled !== false).map(person => person.id).sort())
      .toEqual(expectedOrder.map(person => person.id).sort());
    for (const [index, expected] of expectedOrder.entries()) {
      const person = saved.input.employees.find(person => person.id === expected.id);
      expect(person).toMatchObject({ name: expected.name, sector: expected.sector, role: expected.role });
      expect(names[index]).toContain(expected.name);
      const work = saved.input.assignments.filter(day => day.employeeId === expected.id && day.kind === "WORK" && day.date.startsWith(month + "-"));
      if (expected.clock === null) {
        expect(work).toEqual([]);
      } else {
        expect(work.length).toBeGreaterThan(0);
        const signatures = new Set(work.map(day => {
          const shift = saved.input.shifts.find(shift => shift.id === day.shiftId);
          if (!shift) throw new Error("Saved WORK has no shift in the ordering scenario");
          return JSON.stringify(shift.segments.filter(segment => segment.kind === "WORK").flatMap(segment => [segment.start, segment.end]));
        }));
        expect([...signatures]).toEqual([JSON.stringify(expected.clock)]);
      }
    }
    expect(names.findIndex(text => text.includes("Zoe Horário"))).toBeLessThan(names.findIndex(text => text.includes("Ana Horário")));
    expect(names.findIndex(text => text.includes("Ana Horário"))).toBeLessThan(names.findIndex(text => text.includes("Bia Horário")));
    expect(names.findIndex(text => text.includes("Bia Horário"))).toBeLessThan(names.findIndex(text => text.includes("Aline Horário Tarde")));
    await order.selectOption({ label: "Setor, nome" });
    const alphabetical = ["Aline Horário Tarde", "Ana Horário", "Bia Horário", "Zoe Horário", "Encarregado Teste", "Lia Setor"];
    await expect(hours.locator('tbody th[scope="row"]')).toHaveText(alphabetical.map(name => new RegExp(name)));
    await openEscalasArea(page, "roster");
    await expect(roster.getByLabel("Ordenar por", { exact: true })).toHaveValue("name");
    await expect(roster.locator('tbody th[scope="row"]')).toHaveText(alphabetical.map(name => new RegExp(name)));
    const managerRow = roster.getByRole("row").filter({ hasText: "Encarregado Teste" });
    expect(await managerRow.getByText("ENC", { exact: true }).count()).toBeGreaterThan(0);
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await openEscalasArea(page, "generate");
      await expect(page.getByRole("button", { name: "Gerar nova proposta", exact: true })).toBeVisible();
      await openEscalasArea(page, "roster");
    }
    if (process.env.E2E_VISUAL_REVIEW === "1") {
      await roster.scrollIntoViewIfNeeded();
      console.log("SYNTHETIC_UI_PNG:" + (await page.screenshot({ fullPage: false })).toString("base64"));
      await openEscalasArea(page, "files");
      await expect(page.getByText("Ordenação das linhas: setor e nome.", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Gerar PDF", exact: true }).click();
      await expect(page.getByRole("link", { name: "Baixar PDF", exact: true })).toBeVisible();
      const downloading = page.waitForEvent("download");
      await page.getByRole("link", { name: "Baixar PDF", exact: true }).click();
      const download = await downloading;
      const stream = await download.createReadStream();
      if (!stream) throw new Error("Synthetic PDF stream unavailable");
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      console.log("SYNTHETIC_PDF:" + Buffer.concat(chunks).toString("base64"));
      await download.delete();
    }
    await openEscalasArea(page, "review");
    const review = page.getByRole("region", { name: "Conferência da escala", exact: true });
    await expect(review.getByRole("heading", { name: "Conferência da escala", exact: true })).toBeVisible();
    await review.getByRole("button", { name: /^Desfalques \(/ }).click();
    await expect(review.getByRole("heading", { name: "Capacidade e desfalques por setor", exact: true })).toBeVisible();
    await review.getByRole("button", { name: /^Consultar dias e horários/ }).first().click();
    await expect(review.getByRole("combobox", { name: /^Dia para conferir em/ })).toBeVisible();
    const correction = review.getByRole("button", { name: "Conferir este setor e horário", exact: true }).first();
    await expect(correction).toBeVisible();
    await correction.click();
    await expect(review.getByLabel("Data da cobertura", { exact: true })).toBeVisible();
    await expect(review.getByLabel("Setor no gráfico", { exact: true })).toHaveValue(/Açougue|Zeladoria/);
    await expect(review.getByLabel("Faixa de horário e colaboradores", { exact: true })).toBeVisible();
  } finally {
    const current: EscalaWorkspace = await page.request.get("/api/escalas?id=" + created.id).then(response => response.json());
    expect((await page.request.delete("/api/escalas", { headers: { origin }, data: { workspaceId: current.id, expectedRevision: current.revision } })).status()).toBe(200);
  }
});
