import { expect, test } from "./fixtures";
import { fillPlanningCreationMonth, openEscalasArea, openPlanningPicker, revealEscalasControl, selectEscalasWorkspace } from "./escalas-selection";
import {
  applyReplacement,
  downloadBytes,
  ensureSyntheticFpre136Clock,
  isImportResponse,
  prepareBasicExport,
  previewReplacement,
} from "./escalas-access-fixtures";
import type { ImportSyncPreviewResult } from "../src/lib/escalas/imports/import-sync-contracts";
import type { EscalaAssignment, EscalaWorkspace } from "../src/lib/escalas/types";
import { loginAsAdmin } from "./admin-session";
import { newEmployee, newInput } from "../src/components/escalas/workspace/workspace-model";
import type { Page } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Scheduling writes require the disposable isolated E2E database");
  test.setTimeout(150_000);
  await loginAsAdmin(page);
});

async function openCreatePlanning(page: Page) {
  const switchPlanning = page.getByRole("button", { name: "Trocar planejamento", exact: true });
  if ((await switchPlanning.isVisible()) && (await switchPlanning.getAttribute("aria-expanded")) !== "true") await switchPlanning.click();
  await page.getByRole("button", { name: "Criar planejamento", exact: true }).click();
  const branch = page.getByLabel("Código da filial", { exact: true });
  await revealEscalasControl(branch);
  return branch;
}

test("opens the civil and payroll drafts for one closing month without duplicating either", async ({ page }) => {
  const branch = `E2E-CYCLE-${Date.now().toString(36)}`,
    month = "2027-02";
  const created = new Set<string>();
  await page.clock.setFixedTime(new Date("2026-12-15T15:00:00-03:00"));
  await page.goto("/escala");
  const periodType = page.getByLabel("Tipo de período", { exact: true });
  const scenario = page.getByRole("region", { name: `Filial ${branch} · Filial sintética do calendário`, exact: true });
  // The planning bar also holds the closed delete dialog, which repeats the dates.
  const period = scenario.locator("#escala-scenario-title + p");
  const payrollDates = "21/01/2027 a 20/02/2027",
    civilDates = "01/02/2027 a 28/02/2027";

  async function createMonth(periodMode: "CALENDAR_MONTH" | "PAYROLL_21_20", expectedStatus: 200 | 201) {
    const branchControl = await openCreatePlanning(page);
    await branchControl.fill(branch);
    await page.getByLabel("Nome da filial (opcional)", { exact: true }).fill("Filial sintética do calendário");
    await periodType.selectOption(periodMode);
    if (periodMode === "CALENDAR_MONTH" && expectedStatus === 201 && !created.size) {
      const picker = page.getByRole("group", { name: "Período do planejamento", exact: true });
      const year = picker.getByLabel("Ano", { exact: true });
      await year.fill("20");
      await year.press("Tab");
      await expect(picker.getByRole("alert")).toContainText("com quatro dígitos");
      await expect(page.getByRole("button", { name: "Iniciar planejamento", exact: true })).toBeDisabled();
      await picker.getByRole("button", { name: "Próximo mês", exact: true }).click();
      await expect(year).toHaveValue("2027");
      await expect(picker.getByRole("combobox", { name: "Mês", exact: true })).toHaveValue("01");
      await expect(picker.getByText("01/01/2027 a 31/01/2027", { exact: true })).toBeVisible();
    }
    await fillPlanningCreationMonth(page, month);
    const createForm = branchControl.locator("xpath=ancestor::form");
    await expect(createForm.getByText(periodMode === "PAYROLL_21_20" ? payrollDates : civilDates, { exact: true })).toBeVisible();
    const [response] = await Promise.all([
      page.waitForResponse(response => {
        if (response.request().method() !== "POST" || new URL(response.url()).pathname !== "/api/escalas/criacao") return false;
        const command = response.request().postDataJSON();
        return command?.action === "CREATE_MONTH" && command.branchCode === branch && command.month === month && command.periodMode === periodMode;
      }),
      page.getByRole("button", { name: "Iniciar planejamento", exact: true }).click(),
    ]);
    expect(response.status()).toBe(expectedStatus);
    const saved = (await response.json()) as EscalaWorkspace & { openedExisting?: boolean };
    if (expectedStatus === 201) created.add(saved.id);
    expect(saved.input.branchCode).toBe(branch);
    return saved;
  }

  try {
    const civil = await createMonth("CALENDAR_MONTH", 201);
    expect(civil.input).toMatchObject({ visibleMonth: month, startDate: "2027-02-01", endDate: "2027-02-28" });
    await expect(period).toContainText(civilDates);
    const payroll = await createMonth("PAYROLL_21_20", 201);
    expect(payroll.id).not.toBe(civil.id);
    expect(payroll.input).toMatchObject({ periodMode: "PAYROLL_21_20", startDate: "2027-01-21", endDate: "2027-02-20" });
    await expect(period).toContainText(payrollDates);

    await selectEscalasWorkspace(page, civil);
    await expect(period).toContainText(civilDates);
    await openPlanningPicker(page);
    const picker = page.getByRole("group", { name: "Selecionar planejamento por filial, ano e mês", exact: true, includeHidden: true });
    await revealEscalasControl(picker);
    await expect(picker.getByLabel("Mês", { exact: true })).toHaveValue("02");
    await picker.getByLabel("Planejamento", { exact: true }).selectOption(payroll.id);
    const [opened] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === "GET" && url.pathname === "/api/escalas" && url.searchParams.get("id") === payroll.id;
      }),
      picker.getByRole("button", { name: "Abrir planejamento", exact: true }).click(),
    ]);
    expect(opened.status()).toBe(200);
    await expect(period).toContainText(payrollDates);

    const reopened = await createMonth("PAYROLL_21_20", 200);
    expect(reopened).toMatchObject({ id: payroll.id, revision: payroll.revision, status: "DRAFT", openedExisting: true });
    const list = await page.request.get("/api/escalas");
    expect(list.status()).toBe(200);
    const { workspaces } = (await list.json()) as { workspaces: EscalaWorkspace[] };
    expect(
      workspaces
        .filter(workspace => workspace.input.branchCode === branch)
        .map(workspace => workspace.id)
        .sort(),
    ).toEqual([civil.id, payroll.id].sort());
  } finally {
    for (const id of created) {
      const response = await page.request.get(`/api/escalas?id=${encodeURIComponent(id)}`);
      if (response.status() === 404) continue;
      expect(response.status()).toBe(200);
      const current = (await response.json()) as EscalaWorkspace;
      expect(current).toMatchObject({ status: "DRAFT", input: { branchCode: branch } });
      const removed = await page.request.delete("/api/escalas", {
        headers: { origin: new URL(page.url()).origin },
        data: { workspaceId: current.id, expectedRevision: current.revision },
      });
      expect(removed.status()).toBe(200);
    }
  }
});

