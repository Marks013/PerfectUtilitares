import type { Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { ensureSyntheticFpre136Clock, removeOwnedWorkspace, responseWorkspace } from "./escalas-access-fixtures";
import { discardOpeningPreview, openEscalasArea, revealEscalasControl, selectEscalasWorkspace } from "./escalas-selection";
import { newEmployee, newInput } from "../src/components/escalas/workspace/workspace-model";

const workforce = "/api/escalas/workforce";

test.beforeEach(async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(180_000);
  await loginAsAdmin(page);
});

/** A linked draft needs the branch in the personnel base, so synthetic people are imported first. */
async function seedBase(page: Page, branch: string, registration: string) {
  const headers = { origin: new URL(page.url()).origin };
  await ensureSyntheticFpre136Clock(page, ["07:10", "11:10", "12:10", "15:30"]);
  const prior = await page.request.get(`${workforce}?branchCode=${branch}`);
  expect(prior.status()).toBe(200);
  const { sourceCompanyCode = "1" } = (await prior.json()) as { sourceCompanyCode?: string };
  const buffer = Buffer.from(
    [
      `"${sourceCompanyCode}","-","Empresa sintética","Pág.:","1"`,
      '"Quadro de Horários"',
      '"","Nome","Cargo","Horário"',
      `"${branch}.01 , FILIAL, Loja"`,
      '"Horário:","101","-","Curto"',
      `"${registration}","-","Pessoa base ${registration}","Atendente","07:10","-","11:10","12:10","-","15:30"`,
      '"Sábado:","07:10","-","11:10","12:10","-","15:30"',
    ].join("\r\n"),
    "utf8",
  );
  const employeeDetails = [{ branchCode: branch, registration, sex: "F", activeFrom: "2020-01-01" }];
  const send = (command: Record<string, unknown>) =>
    page.request.post(workforce, {
      headers,
      multipart: {
        command: JSON.stringify({ purpose: "EMPLOYEES", sourceCompanyCode, employeeDetails, ...command }),
        file: { name: "equipe-sintetica.csv", mimeType: "text/csv", buffer },
      },
    });
  const response = await send({ action: "IMPORT_PREVIEW" });
  expect(response.status()).toBe(200);
  const { preview } = (await response.json()) as { preview: { revision: number; impactHash: string; changed: boolean; requiresRemovalConfirmation?: boolean } };
  if (preview.changed) {
    const applied = await send({
      action: "IMPORT_APPLY",
      expectedRevision: preview.revision,
      impactHash: preview.impactHash,
      ...(preview.requiresRemovalConfirmation ? { confirmRemovals: true } : {}),
    });
    expect(applied.status()).toBe(200);
  }
  return headers;
}

const written = (page: Page) => page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === workforce);
const refuse = (page: Page, message: string) =>
  page.route(`**${workforce}`, route =>
    route.request().method() === "POST" ? route.fulfill({ status: 409, json: { error: { code: "E2E", message } } }) : route.fallback(),
  );

