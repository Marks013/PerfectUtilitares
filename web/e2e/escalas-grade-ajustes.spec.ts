import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { removeOwnedWorkspace, responseWorkspace } from "./escalas-access-fixtures";
import { discardOpeningPreview, openEscalasArea, selectEscalasWorkspace } from "./escalas-selection";
import { newEmployee, newInput } from "../src/components/escalas/workspace/workspace-model";
import type { EscalaWorkspace } from "../src/lib/escalas/types";

test.beforeEach(async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(180_000);
  await loginAsAdmin(page);
});

async function createDraft(page: Page, prefix: string) {
  await page.goto("/escala");
  const headers = { origin: new URL(page.url()).origin };
  const input = newInput(`${prefix}-${Date.now().toString(36)}`, "Ajustes sintéticos", "2027-01", 42);
  input.employees = ["Loja", "Padaria"].map((sector, index) => ({
    ...newEmployee(42, input.shifts[0].id),
    id: `grade-${index}`,
    registration: `G-${index}`,
    name: `Pessoa da grade ${index}`,
    sector,
    role: "Atendente",
    activeFrom: "2020-01-01",
    sex: "F" as const,
  }));
  const workspace = await responseWorkspace(await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } }), 201);
  await page.goto("/escala");
  await selectEscalasWorkspace(page, workspace);
  await discardOpeningPreview(page);
  return workspace;
}

const read = async (page: Page, workspace: EscalaWorkspace) => responseWorkspace(await page.request.get(`/api/escalas?id=${workspace.id}`));

