import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { ensureSyntheticFpre136Clock, removeOwnedWorkspace, responseWorkspace } from "./escalas-access-fixtures";
import { discardOpeningPreview, openEscalasArea, revealEscalasControl, selectEscalasWorkspace } from "./escalas-selection";
import { newEmployee, newInput } from "../src/components/escalas/workspace/workspace-model";
import { escalaCommandUrl } from "../src/lib/escalas/workspace/command-url";

const workforce = "/api/escalas/workforce";

/** A linked draft needs the branch in the personnel base, so one synthetic person is imported first. */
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

test("base person forms create, correct, keep typed values on refusal, register absences and dismiss", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(180_000);
  await loginAsAdmin(page);
  await page.goto("/escala");
  const stamp = String(Date.now()).slice(-6);
  const branch = "77",
    seeded = `77${stamp}`,
    registration = `78${stamp}`;
  const headers = await seedBase(page, branch, seeded);
  const input = newInput(branch, `Filial equipe ${stamp}`, "2026-12", 42);
  const workspace = await responseWorkspace(await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } }), 201);
  const written = () => page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === workforce);
  try {
    await page.goto("/escala");
    await selectEscalasWorkspace(page, workspace);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "team");

    const include = page.getByRole("button", { name: "Incluir pessoa", exact: true });
    await revealEscalasControl(include);
    await include.click();
    const creation = page.getByRole("dialog", { name: "Incluir pessoa", exact: true });
    await creation.getByLabel("Matrícula", { exact: true }).fill(registration);
    await creation.getByLabel("Nome", { exact: true }).fill("Pessoa nova sintética");
    await creation.getByLabel("Setor", { exact: true }).fill("Loja");
    await creation.getByLabel("Cargo", { exact: true }).fill("Operadora");
    await creation.getByLabel("Sexo cadastral", { exact: true }).selectOption("F");
    await creation.getByLabel("Data de admissão", { exact: true }).fill("2026-12-01");
    let response = written();
    await creation.getByRole("button", { name: "Cadastrar colaborador", exact: true }).click();
    const created = await response;
    expect(created.status()).toBe(200);
    expect(created.request().postDataJSON()).toMatchObject({
      action: "CREATE_PERSON",
      branchCode: branch,
      registration,
      name: "Pessoa nova sintética",
      sector: "Loja",
      role: "Operadora",
      activeFrom: "2026-12-01",
      sex: "F",
    });

    const drawer = page.getByRole("dialog", { name: "Pessoa nova sintética", exact: true });
    const file = drawer.getByRole("region", { name: "Ficha de Pessoa nova sintética", exact: true });
    await expect(file.getByLabel("Matrícula", { exact: true })).toHaveValue(registration);
    await expect(file.getByLabel("Matrícula", { exact: true })).not.toBeEditable();

    // A refused save keeps what was typed and offers to reload the branch.
    await file.getByLabel("Cargo", { exact: true }).fill("Fiscal");
    await page.route(`**${workforce}`, route =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 409, json: { error: { code: "E2E", message: "A base mudou durante o teste." } } })
        : route.fallback(),
    );
    await file.getByRole("button", { name: "Salvar dados do colaborador", exact: true }).click();
    await expect(drawer.getByRole("alert").filter({ hasText: "A base mudou durante o teste." })).toBeVisible();
    await expect(file.getByLabel("Cargo", { exact: true })).toHaveValue("Fiscal");
    await page.unroute(`**${workforce}`);
    response = written();
    await file.getByRole("button", { name: "Salvar dados do colaborador", exact: true }).click();
    const updated = await response;
    expect(updated.status()).toBe(200);
    expect(updated.request().postDataJSON()).toMatchObject({ action: "UPDATE_PERSON", registration, role: "Fiscal" });
    await expect(drawer.getByRole("status").filter({ hasText: "Base de pessoal atualizada." })).toBeVisible();
    await expect(file.getByLabel("Cargo", { exact: true })).toHaveValue("Fiscal");

    await drawer.getByRole("button", { name: "Afastamentos", exact: true }).click();
    const save = drawer.getByRole("button", { name: "Salvar afastamento", exact: true });
    await expect(save).toBeDisabled();
    await drawer.getByLabel("Início do afastamento", { exact: true }).fill("2026-12-10");
    await drawer.getByLabel("Motivo do afastamento", { exact: true }).selectOption({ index: 1 });
    await expect(save).toBeDisabled();
    await drawer.getByLabel("Último dia do afastamento", { exact: true }).fill("2026-12-09");
    await expect(drawer.getByText("Informe uma data igual ou posterior ao início.")).toBeVisible();
    await expect(save).toBeDisabled();
    await drawer.getByRole("checkbox", { name: /retorno/i }).check();
    response = written();
    await save.click();
    expect((await response).request().postDataJSON()).toMatchObject({ action: "SET_ABSENCE", registration, startDate: "2026-12-10", endDate: null });
    await expect(drawer.getByText("Retorno indefinido")).toBeVisible();
    await expect(drawer.getByRole("heading", { name: "Novo afastamento", exact: true })).toBeVisible();
    await expect(drawer.getByLabel("Início do afastamento", { exact: true })).toHaveValue("");

    await drawer.getByLabel(/^Data de retorno/).fill("2026-12-15");
    response = written();
    await drawer.getByRole("button", { name: "Registrar retorno", exact: true }).click();
    expect((await response).request().postDataJSON()).toMatchObject({ action: "SET_RETURN_DATE", startDate: "2026-12-10", returnDate: "2026-12-15" });
    await expect(drawer.getByText("a 14/12/2026")).toBeVisible();

    await drawer.getByRole("button", { name: "Editar intervalo", exact: true }).click();
    await expect(drawer.getByRole("heading", { name: "Editar afastamento de 10/12/2026", exact: true })).toBeVisible();
    await drawer.getByLabel("Último dia do afastamento", { exact: true }).fill("2026-12-16");
    response = written();
    await save.click();
    expect((await response).request().postDataJSON()).toMatchObject({
      action: "SET_ABSENCE",
      startDate: "2026-12-10",
      endDate: "2026-12-16",
      previousStartDate: "2026-12-10",
    });
    await expect(drawer.getByRole("heading", { name: "Novo afastamento", exact: true })).toBeVisible();

    await drawer.getByRole("button", { name: "Excluir intervalo", exact: true }).click();
    response = written();
    await drawer.getByRole("button", { name: "Confirmar exclusão", exact: true }).click();
    expect((await response).request().postDataJSON()).toMatchObject({ action: "REMOVE_ABSENCE", startDate: "2026-12-10" });
    await expect(drawer.getByText("Nenhum afastamento registrado.")).toBeVisible();

    await drawer.getByRole("button", { name: "Vínculo", exact: true }).click();
    // The training reallocation only checks the impact, and sends exactly what was typed.
    await drawer.getByText("Realocação temporária para treinamento", { exact: true }).click();
    await drawer.getByLabel("Código da filial de destino", { exact: true }).fill(branch);
    await expect(drawer.getByText("A filial de destino deve ser diferente da origem.")).toBeVisible();
    const check = drawer.getByRole("button", { name: "Conferir realocação", exact: true });
    await expect(check).toBeDisabled();
    await drawer.getByLabel("Código da filial de destino", { exact: true }).fill("02");
    await drawer.getByLabel("Primeiro dia do treinamento", { exact: true }).fill("2026-12-28");
    await drawer.getByLabel("Último dia do treinamento", { exact: true }).fill("2026-12-30");
    const previewed = page.waitForResponse(response => new URL(response.url()).pathname === `${workforce}/training-preview`);
    await check.click();
    expect((await previewed).request().postDataJSON()).toEqual({
      branchCode: branch,
      registration,
      destinationBranchCode: "02",
      startDate: "2026-12-28",
      endDate: "2026-12-30",
    });

    const dismiss = drawer.getByRole("button", { name: "Confirmar desligamento", exact: true });
    await expect(dismiss).toBeDisabled();
    await drawer.getByLabel("Primeiro dia sem vínculo", { exact: true }).fill("2027-01-04");
    await drawer.getByRole("checkbox", { name: /Confirmo o desligamento/ }).check();
    response = written();
    await dismiss.click();
    expect((await response).request().postDataJSON()).toMatchObject({ action: "DISMISS_PERSON", registration, dismissedFrom: "2027-01-04" });
    await expect(drawer.getByText("Primeiro dia sem vínculo: 04/01/2027.")).toBeVisible();
  } finally {
    await removeOwnedWorkspace(page, workspace);
  }
});