test("grid absences go to the branch base and the default clock is searched, reviewed and saved", async ({ page }) => {
  await page.goto("/escala");
  const stamp = String(Date.now()).slice(-6);
  const branch = "73",
    registration = `73${stamp}`,
    name = `Pessoa base ${registration}`;
  const headers = await seedBase(page, branch, registration);
  // The monthly creation brings the branch team from the base into the draft.
  const created = await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE_MONTH", branchCode: branch, month: "2027-02" } });
  expect([200, 201]).toContain(created.status());
  let workspace = await responseWorkspace(created, created.status());
  const [person] = workspace.input.employees;
  expect(person.registration).toBe(registration);
  workspace = await responseWorkspace(
    await page.request.post("/api/escalas/rascunho", {
      headers,
      data: {
        action: "SAVE",
        id: workspace.id,
        expectedRevision: workspace.revision,
        input: { ...workspace.input, assignments: [{ employeeId: person.id, date: "2027-02-01", kind: "OFF", locked: false }] },
      },
    }),
  );
  const commands: Record<string, unknown>[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === workforce) commands.push(request.postDataJSON());
  });
  try {
    await page.goto("/escala");
    await selectEscalasWorkspace(page, workspace);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "roster");
    const cell = (date: number) => page.getByRole("button", { name: new RegExp(`^${name}, ${String(date).padStart(2, "0")}/02/2027:`) });
    const editor = page.locator("#escala-day-editor");
    let failRead = true;
    await page.route(`**${workforce}?*`, route =>
      failRead ? route.fulfill({ status: 409, json: { error: { code: "E2E", message: "Base indisponível no teste." } } }) : route.fallback(),
    );
    await cell(10).click();
    await page.getByText("Lançar afastamento", { exact: true }).click();
    const details = page.locator("details").filter({ has: page.getByText("Lançar afastamento", { exact: true }) });
    await expect(details.getByRole("alert")).toContainText("Base indisponível no teste.");
    failRead = false;
    await details.getByRole("button", { name: "Tentar novamente", exact: true }).click();
    const absence = page.getByRole("form", { name: "Afastamento deste colaborador", exact: true });
    const end = absence.getByLabel("Último dia do afastamento", { exact: true });
    const reason = absence.getByLabel("Motivo do afastamento", { exact: true });
    const save = absence.getByRole("button", { name: "Salvar afastamento", exact: true });
    await expect(absence.getByLabel("Início do afastamento", { exact: true })).toHaveValue("2027-02-10");
    await end.fill("2027-02-12");
    await reason.selectOption("VACATION");
    await refuse(page, "A base mudou durante o teste.");
    await save.click();
    await expect(absence.getByRole("alert")).toContainText("A base mudou durante o teste.");
    await expect(end).toHaveValue("2027-02-12");
    await expect(reason).toHaveValue("VACATION");
    await page.unroute(`**${workforce}`);
    let response = written(page);
    await save.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    expect((await response).status()).toBe(200);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toMatchObject({
      action: "SET_ABSENCE",
      branchCode: branch,
      registration,
      startDate: "2027-02-10",
      endDate: "2027-02-12",
      reason: "VACATION",
    });

    // A period that already exists in the base comes back filled in, is corrected and then removed.
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    if (await editor.isVisible()) await editor.getByRole("button", { name: /^(Cancelar edição|Fechar consulta)$/ }).click();
    const revision = ((await (await page.request.get(`${workforce}?branchCode=${branch}`)).json()) as { revision: number }).revision;
    expect(
      (
        await page.request.post(workforce, {
          headers,
          data: {
            action: "SET_ABSENCE",
            branchCode: branch,
            expectedRevision: revision,
            registration,
            startDate: "2027-02-24",
            endDate: "2027-02-25",
            reason: "VACATION",
          },
        })
      ).status(),
    ).toBe(200);
    const openBase = async () => {
      if (!(await editor.isVisible())) await cell(24).click();
      const summary = editor.locator("xpath=..").getByText("Lançar afastamento", { exact: true });
      await expect(summary).toBeVisible();
      if (!(await absence.isVisible())) await summary.click();
      await expect(absence).toBeVisible();
    };
    await openBase();
    await expect(end).toHaveValue("2027-02-25");
    await expect(reason).toHaveValue("VACATION");
    await absence.getByRole("checkbox", { name: "Sem data de retorno", exact: true }).check();
    await expect(end).toBeDisabled();
    await expect(end).toHaveValue("");
    await absence.getByRole("checkbox", { name: "Sem data de retorno", exact: true }).uncheck();
    await expect(end).toHaveValue("2027-02-25");
    await end.fill("2027-02-26");
    await absence.getByRole("button", { name: "Excluir afastamento", exact: true }).click();
    await expect(end).toBeDisabled();
    await absence.getByRole("button", { name: "Manter afastamento", exact: true }).click();
    await expect(end).toHaveValue("2027-02-26");
    response = written(page);
    await save.click();
    expect((await response).request().postDataJSON()).toMatchObject({
      action: "SET_ABSENCE",
      startDate: "2027-02-24",
      endDate: "2027-02-26",
      previousStartDate: "2027-02-24",
      reason: "VACATION",
    });
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    if (await editor.isVisible()) await editor.getByRole("button", { name: /^(Cancelar edição|Fechar consulta)$/ }).click();

    // The base change reopens the automatic rest suggestion, which locks absences until it is discarded.
    await discardOpeningPreview(page);
    await page.getByRole("button", { name: "Selecionar dias de afastamento", exact: true }).click();
    await cell(17).click();
    await cell(19).click();
    // A period the base already holds inside the selection is reported and nothing is written.
    await page.route(`**${workforce}?*`, async route => {
      const current = await route.fetch();
      const body = (await current.json()) as { absences: Record<string, unknown>[] };
      await route.fulfill({
        response: current,
        json: { ...body, absences: [...body.absences, { registration, startDate: "2027-02-18", endDate: null, source: "FPHI105" }] },
      });
    });
    const review = page.getByRole("button", { name: "Conferir dias selecionados", exact: true });
    await review.click();
    await expect(page.getByRole("alert").filter({ hasText: "coincide com o período selecionado" })).toBeVisible();
    await expect(page.getByRole("form", { name: "Confirmar afastamento em lote", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Voltar à seleção", exact: true }).click();
    await page.unroute(`**${workforce}?*`);
    await review.click();
    const bulk = page.getByRole("form", { name: "Confirmar afastamento em lote", exact: true });
    await expect(bulk).toContainText("Base Global da filial");
    const confirm = bulk.getByRole("button", { name: "Confirmar afastamento", exact: true });
    const bulkReason = bulk.getByLabel("Motivo do afastamento", { exact: true });
    await bulkReason.selectOption("VACATION");
    await refuse(page, "Lote recusado no teste.");
    await confirm.click();
    await expect(bulk.getByRole("alert")).toContainText("Lote recusado no teste.");
    await expect(bulkReason).toHaveValue("VACATION");
    await page.unroute(`**${workforce}`);
    const before = commands.length;
    response = written(page);
    await confirm.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    expect((await response).request().postDataJSON()).toMatchObject({
      action: "SET_ABSENCE",
      startDate: "2027-02-17",
      endDate: "2027-02-19",
      reason: "VACATION",
    });
    await expect(bulk).toHaveCount(0);
    expect(commands).toHaveLength(before + 1);
    await expect(page.locator('[data-state="saved"]')).toBeVisible();

    // Default clock, from the person's record on the team screen.
    await openEscalasArea(page, "team");
    const clockButton = page.getByRole("button", { name: `Alterar horário de ${name}`, exact: true });
    await revealEscalasControl(clockButton);
    await clockButton.click();
    const drawer = page.getByRole("dialog", { name, exact: true });
    await drawer.getByRole("radio", { name: "Horário padrão, para todos os meses", exact: true }).check();
    const hours = drawer.getByRole("region", { name: "Horários do colaborador", exact: true });
    const search = hours.getByLabel("Buscar no catálogo global", { exact: true });
    const find = hours.getByRole("button", { name: "Buscar horários", exact: true });
    // Same 07:20 as the imported reduced journey, so the clock is compatible.
    const marks = ["09:00", "13:00", "14:00", "17:20"] as const;
    const added = await ensureSyntheticFpre136Clock(page, [...marks]);
    let failSearch = true;
    const searches: string[] = [];
    await page.route(/\/api\/escalas\/turnos\?/, route => {
      searches.push(route.request().url());
      return failSearch ? route.fulfill({ status: 409, json: { error: { code: "E2E", message: "Catálogo indisponível no teste." } } }) : route.fallback();
    });
    await search.fill(marks.join(" "));
    await find.click();
    await expect(hours.getByRole("alert")).toContainText("Catálogo indisponível no teste.");
    await expect(hours.getByRole("alert")).toBeFocused();
    await expect(search).toHaveValue(marks.join(" "));
    // The failure stays readable while the search is corrected.
    await search.fill(marks.join(" ") + " ");
    await expect(hours.getByRole("alert")).toContainText("Catálogo indisponível no teste.");
    await search.fill(marks.join(" "));
    failSearch = false;
    await find.click();
    await expect(hours.getByRole("alert")).toHaveCount(0);
    const option = hours.getByRole("radio", { name: new RegExp(`^${added.code} · `) });
    await option.check();
    await hours.getByRole("button", { name: "Conferir horário padrão", exact: true }).click();
    await expect(hours.getByRole("status").filter({ hasText: `Salvar ${added.code} ` })).toBeVisible();
    // Changing the search discards the choice and the list.
    await search.fill(marks.join(" ") + " ");
    await expect(option).toHaveCount(0);
    await find.click();
    await expect(option).not.toBeChecked();
    await option.check();
    await hours.getByRole("button", { name: "Conferir horário padrão", exact: true }).click();
    await refuse(page, "Horário recusado no teste.");
    const confirmClock = hours.getByRole("button", { name: "Confirmar horário padrão", exact: true });
    await confirmClock.click();
    await expect(drawer.getByRole("alert").filter({ hasText: "Horário recusado no teste." })).toBeVisible();
    await expect(option).toBeChecked();
    await page.unroute(`**${workforce}`);
    response = written(page);
    await confirmClock.click();
    expect((await response).request().postDataJSON()).toMatchObject({
      action: "SET_PERSON_SHIFT",
      registration,
      catalogCode: added.code,
      expectedMarkings: [...marks],
    });
    await expect(drawer.getByRole("status").filter({ hasText: "Horário padrão salvo." })).toBeVisible();
    await expect(confirmClock).toHaveCount(0);
    expect(searches.length).toBeLessThanOrEqual(4);

    // Further pages are appended without losing the choice; searching again starts over from the first page.
    await page.unroute(/\/api\/escalas\/turnos\?/);
    const entry = (code: number, archived = false) => ({ code, name: String(code), markings: [...marks], archived });
    const pages: string[] = [];
    await page.route(/\/api\/escalas\/turnos\?/, route => {
      const url = new URL(route.request().url());
      pages.push(url.search);
      return route.fulfill({
        json: url.searchParams.has("cursor")
          ? { entries: [entry(9002)], pageSize: 100, nextCursor: null }
          : { entries: [entry(9001), entry(9003, true)], pageSize: 100, nextCursor: "9001" },
      });
    });
    const paged = (code: number) => hours.getByRole("radio", { name: new RegExp(`^${code} · `) });
    await search.fill("900");
    await find.click();
    await paged(9001).check();
    await expect(paged(9003)).toHaveCount(0);
    await hours.getByRole("button", { name: "Carregar mais horários", exact: true }).click();
    await expect(paged(9002)).toBeVisible();
    await expect(paged(9001)).toBeChecked();
    await expect(hours.getByRole("button", { name: "Carregar mais horários", exact: true })).toHaveCount(0);
    expect(pages).toEqual([`?branchCode=${branch}&search=900&limit=100`, `?branchCode=${branch}&search=900&limit=100&cursor=9001`]);
    await find.click();
    await expect(paged(9002)).toHaveCount(0);
    await expect(paged(9001)).not.toBeChecked();
    expect(pages).toHaveLength(3);

    await drawer.getByText("Cadastrar horário no catálogo global", { exact: true }).click();
    const creation = drawer.getByLabel("Marcações do horário", { exact: true });
    const check = drawer.getByRole("button", { name: "Conferir novo horário", exact: true });
    await expect(check).toBeDisabled();
    await creation.fill("08:00 07:00");
    await check.click();
    await expect(drawer.getByRole("alert").filter({ hasText: "Informe as marcações em ordem" })).toBeVisible();
    await creation.fill("09:00 13:00 14:00 18:00");
    await expect(drawer.getByRole("alert").filter({ hasText: "Informe as marcações em ordem" })).toHaveCount(0);
    await check.click();
    await expect(drawer.getByRole("status").filter({ hasText: "Cadastrar 09:00–13:00 / 14:00–18:00" })).toBeVisible();
    await drawer.getByRole("button", { name: "Voltar", exact: true }).click();
    await expect(creation).toHaveValue("09:00 13:00 14:00 18:00");
    await check.click();
    response = written(page);
    await drawer.getByRole("button", { name: "Confirmar cadastro do horário", exact: true }).click();
    expect((await response).request().postDataJSON()).toMatchObject({
      action: "CREATE_BRANCH_SHIFT",
      markings: ["09:00", "13:00", "14:00", "18:00"],
      confirm: true,
    });
    await expect(creation).toHaveValue("");
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await removeOwnedWorkspace(page, workspace);
  }
});