test("shift editor, mandatory coverage and movement priorities keep typed values and save exactly what was chosen", async ({ page }) => {
  const workspace = await createDraft(page, "E2E-GRADE-AJ");
  try {
    await openEscalasArea(page, "adjustments");
    await page.getByRole("button", { name: "Turnos desta escala", exact: true }).click();
    const shifts = page.locator("#escala-advanced");
    const before = workspace.input.shifts.length;
    await shifts.getByRole("button", { name: "Adicionar turno", exact: true }).click();
    const entry = shifts.getByLabel("Entrada", { exact: true });
    await expect(entry).toHaveValue("08:00");
    await entry.fill("zz");
    await shifts.getByRole("button", { name: "Aplicar turno", exact: true }).click();
    await expect(entry).toHaveAttribute("aria-invalid", "true");
    await expect(entry).toBeFocused();
    await expect(shifts.getByRole("alert")).toHaveCount(1);
    const name = shifts.getByLabel("Nome do turno (opcional)", { exact: true });
    await name.fill("06:00 10:00 11:00 15:24");
    await expect(entry).toHaveValue("06:00");
    await expect(shifts.getByLabel("Saída para o intervalo", { exact: true })).toHaveValue("10:00");
    await expect(shifts.getByLabel("Saída final", { exact: true })).toHaveValue("15:24");
    await expect(shifts.getByRole("alert")).toHaveCount(0);
    await expect(shifts.getByRole("status")).toContainText("04:00 + 04:24 = 08:24");
    await shifts.getByRole("button", { name: "Adicionar período", exact: true }).click();
    await expect(shifts.getByRole("button", { name: /^Remover período/ })).toHaveCount(4);
    await shifts.getByRole("button", { name: "Remover período 4", exact: true }).click();
    await expect(shifts.getByRole("button", { name: /^Remover período/ })).toHaveCount(3);
    await shifts.getByRole("button", { name: "Aplicar turno", exact: true }).click();
    await expect(shifts.getByRole("button", { name: "Aplicar turno", exact: true })).toHaveCount(0);
    await expect.poll(async () => (await read(page, workspace)).input.shifts.length).toBe(before + 1);
    const added = (await read(page, workspace)).input.shifts.at(-1);
    expect(added).toMatchObject({
      name: "06:00 10:00 11:00 15:24",
      segments: [
        { start: 360, end: 600, kind: "WORK" },
        { start: 600, end: 660, kind: "BREAK" },
        { start: 660, end: 924, kind: "WORK" },
      ],
    });

    const row = shifts.getByRole("listitem").filter({ hasText: "06:00 10:00 11:00 15:24" });
    await row.getByRole("button", { name: /^Editar T/ }).click();
    await expect(name).toHaveValue("06:00 10:00 11:00 15:24");
    await name.fill("Turno da grade");
    await shifts.getByLabel("Saída final", { exact: true }).fill("15:00");
    await shifts.getByRole("button", { name: "Aplicar turno", exact: true }).click();
    await expect.poll(async () => (await read(page, workspace)).input.shifts.find(shift => shift.id === added?.id)?.name).toBe("Turno da grade");
    // Another shift opens with its own values, not the previous editor's.
    await shifts.getByRole("button", { name: "Adicionar turno", exact: true }).click();
    await expect(name).toHaveValue("");
    await shifts.getByRole("button", { name: "Cancelar", exact: true }).click();
    await shifts
      .getByRole("listitem")
      .filter({ hasText: "Turno da grade" })
      .getByRole("button", { name: /^Excluir T/ })
      .click();
    await shifts.getByRole("button", { name: "Confirmar exclusão", exact: true }).click();
    await expect.poll(async () => (await read(page, workspace)).input.shifts.length).toBe(before);

    await page.getByRole("button", { name: "Cobertura", exact: true }).click();
    const section = page.getByRole("region", { name: "Cobertura automática por setor", exact: true });
    const coverage = section.locator("details").filter({ has: page.getByText("Mínimos obrigatórios (opcional)", { exact: true }) });
    await coverage.getByText("Mínimos obrigatórios (opcional)", { exact: true }).click();
    const sector = coverage.getByLabel("Setor da cobertura", { exact: true });
    const start = coverage.getByLabel("Início da faixa (HH:MM)", { exact: true });
    const end = coverage.getByLabel("Fim da faixa (HH:MM)", { exact: true });
    const minimum = coverage.getByLabel("Mínimo de pessoas trabalhando", { exact: true });
    await sector.fill("Loja");
    await coverage.getByLabel("A partir de", { exact: true }).fill("2027-01-04");
    await coverage.getByLabel("Até", { exact: true }).fill("2027-01-10");
    await end.fill("07:00");
    await minimum.fill("2");
    const add = coverage.getByRole("button", { name: "Adicionar cobertura nas datas selecionadas", exact: true });
    await add.click();
    await expect(coverage.getByRole("alert")).toContainText("Informe setor, dias, faixa");
    await expect(sector).toHaveValue("Loja");
    await expect(end).toHaveValue("07:00");
    await expect(minimum).toHaveValue("2");
    await end.fill("12:00");
    const weekdays = coverage.getByRole("group", { name: "Dias da semana", exact: true }).getByRole("checkbox");
    await expect(weekdays).toHaveCount(7);
    for (let day = 1; day < 7; day++) await weekdays.nth(day).uncheck();
    await add.click();
    await expect(coverage.getByRole("alert")).toHaveCount(0);
    await expect
      .poll(async () => (await read(page, workspace)).input.demands.filter(demand => !demand.estimated))
      .toMatchObject([{ date: "2027-01-04", sector: "Loja", start: 480, end: 720, minimum: 2 }]);
    await add.click();
    await expect(coverage.getByRole("alert")).toContainText("Já existe cobertura");
    await expect(start).toHaveValue("08:00");
    await section.getByText(/^Conferir faixas cadastradas/).click();
    await section.getByLabel("Filtrar dia da cobertura", { exact: true }).fill("2027-01-04");
    await section.getByRole("button", { name: /^Remover faixa de 04\/01\/2027/ }).click();
    await expect.poll(async () => (await read(page, workspace)).input.demands.filter(demand => !demand.estimated).length).toBe(0);
    await expect(sector).toHaveValue("Loja");

    await section.getByText(/^Movimento da loja \(opcional\)/).click();
    const movement = section.locator("details").filter({ hasText: "Movimento da loja (opcional)" }).last();
    await expect(movement.getByLabel("A partir de", { exact: true })).toHaveValue("2027-01-01");
    await movement.getByLabel("Qual setor?", { exact: true }).selectOption("Padaria");
    await movement.getByLabel("Movimento esperado", { exact: true }).selectOption("LOW");
    await movement.getByLabel("A partir de", { exact: true }).fill("2027-01-04");
    await movement.getByLabel("Até", { exact: true }).fill("2027-01-04");
    await movement.getByRole("checkbox", { name: "Repetir em dias da semana", exact: true }).check();
    // Ticking the repetition with a single day stretches the end to the last visible day.
    await expect(movement.getByLabel("Até", { exact: true })).toHaveValue("2027-01-31");
    const include = movement.getByRole("button", { name: "Acrescentar indicação", exact: true });
    await include.click();
    await expect(movement.getByRole("alert")).toContainText("Marque ao menos um dia da semana");
    await expect(movement.getByLabel("Qual setor?", { exact: true })).toHaveValue("Padaria");
    await movement.getByRole("checkbox", { name: "Segunda", exact: true }).check();
    await include.click();
    await expect(movement.getByRole("status")).toContainText("Indicação incluída para 4 dia(s)");
    await expect.poll(async () => (await read(page, workspace)).input.movementPriorities?.length).toBe(4);
    expect((await read(page, workspace)).input.movementPriorities?.[0]).toEqual({
      startDate: "2027-01-04",
      endDate: "2027-01-04",
      level: "LOW",
      sector: "Padaria",
    });
    await movement.getByRole("button", { name: "Remover indicação de Padaria em 04/01/2027", exact: true }).click();
    await expect(movement.getByRole("status")).toContainText("Indicação removida");
    await expect.poll(async () => (await read(page, workspace)).input.movementPriorities?.length).toBe(3);
    await expect(movement.getByLabel("Movimento esperado", { exact: true })).toHaveValue("LOW");
  } finally {
    await removeOwnedWorkspace(page, workspace);
  }
});