test("employee editor validates a new person, saves exactly what was chosen and ignores an unchanged apply", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(150_000);
  await loginAsAdmin(page);
  await page.goto("/escala");
  const headers = { origin: new URL(page.url()).origin };
  const input = newInput(`E2E-EDITOR-${Date.now().toString(36)}`, "Editor sintético", "2026-12", 42);
  input.employees = [
    {
      ...newEmployee(42, input.shifts[0].id),
      id: "editor-person",
      registration: "E-1",
      name: "Pessoa sintética do editor",
      sector: "Loja",
      role: "Função",
      activeFrom: "2020-01-01",
      sex: "F",
    },
  ];
  const workspace = await responseWorkspace(await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } }), 201);
  const read = async () => responseWorkspace(await page.request.get(`/api/escalas?id=${workspace.id}`));
  const saves: unknown[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/escalas/rascunho" && request.postDataJSON()?.action === "SAVE") {
      saves.push(request.postDataJSON());
    }
  });
  try {
    await page.goto("/escala");
    await selectEscalasWorkspace(page, workspace);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "team");
    const add = page.getByRole("button", { name: "Adicionar colaborador", exact: true });
    await revealEscalasControl(add);
    await add.click();
    const form = page.getByRole("form", { name: "Novo colaborador", exact: true });
    const apply = form.getByRole("button", { name: "Aplicar cadastro à proposta", exact: true });
    await apply.click();
    await expect(form.getByRole("alert").filter({ hasText: "O cadastro ainda não foi aplicado." })).toBeVisible();
    const registration = form.getByLabel("Matrícula", { exact: true });
    await expect(registration).toHaveAttribute("aria-invalid", "true");
    await expect(registration).toBeFocused();
    await registration.fill("E-2");
    await expect(registration).not.toHaveAttribute("aria-invalid", "true");
    await form.getByLabel("Nome completo", { exact: true }).fill("  Pessoa incluída  ");
    await form.getByLabel("Setor", { exact: true }).fill("Frente");
    await form.getByLabel("Cargo", { exact: true }).fill("Caixa");
    await form.getByLabel("Data real de admissão", { exact: true }).fill("2021-03-02");
    const sex = form.getByLabel("Sexo cadastral", { exact: true });
    await sex.selectOption("M");
    await sex.selectOption("");
    await expect(sex).toHaveAttribute("aria-invalid", "true");
    await sex.selectOption("F");
    await form.getByLabel("Carga semanal de referência").selectOption("40");
    await form.getByRole("checkbox", { name: "Permitir até dois domingos trabalhados seguidos para este colaborador" }).check();
    await form.getByLabel("Organização das folgas").selectOption("CONSECUTIVE");
    await apply.click();
    await expect(form).toHaveCount(0);
    await expect.poll(async () => (await read()).input.employees.length).toBe(2);
    const added = (await read()).input.employees.find(person => person.registration === "E-2");
    expect(added).toMatchObject({
      name: "Pessoa incluída",
      sector: "Frente",
      role: "Caixa",
      activeFrom: "2021-03-02",
      sex: "F",
      weeklyHours: 40,
      weeklyHoursMode: "INDIVIDUAL",
      allowTwoConsecutiveSundays: true,
      offPattern: "CONSECUTIVE",
    });
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    const revision = (await read()).revision;
    const sent = saves.length;
    await page.getByRole("button", { name: "Editar Pessoa incluída", exact: true }).click();
    const edit = page.getByRole("form", { name: "Editar colaborador", exact: true });
    await edit.getByRole("button", { name: "Aplicar cadastro à proposta", exact: true }).click();
    await expect(edit).toHaveCount(0);
    await page.waitForTimeout(2_000);
    expect(saves.length).toBe(sent);
    expect((await read()).revision).toBe(revision);
  } finally {
    await removeOwnedWorkspace(page, workspace);
  }
});