test("a clock change from a date is searched, previewed and applied once for the saved revision", async ({ page }) => {
  await page.goto("/escala");
  const headers = { origin: new URL(page.url()).origin };
  const marks = ["08:00", "12:00", "14:00", "18:24"] as const;
  const added = await ensureSyntheticFpre136Clock(page, [...marks]);
  const input = newInput(`E2E-GRADE-TROCA-${Date.now().toString(36)}`, "Troca sintética", "2027-01", 42);
  input.employees = [
    {
      ...newEmployee(42, input.shifts[0].id),
      id: "troca",
      registration: "T-1",
      name: "Pessoa da troca",
      sector: "Loja",
      role: "Atendente",
      activeFrom: "2020-01-01",
      sex: "F",
    },
  ];
  input.assignments = [{ employeeId: "troca", date: "2027-01-06", kind: "WORK", shiftId: input.shifts[0].id }];
  const workspace = await responseWorkspace(await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } }), 201);
  try {
    await page.goto("/escala");
    await selectEscalasWorkspace(page, workspace);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "roster");
    let failOptions = true,
      hold = false,
      release: (() => void) | undefined,
      refusePreview = true;
    const posted: Record<string, unknown>[] = [];
    await page.route(/\/api\/escalas\/turnos\/opcoes/, route =>
      failOptions ? route.fulfill({ status: 500, json: { error: { code: "E2E", message: "Turnos indisponíveis no teste." } } }) : route.fallback(),
    );
    await page.route(/\/api\/escalas\/turnos$/, async route => {
      if (route.request().method() !== "POST") return route.fallback();
      posted.push(route.request().postDataJSON());
      if (hold)
        await new Promise<void>(resolve => {
          release = resolve;
        });
      if (refusePreview) return route.fulfill({ status: 409, json: { error: { code: "E2E", message: "Revisão recusada no teste." } } }).catch(() => undefined);
      return route.fallback();
    });
    await page.getByRole("button", { name: /^Pessoa da troca, 06\/01\/2027:/ }).click();
    await page.getByRole("button", { name: "Alterar horário a partir deste dia", exact: true }).click();
    const swap = page.getByRole("region", { name: "Atribuir turno cadastrado a Pessoa da troca", exact: true });
    await expect(swap.getByRole("heading", { name: "Alterar horário", exact: true })).toBeFocused();
    await expect(swap.getByRole("alert")).toContainText("Turnos indisponíveis no teste.");
    failOptions = false;
    // Cancelling the wait for the list leaves the retry available.
    let releaseOptions: (() => void) | undefined;
    const slow = async (route: Route) => {
      await new Promise<void>(resolve => {
        releaseOptions = resolve;
      });
      await route.fallback().catch(() => undefined);
    };
    await page.route(/\/api\/escalas\/turnos\/opcoes/, slow);
    await swap.getByRole("button", { name: "Consultar turnos permitidos novamente", exact: true }).click();
    await swap.getByRole("button", { name: "Cancelar espera", exact: true }).click();
    await expect(swap.getByRole("alert")).toContainText("Espera cancelada.");
    releaseOptions?.();
    await page.unroute(/\/api\/escalas\/turnos\/opcoes/, slow);
    await swap.getByRole("button", { name: "Consultar turnos permitidos novamente", exact: true }).click();
    await expect(swap.getByRole("alert")).toHaveCount(0);
    const from = swap.getByLabel("Aplicar a partir de", { exact: true });
    const search = swap.getByLabel("Buscar horário pelo código ou pelas horas", { exact: true });
    await expect(from).toHaveValue("2027-01-06");
    const option = swap.getByRole("radio", { name: new RegExp(`^${added.code} · `) });
    const preview = swap.getByRole("button", { name: "Conferir troca de turno", exact: true });
    await expect(preview).toBeDisabled();
    // Further pages are appended only when they continue the same list.
    let repeated = true;
    const options = /\/api\/escalas\/turnos\/opcoes/;
    const paginate = async (route: Route) => {
      const url = new URL(route.request().url());
      const next = url.searchParams.get("cursor") !== "0";
      url.searchParams.set("cursor", "0");
      const current = await route.fetch({ url: url.toString() });
      const body = (await current.json()) as { entries: { code: number }[]; validatorEntries?: unknown[] };
      const [first] = body.entries;
      await route.fulfill({
        response: current,
        json: { ...body, nextCursor: next ? null : "1", ...(next ? { validatorEntries: [], entries: [repeated ? first : { ...first, code: 9999 }] } : {}) },
      });
    };
    await page.route(options, paginate);
    const byCode = String(added.code);
    await search.fill(byCode);
    await option.check();
    const more = swap.getByRole("button", { name: "Carregar mais turnos", exact: true });
    await more.click();
    await expect(swap.getByRole("alert")).toContainText("A lista mudou durante a paginação.");
    await expect(option).toBeChecked();
    repeated = false;
    await more.click();
    await expect(swap.getByRole("radio", { name: /^9999 · / })).toBeVisible();
    await expect(swap.getByRole("alert")).toHaveCount(0);
    await expect(option).toBeChecked();
    await expect(more).toHaveCount(0);
    await page.unroute(options, paginate);
    await search.fill("99999999");
    await expect(swap.getByRole("status").filter({ hasText: "Nenhum turno encontrado." })).toBeVisible();
    await search.fill(String(added.code));
    await option.check();
    await from.fill("2026-12-01");
    await expect(swap.getByText("Escolha uma data inicial dentro do vínculo neste planejamento.")).toBeVisible();
    await expect(option).toHaveCount(0);
    // A start after the only working day keeps the later removal applicable.
    await from.fill("2027-01-08");
    await expect(search).toHaveValue(String(added.code));
    await expect(option).not.toBeChecked();
    await option.check();
    // Refused preview: the error takes focus and the choice stays.
    await preview.click();
    const alert = swap.getByRole("alert", { name: "Problemas na atribuição de turno", exact: true });
    await expect(alert).toContainText("Revisão recusada no teste.");
    await expect(alert).toBeFocused();
    await expect(option).toBeChecked();
    // Cancelling the wait abandons the answer.
    hold = true;
    await preview.click();
    await expect(swap.getByRole("status").filter({ hasText: "Conferindo efeito da atribuição…" })).toBeVisible();
    await swap.getByRole("button", { name: "Cancelar espera", exact: true }).click();
    await expect(alert).toContainText("Espera cancelada.");
    hold = false;
    refusePreview = false;
    release?.();
    await expect(swap.getByRole("heading", { name: "Conferir troca de turno", exact: true })).toHaveCount(0);
    await preview.click();
    const review = swap.getByRole("heading", { name: "Conferir troca de turno", exact: true });
    await expect(review).toBeFocused();
    await expect(alert).toHaveCount(0);
    await swap.getByRole("button", { name: "Voltar à escolha", exact: true }).click();
    await expect(search).toBeFocused();
    await expect(option).toBeChecked();
    await preview.click();
    await expect(review).toBeFocused();
    const before = posted.length;
    const apply = swap.getByRole("button", { name: "Salvar troca de turno", exact: true });
    await apply.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect(swap).toHaveCount(0);
    expect(posted).toHaveLength(before + 1);
    expect(posted.at(-1)).toMatchObject({
      action: "APPLY_SWAP",
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
      employeeId: "troca",
      catalogCode: added.code,
      effectiveFrom: "2027-01-08",
      confirm: true,
    });
    const saved = await responseWorkspace(await page.request.get(`/api/escalas?id=${workspace.id}`));
    expect(saved.revision).toBe(workspace.revision + 1);
    expect(saved.input.employees[0].manualShiftOverrides).toMatchObject([{ catalogCode: added.code, effectiveFrom: "2027-01-08" }]);

    // The saved change can be reviewed and removed, returning to the reference clock.
    await page.getByRole("button", { name: /^Pessoa da troca, 06\/01\/2027:/ }).click();
    await page.getByRole("button", { name: "Alterar horário a partir deste dia", exact: true }).click();
    const restore = swap.getByRole("button", { name: /^Conferir remoção de 08\/01\/2027/ });
    const removal = swap.getByRole("heading", { name: "Conferir remoção da alteração manual", exact: true });
    // A review of another period is never offered for confirmation.
    const otherPeriod = async (route: Route) => {
      const current = await route.fetch();
      await route.fulfill({ response: current, json: { ...(await current.json()), effectiveFrom: "2027-01-09" } });
    };
    await page.route(/\/api\/escalas\/turnos$/, otherPeriod);
    await restore.click();
    await expect(alert).toContainText("A prévia não corresponde à alteração manual escolhida.");
    await expect(removal).toHaveCount(0);
    await page.unroute(/\/api\/escalas\/turnos$/, otherPeriod);
    // A refused removal has to be reviewed again.
    await restore.click();
    await expect(removal).toBeFocused();
    refusePreview = true;
    await swap.getByRole("button", { name: "Confirmar remoção da alteração manual", exact: true }).click();
    await expect(alert).toContainText("Revisão recusada no teste. Atualize a revisão e confira novamente.");
    await expect(removal).toHaveCount(0);
    refusePreview = false;
    await restore.click();
    await expect(removal).toBeFocused();
    await expect(alert).toHaveCount(0);
    await swap.getByRole("button", { name: "Confirmar remoção da alteração manual", exact: true }).click();
    await expect(swap).toHaveCount(0);
    expect((await responseWorkspace(await page.request.get(`/api/escalas?id=${workspace.id}`))).input.employees[0].manualShiftOverrides ?? []).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await removeOwnedWorkspace(page, await responseWorkspace(await page.request.get(`/api/escalas?id=${workspace.id}`)));
  }
});