test("draft holiday update previews, keeps refusals visible and applies once with the previewed token", async ({ page }) => {
  const workspace = await createDraft(page, "E2E-GRADE-FER");
  const preview = {
    municipality: "UMUARAMA",
    dates: [{ date: "2027-01-20", before: "NONE", after: "CLOSED" }],
    changedAssignments: 2,
    conflicts: [],
    calendar: [{ date: "2027-01-20", name: "Feriado sintético", state: "CLOSED" }],
    impactToken: "a".repeat(64),
  };
  const sent: { action: string; impactToken?: string; expectedRevision: number }[] = [];
  let answer: { status?: number; json: unknown } = { json: { ...preview, impactToken: "incomplete" } };
  let release: (() => void) | undefined;
  let held = false;
  try {
    await page.route("**/api/escalas/feriados/rascunho", async route => {
      sent.push(route.request().postDataJSON());
      if (held)
        await new Promise<void>(resolve => {
          release = resolve;
        });
      await route.fulfill(answer);
    });
    await openEscalasArea(page, "review");
    const panel = page.getByRole("region", { name: "Feriados do rascunho", exact: true });
    const consult = panel.getByRole("button", { name: "Conferir feriados", exact: true });
    await consult.click();
    await expect(panel.getByRole("alert")).toContainText("A prévia dos feriados veio incompleta");
    await expect(panel.getByRole("alert")).toBeFocused();
    answer = { json: preview };
    await consult.click();
    await expect(panel.getByRole("heading", { name: "Prévia dos feriados · Umuarama-PR" })).toBeFocused();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(panel).toContainText("20/01/2027 · Feriado sintético");
    answer = { status: 409, json: { error: { code: "E2E", message: "Calendário mudou durante o teste." } } };
    const apply = panel.getByRole("button", { name: "Atualizar só os feriados", exact: true });
    await apply.click();
    await expect(panel.getByRole("alert")).toContainText("Calendário mudou durante o teste.");
    await expect(apply).toHaveCount(0);
    answer = { json: preview };
    await consult.click();
    await expect(apply).toBeVisible();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    held = true;
    answer = { json: { workspace: { ...workspace, revision: workspace.revision + 1 } } };
    await apply.dblclick();
    await expect(panel.getByRole("button", { name: "Atualizando feriados…", exact: true })).toBeDisabled();
    await expect.poll(() => Boolean(release)).toBe(true);
    release?.();
    await expect(panel.getByRole("heading", { name: "Prévia dos feriados · Umuarama-PR" })).toHaveCount(0);
    expect(sent.map(command => command.action)).toEqual(["PREVIEW", "PREVIEW", "APPLY", "PREVIEW", "APPLY"]);
    expect(sent.at(-1)).toMatchObject({ impactToken: preview.impactToken, expectedRevision: workspace.revision });
    held = false;
    answer = { json: { ...preview, conflicts: [{ date: "2027-01-20", reason: "Existe trabalho bloqueado no teste." }] } };
    await consult.click();
    await expect(panel).toContainText("Existe trabalho bloqueado no teste.");
    await expect(apply).toHaveCount(0);
    answer = { json: { ...preview, dates: [], changedAssignments: 0 } };
    await consult.click();
    await expect(panel).toContainText("O rascunho já segue o calendário deste período.");
    await expect(apply).toHaveCount(0);
  } finally {
    await page.unroute("**/api/escalas/feriados/rascunho");
    await removeOwnedWorkspace(page, workspace);
  }
});

