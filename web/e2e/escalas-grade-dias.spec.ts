import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { removeOwnedWorkspace, responseWorkspace } from "./escalas-access-fixtures";
import { discardOpeningPreview, openEscalasArea, selectEscalasWorkspace } from "./escalas-selection";
import { newEmployee, newInput } from "../src/components/escalas/workspace/workspace-model";
import type { EscalaAssignment, EscalaWorkspace } from "../src/lib/escalas/types";

test.beforeEach(async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(180_000);
  await loginAsAdmin(page);
});

const day = (date: number) => `2027-01-${String(date).padStart(2, "0")}`;

async function createDraft(page: Page, prefix: string, assignments: [person: number, date: number, kind: EscalaAssignment["kind"]][], untimed = false) {
  await page.goto("/escala");
  const headers = { origin: new URL(page.url()).origin };
  const input = newInput(`${prefix}-${Date.now().toString(36)}`, "Grade sintética", "2027-01", 42);
  input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [day(1)], closedDates: [day(1)], paidHolidayDates: [day(1)] };
  input.employees = [
    ["Ana Sintética", "ENC. CAIXA"],
    ["Bruno Sintético", "CAIXA"],
  ].map(([name, role], index) => ({
    ...newEmployee(42, input.shifts[0].id),
    id: `dia-${index}`,
    registration: `D-${index}`,
    name,
    role,
    sector: "Caixa",
    activeFrom: "2020-01-01",
    sex: "F" as const,
    // The holiday report only asks hours from an encarregada without a controlled clock.
    ...(untimed && !index ? { scheduleMode: "UNTIMED" as const, shiftIds: [] } : {}),
  }));
  input.assignments = [
    ...input.employees.map(person => ({ employeeId: person.id, date: day(1), kind: "HOLIDAY" as const })),
    ...assignments.map(([person, date, kind]) => ({
      employeeId: `dia-${person}`,
      date: day(date),
      kind,
      ...(kind === "WORK" ? { shiftId: input.shifts[0].id } : {}),
      locked: false,
    })),
  ];
  const workspace = await responseWorkspace(await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } }), 201);
  await page.goto("/escala");
  await selectEscalasWorkspace(page, workspace);
  await discardOpeningPreview(page);
  await openEscalasArea(page, "roster");
  return { workspace, headers };
}

const assignmentsOf = async (page: Page, workspace: EscalaWorkspace, person: number) => {
  const saved = await responseWorkspace(await page.request.get(`/api/escalas?id=${workspace.id}`));
  return new Map(saved.input.assignments.filter(item => item.employeeId === `dia-${person}`).map(item => [item.date, item]));
};
const cell = (page: Page, name: string, date: number) => page.getByRole("button", { name: new RegExp(`^${name}, ${String(date).padStart(2, "0")}/01/2027:`) });
const confirmImpact = /^(Confirmar alteração|Aplicar com conflitos ao rascunho)$/;