test("manual absences and approved enrollment keep their answers in the draft", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(150_000);
  await loginAsAdmin(page);
  await page.goto("/escala");
  const headers = { origin: new URL(page.url()).origin };
  const input = newInput(`E2E-AF-${Date.now().toString(36)}`, "Modelos sintéticos", "2026-12", 40);
  input.shifts = [
    {
      id: "day",
      name: "Diurno aprovado",
      segments: [
        { kind: "WORK", start: 480, end: 720 },
        { kind: "BREAK", start: 720, end: 780 },
        { kind: "WORK", start: 780, end: 1020 },
      ],
    },
  ];
  input.employees = [
    {
      ...newEmployee(40, "day"),
      id: "model-person",
      registration: "0001",
      name: "Pessoa modelo",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2020-01-01",
      sex: "F",
      scheduleMode: "TIMED",
    },
  ];
  input.policy = {
    ...input.policy,
    source: "Referência sintética E2E",
    reviewed: true,
    reviewedBy: "Conferência administrativa E2E",
    holidayDates: [],
    closedDates: [],
  };
  const approval = await page.request.post("/api/escalas/approved-policy", {
    headers,
    data: {
      action: "APPROVE",
      input,
      origin: null,
      selectedSeedAssignments: [],
      regimeModelSelections: [{ id: "regime-model-person", label: "Regime do caixa", employeeId: "model-person" }],
    },
  });
  expect(approval.status()).toBe(201);
  const { policy } = (await approval.json()) as { policy: { id: string } };
  const workspace = await responseWorkspace(
    await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE_APPROVED", approvedPolicyVersionId: policy.id } }),
    201,
  );
  const action = (name: string) =>
    page.waitForResponse(
      response =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === escalaCommandUrl(name) &&
        response.request().postDataJSON()?.action === name,
    );
  try {
    await page.goto("/escala");
    await selectEscalasWorkspace(page, workspace);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "team");

    await page.getByText("Adicionar colaborador por modelo aprovado", { exact: true }).click();
    const submit = page.getByRole("button", { name: "Cadastrar e salvar colaborador", exact: true });
    const enrollment = page.locator("form").filter({ has: submit });
    await expect(submit).toBeDisabled();
    await enrollment.getByLabel("Nome completo", { exact: true }).fill("Pessoa matriculada");
    await enrollment.getByLabel("Matrícula", { exact: true }).fill("0001");
    await expect(enrollment.getByText("Esta matrícula já está cadastrada na filial.", { exact: false })).toBeVisible();
    await enrollment.getByLabel("Matrícula", { exact: true }).fill("0002");
    await enrollment.getByLabel("Sexo cadastral", { exact: true }).selectOption("F");
    await enrollment.getByLabel("Data real de admissão", { exact: true }).fill("2026-12-01");
    await enrollment.getByLabel("Modelo de jornada aprovado", { exact: true }).selectOption({ label: "Regime do caixa" });
    await enrollment.getByRole("button", { name: "Descartar preenchimento do novo cadastro", exact: true }).click();
    await expect(enrollment.getByLabel("Nome completo", { exact: true })).toHaveValue("");
    await expect(submit).toBeDisabled();
    await enrollment.getByLabel("Nome completo", { exact: true }).fill("Pessoa matriculada");
    await enrollment.getByLabel("Matrícula", { exact: true }).fill("0002");
    await enrollment.getByLabel("Sexo cadastral", { exact: true }).selectOption("F");
    await enrollment.getByLabel("Data real de admissão", { exact: true }).fill("2026-12-01");
    await enrollment.getByLabel("Modelo de jornada aprovado", { exact: true }).selectOption({ label: "Regime do caixa" });
    const enrolled = action("ADD_EMPLOYEE");
    await submit.click();
    const enrolledResponse = await enrolled;
    expect(enrolledResponse.status()).toBe(200);
    expect(enrolledResponse.request().postDataJSON()).toMatchObject({
      regimeModelId: "regime-model-person",
      name: "Pessoa matriculada",
      registration: "0002",
      sex: "F",
      activeFrom: "2026-12-01",
    });
    await expect(page.getByRole("button", { name: "Editar Pessoa matriculada", exact: true })).toBeVisible();
    await expect(page.locator('[data-state="saved"]')).toBeVisible();

    const absences = page.locator("details").filter({ has: page.getByText("Afastamentos do planejamento", { exact: true }) });
    // The panel is rebuilt, closed, for every saved revision.
    const openAbsences = async () => {
      await expect(page.locator('[data-state="saved"]')).toBeVisible();
      if (!(await absences.evaluate(element => (element as HTMLDetailsElement).open))) await absences.locator(":scope > summary").click();
    };
    await openAbsences();
    const save = page.getByRole("button", { name: "Salvar afastamento", exact: true });
    await save.click();
    await expect(absences.getByText("Selecione um colaborador.", { exact: true })).toBeVisible();
    await absences.getByLabel("Colaborador", { exact: true }).selectOption("model-person");
    await absences.getByLabel("Início do afastamento", { exact: true }).fill("2026-12-10");
    await absences.getByLabel("Último dia do afastamento", { exact: true }).fill("2026-12-09");
    await save.click();
    await expect(absences.getByText("Informe uma data igual ou posterior ao início, dentro do período.", { exact: true })).toBeVisible();
    await absences.getByLabel("Último dia do afastamento", { exact: true }).fill("2026-12-11");
    let sent = action("ADD_ABSENCE");
    await save.click();
    expect((await sent).request().postDataJSON()).toMatchObject({ employeeId: "model-person", startDate: "2026-12-10", endDate: "2026-12-11" });
    await openAbsences();
    await expect(absences.getByText("10/12/2026 a 11/12/2026", { exact: false })).toBeVisible();
    await expect(absences.getByLabel("Início do afastamento", { exact: true })).toHaveValue("");

    await absences.getByRole("button", { name: /^Editar afastamento de Pessoa modelo/ }).click();
    await expect(absences.getByLabel("Colaborador", { exact: true })).toBeDisabled();
    await absences.getByLabel("Último dia do afastamento", { exact: true }).fill("2026-12-12");
    sent = action("UPDATE_ABSENCE");
    await absences.getByRole("button", { name: "Salvar alteração do afastamento", exact: true }).click();
    expect((await sent).request().postDataJSON()).toMatchObject({
      employeeId: "model-person",
      startDate: "2026-12-10",
      endDate: "2026-12-12",
      previousStartDate: "2026-12-10",
      previousEndDate: "2026-12-11",
    });
    await openAbsences();
    await expect(absences.getByText("10/12/2026 a 12/12/2026", { exact: false })).toBeVisible();

    await absences.getByRole("button", { name: /^Excluir afastamento de Pessoa modelo/ }).click();
    const dialog = page.getByRole("dialog", { name: "Excluir afastamento?", exact: true });
    sent = action("REMOVE_ABSENCE");
    await dialog.getByRole("button", { name: "Confirmar exclusão", exact: true }).click();
    expect((await sent).status()).toBe(200);
    await openAbsences();
    await expect(absences.getByText("Nenhum afastamento registrado no período.", { exact: true })).toBeVisible();
  } finally {
    await removeOwnedWorkspace(page, workspace);
    await page.request.post("/api/escalas/approved-policy", { headers, data: { action: "REVOKE", id: policy.id } });
  }
});