test("monthly planning imports, previews real coverage loss, edits, undoes, swaps and safely deletes with persistence", async ({ page }) => {
  const suffix = Date.now().toString(36);
  const branch = `E2E-${suffix}`;
  await page.goto("/escala");
  await (await openCreatePlanning(page)).fill(branch);
  await page.getByLabel("Nome da filial (opcional)", { exact: true }).fill("Filial sintética E2E");
  await fillPlanningCreationMonth(page, "2026-11");
  const creating = page.waitForResponse(response => {
    if (response.request().method() !== "POST" || !response.url().endsWith("/api/escalas/criacao")) return false;
    const request = response.request().postDataJSON();
    return request?.action === "CREATE_MONTH" && request.branchCode === branch && request.month === "2026-11";
  });
  await page.getByRole("button", { name: "Iniciar planejamento", exact: true }).click();
  const created = await creating;
  expect(created.status()).toBe(201);
  const original: EscalaWorkspace = await created.json();
  try {
    expect(original.input.visibleMonth).toBe("2026-11");
    expect(original.input.planningWeekStartsOn).toBe("SUNDAY");
    await expect(page.getByRole("heading", { name: `Filial ${branch} · Filial sintética E2E`, exact: true })).toBeVisible();

    const csv = [
      "Matricula;Nome;Setor;Cargo;CargaSemanal;Horarios;Admissao;RegraDomingos;Sexo",
      "0001;Ana Sintética;Padaria;Atendente;40;08:00-12:00 / 13:00-17:00;2020-01-01;;F",
      "0002;Bruno Sintético;Padaria;Atendente;40;08:00-12:00 / 13:00-17:00;2020-01-01;;M",
    ].join("\r\n");
    const reviewed = await previewReplacement(page, "EMPLOYEES", { name: "equipe-sintetica.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    expect(reviewed.preview.canApply).toBe(true);
    expect(reviewed.preview.blockers).toEqual([]);
    expect(reviewed.preview.counts.addedPeople).toBe(2);
    expect((await page.request.get("/api/escalas?id=" + original.id).then(response => response.json())).revision).toBe(original.revision);
    const imported = (await applyReplacement(page, reviewed.panel, "EMPLOYEES")).workspace;
    expect(imported.input.employees).toHaveLength(2);
    const ana = imported.input.employees.find(person => person.registration === "0001");
    const bruno = imported.input.employees.find(person => person.registration === "0002");
    expect(ana).toBeTruthy();
    expect(bruno).toBeTruthy();
    if (!ana || !bruno) throw new Error("Synthetic import did not preserve registrations");
    const origin = new URL(page.url()).origin;
    // A saved draft is seeded through the real API. No solver or authentication response is mocked.
    const preparing = await page.request.post("/api/escalas/rascunho", {
      headers: { origin },
      data: {
        action: "SAVE",
        id: imported.id,
        expectedRevision: imported.revision,
        input: {
          ...imported.input,
          demands: [{ id: "e2e-required", date: "2026-11-03", sector: "Padaria", start: 480, end: 600, minimum: 1 }],
          assignments: [
            { employeeId: ana.id, date: "2026-11-03", kind: "WORK", shiftId: ana.shiftIds[0] },
            { employeeId: bruno.id, date: "2026-11-03", kind: "OFF" },
          ],
        },
      },
    });
    expect(preparing.status()).toBe(200);
    await page.reload();
    await selectEscalasWorkspace(page, imported);
    await openEscalasArea(page, "roster");
    const roster = page.getByRole("region", { name: "Grade mensal da filial", exact: true });
    await expect(roster).toBeVisible();
    await expect(roster.getByRole("columnheader")).toHaveCount(31);
    const periodHeader = roster.getByText(`Filial ${branch} · Filial sintética E2E. 01/11/2026 a 30/11/2026.`, { exact: false });
    await expect(periodHeader).toHaveCount(1);
    await expect(periodHeader).toBeVisible();
    await expect(periodHeader).toContainText("01/11/2026 a 30/11/2026");
    expect(await roster.locator('button[aria-label*="31/10/2026"]').count()).toBe(0);
    expect(await roster.locator('button[aria-label*="01/12/2026"]').count()).toBe(0);
    const anaCell = roster.getByRole("button", { name: /^Ana Sintética, 03\/11\/2026:/ });
    const brunoCell = roster.getByRole("button", { name: /^Bruno Sintético, 03\/11\/2026:/ });
    await expect(anaCell.locator("span").first()).toHaveText("T");
    await expect(anaCell).toHaveAttribute("data-code", /^T\d+$/);
    const originalCode = (await anaCell.getAttribute("data-code"))!;
    await anaCell.click();
    await page.getByRole("button", { name: "Marcar folga", exact: true }).click();
    await expect(page.getByRole("region", { name: "Impacto da alteração", exact: true })).not.toContainText("0 presente(s), mínimo 1");
    await page.getByRole("button", { name: "Confirmar alteração", exact: true }).click();
    await expect(anaCell.locator("span").first()).toHaveText("F");
    await expect(roster.getByRole("link", { name: /03\/11\/2026:.*cobertura/ })).toHaveCount(0);
    await roster.getByRole("button", { name: "Desfazer última alteração", exact: true }).click();
    await expect(anaCell.locator("span").first()).toHaveText("T");
    await expect(anaCell).toHaveAttribute("data-code", originalCode);
    await expect(page.locator('[data-state="saved"]')).toBeVisible();

    await anaCell.click();
    await page.getByRole("button", { name: "Alterar horário a partir deste dia", exact: true }).click();
    const changeClock = page.getByRole("region", { name: "Atribuir turno cadastrado a Ana Sintética", exact: true });
    await expect(changeClock.getByLabel("Aplicar a partir de", { exact: true })).toHaveValue("2026-11-03");
    await expect(changeClock.getByLabel("Aplicar até", { exact: true })).toHaveCount(0);
    await changeClock.getByRole("button", { name: "Fechar", exact: true }).click();

    await anaCell.click();
    await page.getByText("Trocar folga com outro dia", { exact: true }).click();
    await page.getByLabel("Colaborador para a troca", { exact: true }).selectOption(bruno.id);
    await page.getByLabel("Data para a troca", { exact: true }).selectOption("2026-11-03");
    await page.getByRole("button", { name: "Conferir troca", exact: true }).click();
    const savingSwap = page.waitForResponse(
      response =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/escalas/rascunho") &&
        response.request().postDataJSON()?.action === "SAVE" &&
        response.request().postDataJSON()?.id === imported.id,
    );
    await page.getByRole("button", { name: /^(Confirmar alteração|Aplicar com conflitos ao rascunho)$/ }).click();
    await expect(anaCell.locator("span").first()).toHaveText("F");
    await expect(brunoCell.locator("span").first()).toHaveText("T");
    await expect(brunoCell).toHaveAttribute("data-code", originalCode);
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    expect((await savingSwap).status()).toBe(200);
    const persistedResponse = await page.request.get(`/api/escalas?id=${imported.id}`);
    expect(persistedResponse.status()).toBe(200);
    const persisted: EscalaWorkspace = await persistedResponse.json();
    // A quick swap saves both assignments without opting either into future protection.
    expect(persisted.input.assignments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ employeeId: ana.id, date: "2026-11-03", kind: "OFF", locked: false }),
        expect.objectContaining({ employeeId: bruno.id, date: "2026-11-03", kind: "WORK", shiftId: ana.shiftIds[0], locked: false }),
      ]),
    );
    await page.setViewportSize({ width: 375, height: 812 });
    await openEscalasArea(page, "adjustments");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole("button", { name: "Excluir planejamento", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Excluir este planejamento?", exact: true });
    await expect(confirmation).toContainText(`Filial ${branch}`);
    await expect(confirmation).toContainText("01/11/2026 a 30/11/2026");
    await confirmation.getByRole("button", { name: "Manter planejamento", exact: true }).click();
    expect((await page.request.get(`/api/escalas?id=${imported.id}`)).status()).toBe(200);
    await page.getByRole("button", { name: "Excluir planejamento", exact: true }).click();
    const deleting = page.waitForResponse(
      response =>
        response.request().method() === "DELETE" && response.url().endsWith("/api/escalas") && response.request().postDataJSON()?.workspaceId === imported.id,
    );
    await confirmation.getByRole("button", { name: "Confirmar exclusão", exact: true }).click();
    expect((await deleting).status()).toBe(200);
    await expect(page.getByText("Planejamento e revisões excluídos. Os demais períodos foram preservados.", { exact: true })).toBeVisible();
    expect((await page.request.get(`/api/escalas?id=${imported.id}`)).status()).toBe(404);
    const list = await page.request.get("/api/escalas").then(response => response.json());
    expect(list.workspaces.some((workspace: { id: string }) => workspace.id === imported.id)).toBe(false);
  } finally {
    const response = await page.request.get(`/api/escalas?id=${original.id}`);
    if (response.status() !== 404) {
      expect(response.status()).toBe(200);
      const current: EscalaWorkspace = await response.json();
      expect(current.input.branchCode).toBe(branch);
      expect(current.status).toBe("DRAFT");
      const removed = await page.request.delete("/api/escalas", {
        headers: { origin: new URL(page.url()).origin },
        data: { workspaceId: current.id, expectedRevision: current.revision },
      });
      expect(removed.status()).toBe(200);
    }
  }
});