test("day editor, swap and draft absences preview before applying and save exactly the reviewed days", async ({ page }) => {
  const { workspace } = await createDraft(page, "E2E-GRADE-DIA", [
    [0, 4, "WORK"],
    [0, 5, "WORK"],
    [0, 6, "WORK"],
    [0, 7, "OFF"],
    [0, 8, "OFF"],
    [1, 5, "OFF"],
    [1, 6, "WORK"],
    [1, 7, "WORK"],
  ]);
  const saved = (person: number, date: number) => expect.poll(async () => (await assignmentsOf(page, workspace, person)).get(day(date)));
  const editor = page.locator("#escala-day-editor");
  const impact = page.getByRole("region", { name: "Impacto da alteração", exact: true });
  try {
    await cell(page, "Ana Sintética", 6).click();
    await expect(editor).toBeFocused();
    const off = editor.getByRole("button", { name: "Marcar folga", exact: true });
    await off.click();
    await expect(impact).toBeVisible();
    await expect(off).toBeDisabled();
    await impact.getByRole("button", { name: "Voltar à edição", exact: true }).click();
    await expect(off).toBeFocused();
    await off.click();
    const protect = impact.getByRole("checkbox", { name: "Preservar esta decisão nas próximas gerações", exact: true });
    await protect.check();
    await expect(protect).toBeChecked();
    await impact.getByRole("button", { name: confirmImpact }).click();
    await saved(0, 6).toMatchObject({ kind: "OFF", locked: true });

    await cell(page, "Ana Sintética", 6).click();
    await editor.getByRole("button", { name: "Retirar proteção deste dia", exact: true }).click();
    await impact.getByRole("button", { name: confirmImpact }).click();
    await saved(0, 6).toMatchObject({ kind: "OFF", locked: false });

    await cell(page, "Ana Sintética", 6).click();
    await editor.getByRole("button", { name: "Marcar trabalho", exact: true }).click();
    const review = editor.getByRole("button", { name: "Conferir alteração", exact: true });
    await review.click();
    await impact.getByRole("button", { name: "Voltar à edição", exact: true }).click();
    await expect(review).toBeFocused();
    await review.click();
    await impact.getByRole("button", { name: confirmImpact }).click();
    await saved(0, 6).toMatchObject({ kind: "WORK" });

    await cell(page, "Ana Sintética", 6).click();
    const fixed = editor.getByRole("button", { name: "Marcar folga fixa às quartas-feiras", exact: true });
    await fixed.click();
    const replacement = editor.getByLabel("Folga móvel que será substituída", { exact: true });
    await expect(replacement).toBeFocused();
    const both = editor.getByRole("button", { name: "Conferir troca e folga fixa", exact: true });
    await expect(both).toBeDisabled();
    await replacement.selectOption(day(7));
    await both.click();
    await expect(impact).toContainText("07/01/2027 volta a ser dia de trabalho");
    await impact.getByRole("button", { name: "Voltar à edição", exact: true }).click();
    await expect(replacement).toBeFocused();
    await expect(replacement).toHaveValue(day(7));
    await both.click();
    await impact.getByRole("button", { name: confirmImpact }).click();
    await saved(0, 6).toMatchObject({ kind: "OFF" });
    await saved(0, 7).toMatchObject({ kind: "WORK" });

    await cell(page, "Bruno Sintético", 5).click();
    await page.getByText("Trocar folga com outro dia", { exact: true }).click();
    const colleague = page.getByLabel("Colaborador para a troca", { exact: true });
    const target = page.getByLabel("Data para a troca", { exact: true });
    await expect(target).toBeDisabled();
    const check = page.getByRole("button", { name: "Conferir troca", exact: true });
    await expect(check).toBeDisabled();
    await colleague.selectOption("dia-0");
    // The same date is preselected when the colleague can give it.
    await expect(target).toHaveValue(day(5));
    await target.selectOption(day(4));
    await check.click();
    await impact.getByRole("button", { name: "Voltar à edição", exact: true }).click();
    await expect(check).toBeFocused();
    await expect(target).toHaveValue(day(4));
    await check.click();
    await expect(impact).toContainText("Troca de 05/01/2027 com Ana Sintética em 04/01/2027");
    await impact.getByRole("button", { name: confirmImpact }).click();
    await saved(1, 5).toMatchObject({ kind: "WORK" });
    await saved(0, 4).toMatchObject({ kind: "OFF" });

    await cell(page, "Bruno Sintético", 12).click();
    const disclosure = page.getByText("Lançar afastamento", { exact: true });
    await disclosure.click();
    const absence = page.getByRole("form", { name: "Afastamento deste colaborador", exact: true });
    const start = absence.getByLabel("Início do afastamento", { exact: true });
    const end = absence.getByLabel("Último dia do afastamento", { exact: true });
    await expect(start).toHaveValue(day(12));
    await end.fill(day(14));
    const save = absence.getByRole("button", { name: "Salvar afastamento", exact: true });
    await save.click();
    for (const date of [12, 13, 14]) await saved(1, date).toMatchObject({ kind: "ABSENCE" });
    // Saving the draft locks the day editor and closes the disclosure; reopening reads the saved period.
    const reopen = async () => {
      await expect(page.locator('[data-state="saved"]')).toBeVisible();
      const summary = page.getByText("Conferir ou corrigir afastamento", { exact: true });
      await expect(summary).toBeVisible();
      if (!(await absence.isVisible())) await summary.click();
    };
    await reopen();
    await expect(start).toHaveValue(day(12));
    await expect(end).toHaveValue(day(14));
    await end.fill(day(13));
    await save.click();
    await expect.poll(async () => (await assignmentsOf(page, workspace, 1)).get(day(14))?.kind).not.toBe("ABSENCE");
    await reopen();
    await expect(end).toHaveValue(day(13));
    await absence.getByRole("button", { name: "Excluir afastamento", exact: true }).click();
    await expect(start).toBeDisabled();
    await absence.getByRole("button", { name: "Manter afastamento", exact: true }).click();
    await expect(start).toBeEnabled();
    await absence.getByRole("button", { name: "Excluir afastamento", exact: true }).click();
    await absence.getByRole("button", { name: "Confirmar exclusão", exact: true }).click();
    await expect.poll(async () => [...(await assignmentsOf(page, workspace, 1)).values()].filter(item => item.kind === "ABSENCE").length).toBe(0);
    await editor.getByRole("button", { name: "Cancelar edição", exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(page.locator('[data-state="saved"]')).toBeVisible();

    await page.getByRole("button", { name: "Selecionar dias de afastamento", exact: true }).click();
    await cell(page, "Ana Sintética", 18).click();
    await cell(page, "Ana Sintética", 20).click();
    await page.getByRole("button", { name: "Conferir dias selecionados", exact: true }).click();
    const bulk = page.getByRole("form", { name: "Confirmar afastamento em lote", exact: true });
    await expect(bulk).toContainText("3 dias, de 18/01/2027 a 20/01/2027");
    await expect(bulk.getByLabel("Motivo do afastamento", { exact: true })).toHaveCount(0);
    await bulk.getByRole("button", { name: "Confirmar afastamento", exact: true }).dblclick();
    for (const date of [18, 19, 20]) await saved(0, date).toMatchObject({ kind: "ABSENCE" });
    await expect(bulk).toHaveCount(0);
  } finally {
    await removeOwnedWorkspace(page, workspace);
  }
});

test("holiday hours keep what was typed through refusals and write once per confirmation", async ({ page }) => {
  const { workspace, headers } = await createDraft(page, "E2E-GRADE-HORA", [], true);
  const endpoint = "/api/escalas/holiday-work-hours";
  const writes: unknown[] = [];
  let refuse = true,
    broken = true;
  await page.route(/\/api\/escalas\/holiday-work-hours/, async route => {
    if (route.request().method() === "GET") {
      if (!broken) return route.fallback();
      return route.fulfill({ status: 500, json: { error: { code: "E2E", message: "Consulta indisponível no teste." } } });
    }
    writes.push(route.request().postDataJSON());
    if (refuse) return route.fulfill({ status: 409, json: { error: { code: "E2E", message: "Outro lançamento alterou este registro." } } });
    return route.fallback();
  });
  const open = async () => {
    await page.getByRole("button", { name: /^Ana Sintética, 01\/01\/2027:.*Conferir feriado e exceção de folga/ }).click();
  };
  try {
    await open();
    const form = page.getByRole("region", { name: "Trabalho no feriado" });
    await expect(form.getByRole("alert")).toContainText("Consulta indisponível no teste.");
    broken = false;
    await form.getByRole("button", { name: "Conferir registro atual", exact: true }).click();
    await expect(form).toContainText("Categoria do lançamento: ENC");
    await expect(form.getByRole("alert")).toHaveCount(0);

    const total = form.getByLabel("Total trabalhado", { exact: true });
    await total.fill("25:00");
    await form.getByRole("button", { name: "Salvar horas", exact: true }).click();
    await expect(form).toContainText("Informe uma duração de 00:01 a 23:59");
    await expect(total).toBeFocused();
    await expect(total).toHaveValue("25:00");

    await form.getByLabel("Como informar", { exact: true }).selectOption("PUNCHES");
    const punches = ["Entrada", "Saída para intervalo", "Retorno do intervalo", "Saída final"].map(label => form.getByLabel(label, { exact: true }));
    for (const [index, value] of ["08:00", "12:00", "11:00", "16:00"].entries()) await punches[index].fill(value);
    const save = form.getByRole("button", { name: "Salvar horas", exact: true });
    await save.click();
    await expect(form).toContainText("Preencha as quatro marcações em ordem");
    await expect(punches[0]).toBeFocused();
    expect(writes).toEqual([]);
    await punches[2].fill("14:00");
    await save.click();
    const alert = form.getByRole("alert").filter({ hasText: "O que você digitou foi mantido" });
    await expect(alert).toBeFocused();
    await expect(punches[2]).toHaveValue("14:00");
    await expect(save).toBeDisabled();
    refuse = false;
    await form.getByRole("button", { name: "Conferir registro atual", exact: true }).click();
    await expect(form.getByRole("status")).toContainText("Registro atual conferido.");
    await expect(punches[2]).toHaveValue("14:00");
    await expect(alert).toHaveCount(0);
    // Two activations in the same frame must still write once.
    await save.evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect(form.getByRole("status")).toContainText("Horas registradas para o relatório de 21 a 20: 06:00.");
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ id: workspace.id, expectedVersion: null, value: { mode: "PUNCHES", punches: ["08:00", "12:00", "14:00", "16:00"] } });

    await page.getByRole("button", { name: "Voltar à grade" }).click();
    await open();
    await expect(form.getByLabel("Como informar", { exact: true })).toHaveValue("PUNCHES");
    await expect(punches[3]).toHaveValue("16:00");
    await form.getByLabel("Como informar", { exact: true }).selectOption("TOTAL");
    await expect(total).toHaveValue("06:00");
    await total.fill("07:15");
    await save.click();
    await expect(form.getByRole("status")).toContainText("07:15.");
    expect(writes.at(-1)).toMatchObject({ expectedVersion: 1, value: { mode: "TOTAL", total: "07:15" } });

    const remove = form.getByRole("button", { name: "Remover lançamento", exact: true });
    await remove.click();
    const keep = form.getByRole("button", { name: "Manter lançamento", exact: true });
    await expect(keep).toBeFocused();
    await expect(total).toBeDisabled();
    await keep.click();
    await expect(remove).toBeFocused();
    await remove.click();
    await form.getByRole("button", { name: "Confirmar remoção", exact: true }).click();
    await expect(form.getByRole("status")).toContainText("Lançamento removido.");
    await expect(total).toHaveValue("");
    expect(writes.at(-1)).toMatchObject({ expectedVersion: 2, value: null });
  } finally {
    await page.unroute(/\/api\/escalas\/holiday-work-hours/);
    const response = await page.request.get(endpoint, { params: { id: workspace.id, revision: workspace.revision } });
    if (response.ok()) {
      const { entries } = (await response.json()) as { entries: { date: string; employeeId: string; version: number }[] };
      for (const entry of entries) {
        await page.request.post(endpoint, {
          headers,
          data: { id: workspace.id, revision: workspace.revision, employeeId: entry.employeeId, date: entry.date, expectedVersion: entry.version, value: null },
        });
      }
    }
    await removeOwnedWorkspace(page, workspace);
  }
});