test("municipal calendars keep local adjustments until the impact is reviewed and saved once", async ({ page }) => {
  const settings = {
    UMUARAMA: { holidayDates: [] as string[], closedDates: [] as string[] },
    ICARAIMA: { holidayDates: [] as string[], closedDates: [] as string[] },
  };
  const denials = { UMUARAMA: [], ICARAIMA: [] };
  const view = (revision: number, value: unknown = settings) => ({ json: { revision, settings: value, writesEnabled: true, holidayWorkDenials: denials } });
  const sent: { method: string; body: unknown }[] = [];
  let answer: { status?: number; json: unknown } = { status: 500, json: { error: { message: "Calendário indisponível no teste." } } };
  await page.route(/\/api\/escalas\/feriados$/, async route => {
    sent.push({ method: route.request().method(), body: route.request().postDataJSON() });
    await route.fulfill(answer);
  });
  await page.goto("/admin/escalas/feriados");
  await expect(page.getByRole("alert").filter({ hasText: "Calendário indisponível no teste." })).toBeVisible();
  // The access boundary may remount the screen once while it opens, so the automatic reads are counted, not fixed.
  const opening = sent.length;
  answer = view(8);
  await page.getByRole("button", { name: "Consultar calendários", exact: true }).click();
  const year = page.getByLabel("Ano do calendário", { exact: true });
  const date = page.getByLabel("Data do ajuste", { exact: true });
  await expect(date).toBeVisible();
  await year.fill("27");
  await expect(page.getByText("Informe um ano de 1900 a 2099.")).toBeVisible();
  await year.fill("2027");
  await page.getByLabel("Município do calendário", { exact: true }).selectOption("ICARAIMA");
  const add = page.getByRole("button", { name: "Adicionar data", exact: true });
  await expect(add).toBeDisabled();
  await date.fill("2027-07-24");
  await add.click();
  await expect(date).toHaveValue("");
  await date.fill("2027-07-24");
  await add.click();
  await expect(page.getByText("Já existe um ajuste para esta data neste município.")).toBeVisible();
  await expect(date).toBeFocused();
  await expect(date).toHaveValue("2027-07-24");
  await page.getByRole("checkbox", { name: "Fechar em 24/07/2027", exact: true }).check();
  const permit = page.getByRole("checkbox", { name: "Permitir lançar trabalho em 24/07/2027", exact: true });
  await expect(permit).toBeChecked();
  await permit.uncheck();
  // Window focus must not re-read the calendar behind the local edit.
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(permit).not.toBeChecked();
  answer = {
    json: {
      revision: 8,
      drafts: [],
      publications: [],
      changes: [{ municipality: "ICARAIMA", date: "2027-07-24", name: "Feriado cadastrado", before: "NO_HOLIDAY", after: "CLOSED_HOLIDAY" }],
    },
  };
  await page.getByRole("button", { name: "Conferir impacto", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Impacto das alterações" })).toBeFocused();
  await expect(page.getByText("bloquear lançamento de trabalho")).toBeVisible();
  const save = page.getByRole("button", { name: "Salvar calendários da empresa", exact: true });
  // A further edit invalidates the reviewed impact.
  await permit.check();
  await expect(save).toHaveCount(0);
  await permit.uncheck();
  await page.getByRole("button", { name: "Conferir impacto", exact: true }).click();
  await expect(save).toBeVisible();
  const reviews = sent.length;
  const updated = { ...settings, ICARAIMA: { holidayDates: ["2027-07-24"], closedDates: ["2027-07-24"] } };
  answer = { json: { revision: 9, settings: updated, writesEnabled: true, holidayWorkDenials: { ...denials, ICARAIMA: ["2027-07-24"] } } };
  await page.getByRole("button", { name: "Salvar calendários da empresa", exact: true }).dblclick();
  await expect(page.getByRole("status").filter({ hasText: "Calendários atualizados." })).toBeVisible();
  const command = { expectedRevision: 8, settings: updated, holidayWorkChanges: [{ municipality: "ICARAIMA", date: "2027-07-24", allowed: false }] };
  const writes = sent.slice(opening);
  expect(writes.map(item => item.method)).toEqual(["GET", "POST", "POST", "PUT"]);
  expect(sent.length).toBe(reviews + 1);
  expect(writes[1].body).toEqual(command);
  expect(writes[3].body).toEqual(command);

  await date.fill("2027-07-26");
  await add.click();
  await expect(page.getByRole("status").filter({ hasText: "Calendários atualizados." })).toHaveCount(0);
  answer = { status: 409, json: { error: { message: "A revisão mudou no teste." } } };
  await page.getByRole("button", { name: "Conferir impacto", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "A revisão mudou no teste." })).toBeVisible();
  await expect(page.getByText("26/07/2027").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Conferir impacto", exact: true })).toBeDisabled();
  await expect(save).toHaveCount(0);
  const reload = page.getByRole("button", { name: "Recarregar configuração e descartar edição local", exact: true });
  answer = view(9, updated);
  await reload.click();
  await expect(reload).toHaveCount(0);
  await expect(page.getByText("26/07/2027")).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "A revisão mudou no teste." })).toHaveCount(0);
  await expect(year).toHaveValue("2027");

  answer = { json: { revision: 9, settings: updated, writesEnabled: false, holidayWorkDenials: denials } };
  await page.reload();
  await expect(page.getByText(/Somente consulta/).first()).toBeVisible();
  await page.getByLabel("Município do calendário", { exact: true }).selectOption("ICARAIMA");
  await year.fill("2027");
  await expect(page.getByText("24/07/2027").first()).toBeVisible();
  for (const name of ["Adicionar data", "Remover ajuste", "Conferir impacto", "Salvar calendários da empresa"]) {
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  }
});