test("one journey controls a full FPRE136 simulation, stale outputs and actual PDF/XLSX downloads across screen sizes", async ({ page }) => {
  const listResponse = await page.request.get("/api/escalas");
  expect(listResponse.status()).toBe(200);
  const listed: { workspaces: EscalaWorkspace[] } = await listResponse.json();
  const used = new Set(listed.workspaces.map(workspace => workspace.input.branchCode));
  const branch = Array.from({ length: 90 }, (_, index) => String(index + 10)).find(code => !used.has(code));
  if (!branch) throw new Error("No unused two-digit branch is available for the isolated FPRE136 fixture");
  await page.goto("/escala");
  await (await openCreatePlanning(page)).fill(branch);
  await page.getByLabel("Nome da filial (opcional)", { exact: true }).fill("Supermercado sintético E2E");
  await fillPlanningCreationMonth(page, "2026-11");
  const creating = page.waitForResponse(response => {
    if (response.request().method() !== "POST" || !response.url().endsWith("/api/escalas/criacao")) return false;
    const request = response.request().postDataJSON();
    return request?.action === "CREATE_MONTH" && request.branchCode === branch && request.month === "2026-11";
  });
  await page.getByRole("button", { name: "Iniciar planejamento", exact: true }).click();
  const createResponse = await creating;
  expect(createResponse.status()).toBe(201);
  const created: EscalaWorkspace = await createResponse.json();
  try {
    await openEscalasArea(page, "generate");
    const journey = page.getByLabel("Jornada semanal", { exact: true });
    await expect(journey).toHaveCount(1);
    await journey.selectOption("42");
    const rows: string[][] = [
      ["0001", "-", "Empresa sintética", "Pág.:", "1"],
      ["Quadro de Horários"],
      ["", "Nome", "Cargo", "Horário"],
      [`${branch}.01 , ICARAIMA, LOJA`],
      ["Horário:", "0026", "-", "07:00 11:00 13:00 16:20"],
    ];
    for (const [registration, name, role, zero, short] of [
      ["001", "Ana Sintética", "Repositor", false, false],
      ["002", "Bruno Sintético", "Repositor", false, false],
      ["003", "Carla Sintética", "Encarregado", false, false],
      ["004", "Diego Sintético", "Gerente", true, false],
      ["005", "Eva Sintética", "Empacotador", false, true],
    ] as const) {
      rows.push([
        registration,
        "-",
        name,
        role,
        zero ? "00:00" : "07:00",
        "-",
        zero ? "00:00" : "11:00",
        zero || short ? "00:00" : "13:00",
        "-",
        zero || short ? "00:00" : "16:20",
      ]);
      rows.push([
        "Sábado:",
        zero ? "00:00" : "07:00",
        "-",
        zero ? "00:00" : "11:00",
        zero || short ? "00:00" : "13:00",
        "-",
        zero || short ? "00:00" : "16:20",
        zero ? "00:00" : "07:00",
        "0026",
      ]);
    }
    const csv = rows.map(row => row.map(value => `"${value.replaceAll('"', '""')}"`).join(",")).join("\r\n");
    await ensureSyntheticFpre136Clock(page, ["07:00", "11:00", "13:00", "16:20"]);
    await ensureSyntheticFpre136Clock(page, ["07:00", "11:00", "00:00", "00:00"]);
    await openEscalasArea(page, "team");
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    const reviewed = await previewReplacement(page, "EMPLOYEES", { name: "FPRE136-sintetico.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    expect(reviewed.preview.layout).toBe("FPRE136");
    expect(reviewed.preview.canApply).toBe(false);
    expect(reviewed.preview.blockers.map(problem => problem.code)).toEqual(["EMPLOYEE_DETAILS"]);
    const registrations = ["001", "002", "003", "004", "005"];
    expect(reviewed.preview.missingEmployeeDetails).toEqual(
      registrations.map(registration => expect.objectContaining({ registration, needsSex: true, needsAdmission: true })),
    );
    await expect(reviewed.panel.getByRole("checkbox", { name: /^Confirmo substituir/ })).toBeDisabled();
    const details = reviewed.panel.getByRole("region", { name: "Dados cadastrais pendentes", exact: true });
    for (const registration of registrations) {
      const person = details.getByRole("group", { name: new RegExp(`Matrícula ${registration}$`) });
      // Keep the original simulation's one-consecutive-Sunday limit for the synthetic team.
      await person.getByLabel("Sexo cadastral", { exact: true }).selectOption("F");
      await person.getByLabel("Data de admissão", { exact: true }).fill("2020-01-01");
    }
    const [reviewResponse] = await Promise.all([
      page.waitForResponse(response => isImportResponse(response, "PREVIEW_REPLACE")),
      reviewed.panel.getByRole("button", { name: "Conferir dados preenchidos", exact: true }).click(),
    ]);
    expect(reviewResponse.status()).toBe(200);
    const { preview } = (await reviewResponse.json()) as ImportSyncPreviewResult;
    expect(preview.layout).toBe("FPRE136");
    expect(preview.canApply).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.counts.addedPeople).toBe(5);
    const imported = (await applyReplacement(page, reviewed.panel, "EMPLOYEES")).workspace;
    expect(imported.input.employees).toEqual(
      expect.arrayContaining(registrations.map(registration => expect.objectContaining({ registration, sex: "F", activeFrom: "2020-01-01" }))),
    );
    await openEscalasArea(page, "generate");
    await journey.selectOption("40");
    await expect(page.getByText("08:00", { exact: true })).toBeVisible();
    const generating = page.waitForResponse(
      response =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/escalas/geracao") &&
        response.request().postDataJSON()?.action === "GENERATE" &&
        response.request().postDataJSON()?.id === created.id,
      { timeout: 40_000 },
    );
    await page.getByRole("button", { name: "Gerar escala e horários", exact: true }).click();
    const generatedResponse = await generating;
    expect(generatedResponse.status()).toBe(200);
    const generated = await generatedResponse.json();
    expect(["FEASIBLE", "OPTIMAL"]).toContain(generated.result.status);
    expect(generated.validation.valid).toBe(true);
    expect(generated.proposalInput.defaultWeeklyHours).toBe(40);
    expect(generated.proposalInput.policy.compensationAuthorized).toBe(false);
    expect(generated.proposalInput.policy.reviewed).toBe(false);
    expect(generated.proposalInput.employees).toHaveLength(5);
    expect(generated.proposalInput.employees.filter((person: { planningEnabled?: boolean }) => person.planningEnabled !== false)).toHaveLength(5);
    const timed = generated.proposalInput.employees.find((person: { registration: string }) => person.registration === "001");
    const shift = generated.proposalInput.shifts.find((item: { id: string }) => item.id === timed.shiftIds[0]);
    expect(timed.weeklyHours).toBe(40);
    expect(timed.sourceSchedule.weekday).toBe("07:00-11:00 / 13:00-16:20");
    expect(
      shift.segments.reduce(
        (sum: number, segment: { kind: string; start: number; end: number }) => sum + (segment.kind === "BREAK" ? 0 : segment.end - segment.start),
        0,
      ),
    ).toBe(480);
    expect(generated.proposalInput.employees.find((person: { registration: string }) => person.registration === "004").scheduleMode).toBe("UNTIMED");
    const shortPerson = generated.proposalInput.employees.find((person: { registration: string }) => person.registration === "005");
    expect(shortPerson).toMatchObject({
      planningEnabled: true,
      scheduleMode: "TIMED",
      simulationDailyMinutes: 240,
      sourceSchedule: { weekday: "07:00-11:00 / 00:00-00:00" },
    });
    const shortShiftId = shortPerson.fixedImportedShiftId;
    expect(shortShiftId).toEqual(expect.any(String));
    expect(generated.proposalInput.shifts.find((item: { id: string }) => item.id === shortShiftId)?.segments).toEqual([{ start: 420, end: 660, kind: "WORK" }]);
    const expectShortClockAndRest = (assignments: EscalaAssignment[]) => {
      const shortDays = assignments.filter(day => day.employeeId === shortPerson.id);
      const workdays = shortDays.filter(day => day.kind === "WORK");
      expect(workdays.length).toBeGreaterThan(0);
      expect(shortDays.some(day => day.kind === "OFF")).toBe(true);
      expect([...new Set(workdays.map(day => day.shiftId))]).toEqual([shortShiftId]);
    };
    expectShortClockAndRest(generated.result.assignments);
    await expect(page.getByRole("heading", { name: "Proposta pronta para revisão", exact: true })).toBeVisible();
    const saving = page.waitForResponse(
      response =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/escalas/rascunho") &&
        response.request().postDataJSON()?.action === "APPLY_PROPOSAL" &&
        response.request().postDataJSON()?.id === created.id,
    );
    await page
      .getByRole("region", { name: "Proposta pronta para revisão", exact: true })
      .getByRole("button", { name: "Aplicar proposta à grade", exact: true })
      .click();
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    const applied = await saving;
    expect(applied.status()).toBe(200);
    const saved: EscalaWorkspace = await applied.json();
    expectShortClockAndRest(saved.input.assignments);
    await expect(page.getByRole("region", { name: "Grade mensal da filial", exact: true })).toBeVisible();
    for (const format of ["PDF", "XLSX"] as const) {
      const expected = await prepareBasicExport(page, saved, format);
      const link = page.getByRole("link", { name: "Baixar " + format, exact: true });
      await expect(link).toBeVisible();
      const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15_000 }), link.click()]);
      try {
        const bytes = await downloadBytes(download);
        expect(bytes.length).toBeGreaterThan(500);
        expect(bytes.subarray(0, format === "PDF" ? 4 : 2).toString()).toBe(format === "PDF" ? "%PDF" : "PK");
        expect(bytes.equals(expected), "Downloaded " + format + " must match the export response").toBe(true);
      } finally {
        await download.delete();
      }
      await expect(page.getByRole("article", { name: `Arquivo ${format}`, exact: true }).getByText("Pronto para baixar", { exact: true })).toBeVisible();
    }
    await openEscalasArea(page, "generate");
    await journey.selectOption("42");
    await openEscalasArea(page, "roster");
    await expect(page.getByText("Proposta desatualizada.", { exact: true }).first()).toBeVisible();
    await openEscalasArea(page, "files");
    await expect(page.getByRole("link", { name: "Baixar PDF", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Gerar PDF do rascunho", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Gerar XLSX", exact: true })).toBeDisabled();
    await openEscalasArea(page, "generate");
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(journey).toBeVisible();
    }
    await openEscalasArea(page, "adjustments");
    await page.getByRole("button", { name: "Excluir planejamento", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Excluir este planejamento?", exact: true })
      .getByRole("button", { name: "Confirmar exclusão", exact: true })
      .click();
    await expect(page.getByText("Planejamento e revisões excluídos. Os demais períodos foram preservados.", { exact: true })).toBeVisible();
    expect((await page.request.get(`/api/escalas?id=${created.id}`)).status()).toBe(404);
  } finally {
    const response = await page.request.get(`/api/escalas?id=${created.id}`);
    if (response.status() !== 404) {
      expect(response.status()).toBe(200);
      const current: EscalaWorkspace = await response.json();
      expect(current.input.branchCode).toBe(branch);
      expect(current.status).toBe("DRAFT");
      const removed = await page.request.delete("/api/escalas", {
        headers: { origin: new URL(page.url()).origin },
        data: { workspaceId: created.id, expectedRevision: current.revision },
      });
      expect(removed.status()).toBe(200);
    }
  }
});