test("holiday hours offer only what the date, the person and the revision allow", async ({ page }) => {
  const { workspace } = await createDraft(page, "E2E-GRADE-CONS", [], true);
  const date = "2027-01-01",
    employeeId = workspace.input.employees[0].id;
  const pattern = /\/api\/escalas\/holiday-work-hours/;
  const record = { date, employeeId, category: "ENC", workedMinutes: 90, punches: null, version: 2 };
  const who = (category: string, id = employeeId) => ({ id, name: "Pessoa conferida", category });
  const view = (person: unknown, entries: unknown[], extra: { canEdit?: boolean; entryAllowed?: boolean } = {}) => ({
    canEdit: extra.canEdit ?? true,
    days: [{ date, label: "Confraternização", entryAllowed: extra.entryAllowed ?? true, employees: [person] }],
    entries,
  });
  let answer: unknown = view(who("ENC"), [record], { canEdit: false });
  let release: (() => void) | undefined;
  let hold = false;
  const writes: unknown[] = [];
  await page.route(pattern, async route => {
    if (route.request().method() === "POST") {
      writes.push(route.request().postDataJSON());
      if (hold)
        await new Promise<void>(resolve => {
          release = resolve;
        });
    }
    await route.fulfill({ json: answer }).catch(() => undefined);
  });
  const form = page.getByRole("region", { name: "Trabalho no feriado" });
  const open = () => page.getByRole("button", { name: /^Ana Sintética, 01\/01\/2027:.*Conferir feriado e exceção de folga/ }).click();
  const reopen = async (next: unknown) => {
    answer = next;
    await page.getByRole("button", { name: "Voltar à grade" }).click();
    await open();
  };
  const buttons = (name: string) => form.getByRole("button", { name, exact: true });
  try {
    await open();
    await expect(form).toContainText("Disponível somente para consulta nesta revisão.");
    await expect(form).toContainText("Total registrado: 01:30");
    await expect(buttons("Salvar horas")).toHaveCount(0);
    await expect(buttons("Remover lançamento")).toHaveCount(0);

    await reopen(view(who("ENC"), [record], { entryAllowed: false }));
    await expect(form).toContainText("O cadastro deste feriado não permite lançamentos.");
    await expect(form).toContainText("Total registrado: 01:30");
    await expect(buttons("Salvar horas")).toHaveCount(0);

    await reopen(view(who("ENC", "outra-pessoa"), []));
    await expect(form).toContainText("Não é possível lançar horas para este colaborador neste feriado.");
    await expect(buttons("Salvar horas")).toHaveCount(0);

    // A record made as ENC is kept, without offering hours to someone who is now a regular employee.
    await reopen(view(who("EMPLOYEE"), [record]));
    await expect(form).toContainText("Categoria do lançamento: ENC");
    await expect(form).toContainText("Remova o lançamento anterior");
    await expect(form.getByLabel("Como informar", { exact: true })).toHaveCount(0);
    await expect(buttons("Salvar horas")).toHaveCount(0);
    await expect(buttons("Marcar trabalho")).toHaveCount(0);
    await expect(buttons("Remover lançamento")).toBeVisible();

    // A regular employee only marks that there was work, with no hours.
    await reopen(view(who("EMPLOYEE"), []));
    await expect(form).toContainText("Categoria do lançamento: Colaborador");
    await expect(form.getByLabel("Total trabalhado", { exact: true })).toHaveCount(0);
    await expect(buttons("Marcar trabalho")).toBeEnabled();
    answer = view(who("EMPLOYEE"), [{ ...record, category: "EMPLOYEE", workedMinutes: null }]);
    await buttons("Marcar trabalho").click();
    await expect(form).toContainText("Trabalho registrado, sem horas informadas.");
    await expect(buttons("Marcar trabalho")).toHaveCount(0);
    expect(writes).toEqual([{ id: workspace.id, revision: workspace.revision, date, employeeId, expectedVersion: null, value: { mode: "MARKED" } }]);

    // Closing the day while a write is in flight discards its answer.
    hold = true;
    answer = view(who("EMPLOYEE"), []);
    await buttons("Remover lançamento").click();
    await buttons("Confirmar remoção").click();
    await expect.poll(() => Boolean(release)).toBe(true);
    await page.getByRole("button", { name: "Voltar à grade" }).click();
    release?.();
    await expect(form).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "Lançamento removido." })).toHaveCount(0);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await removeOwnedWorkspace(page, workspace);
  }
});