test("the December upgrade limits the draft to the month and preserves its legacy source", async ({ page }) => {
  const branch = `E2E-WEEK-${Date.now().toString(36)}`;
  await page.goto("/escala");
  const origin = new URL(page.url()).origin;
  const source = newInput(branch, "Calendário sintético E2E", "2026-12", 42);
  source.planningWeekStartsOn = "MONDAY";
  source.startDate = "2026-11-30";
  source.endDate = "2027-01-03";
  source.employees = [
    {
      ...newEmployee(42),
      id: "synthetic-calendar-person",
      registration: "SYNTHETIC-1",
      name: "Pessoa sintética",
      activeFrom: "2020-01-01",
      scheduleMode: "UNTIMED",
    },
  ];
  source.assignments = [
    { employeeId: "synthetic-calendar-person", date: "2026-12-06", kind: "OFF", locked: true },
    { employeeId: "synthetic-calendar-person", date: "2027-01-03", kind: "ABSENCE" },
  ];
  const createdResponse = await page.request.post("/api/escalas/criacao", { headers: { origin }, data: { action: "CREATE", input: source } });
  expect(createdResponse.status()).toBe(201);
  const original: EscalaWorkspace = await createdResponse.json();
  let upgraded: EscalaWorkspace | undefined;
  try {
    await page.reload();
    await selectEscalasWorkspace(page, original);
    const action = page.getByRole("button", { name: "Criar rascunho só deste mês", exact: true });
    await expect(action).toBeEnabled();
    const responsePromise = page.waitForResponse(
      response =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/escalas/criacao") &&
        response.request().postDataJSON()?.action === "UPGRADE_CALENDAR" &&
        response.request().postDataJSON()?.id === original.id &&
        response.request().postDataJSON()?.expectedRevision === original.revision,
    );
    await action.click();
    const response = await responsePromise;
    expect(response.status()).toBe(201);
    upgraded = await response.json();
    if (!upgraded) throw new Error("The explicit calendar upgrade did not return a workspace");
    expect(upgraded.id).not.toBe(original.id);
    expect(upgraded.input).toMatchObject({
      planningWeekStartsOn: "SUNDAY",
      planningCalendarSource: { workspaceId: original.id, revision: original.revision },
      startDate: "2026-12-01",
      endDate: "2026-12-31",
    });
    expect(upgraded.input.assignments).toEqual([original.input.assignments[0]]);
    const boundary = { employeeId: "synthetic-calendar-person", date: "2027-01-03", kind: "ABSENCE", locked: true } as const;
    expect(upgraded.input.employees[0].planningFuture).toEqual([boundary]);
    await openEscalasArea(page, "generate");
    const generation = page.getByRole("region", { name: "Monte uma proposta para conferir", exact: true });
    await expect(generation.getByText(/^Semana de domingo a sábado\. O domingo inicia uma nova semana\./)).toBeVisible();
    await expect(generation.getByText(/duas folgas entre 1º e 5 de dezembro/)).toBeVisible();
    const unchangedResponse = await page.request.get(`/api/escalas?id=${original.id}`);
    expect(unchangedResponse.status()).toBe(200);
    const unchanged: EscalaWorkspace = await unchangedResponse.json();
    expect(unchanged.revision).toBe(original.revision);
    expect(unchanged.input).toEqual(original.input);
    const client = structuredClone(upgraded.input);
    client.employees[0].planningFuture = [];
    // The server restores the legacy boundary. With no other changes this is an idempotent save.
    const request = { action: "SAVE", id: upgraded.id, expectedRevision: upgraded.revision, input: client };
    const unchangedSave = await page.request.post("/api/escalas/rascunho", { headers: { origin }, data: request });
    expect(unchangedSave.status()).toBe(200);
    const preserved: EscalaWorkspace = await unchangedSave.json();
    expect(preserved.revision).toBe(upgraded.revision);
    expect(preserved.input).toEqual(upgraded.input);

    client.employees[0].name = "Pessoa sintética revisada";
    const savedResponse = await page.request.post("/api/escalas/rascunho", { headers: { origin }, data: request });
    expect(savedResponse.status()).toBe(200);
    const saved: EscalaWorkspace = await savedResponse.json();
    expect(saved.revision).toBe(upgraded.revision + 1);
    expect(saved.input.employees[0].name).toBe(client.employees[0].name);
    expect(saved.input.employees[0].planningFuture).toEqual([boundary]);
    expect(saved.input.assignments).toEqual(upgraded.input.assignments);
    const reloaded: EscalaWorkspace = await (await page.request.get(`/api/escalas?id=${saved.id}`)).json();
    expect(reloaded.revision).toBe(saved.revision);
    expect(reloaded.input).toEqual(saved.input);
  } finally {
    for (const id of [upgraded?.id, original.id].filter((id): id is string => Boolean(id))) {
      const response = await page.request.get(`/api/escalas?id=${id}`);
      if (response.status() === 404) continue;
      expect(response.status()).toBe(200);
      const current: EscalaWorkspace = await response.json();
      expect((await page.request.delete("/api/escalas", { headers: { origin }, data: { workspaceId: id, expectedRevision: current.revision } })).status()).toBe(
        200,
      );
    }
  }
});
