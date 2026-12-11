import type { Locator, Page, Request } from "@playwright/test";
import { expect } from "./fixtures";
import { canonicalBranchCode } from "../src/lib/escalas/branch-code";
import { visibleDates } from "../src/lib/escalas/dates";
import type { EscalaWorkspace } from "../src/lib/escalas/types";

export async function fillPlanningCreationMonth(page: Page, month: string) {
  const period = page.getByRole("group", { name: "Período do planejamento", exact: true });
  await period.getByLabel("Ano", { exact: true }).fill(month.slice(0, 4));
  await period.getByRole("combobox", { name: /^Mês(?: de fechamento)?$/ }).selectOption(month.slice(5));
}

/** Select a specific saved workspace through the actual branch and period controls. */
export async function selectEscalasWorkspace(page: Page, workspace: EscalaWorkspace) {
  await openPlanningPicker(page);
  const picker = page.getByRole("group", { name: "Selecionar planejamento por filial, ano e mês", exact: true, includeHidden: true });
  // The client loads the authorized list after navigation. A count before the fieldset
  // mounts can falsely classify an administrator as having a single fixed branch.
  await revealEscalasControl(picker);
  const code = canonicalBranchCode(workspace.input.branchCode);
  const month = workspace.input.visibleMonth ?? visibleDates(workspace.input)[0]?.slice(0, 7) ?? workspace.input.startDate.slice(0, 7);
  const requestedWorkspaces: string[] = [];
  const recordWorkspace = (request: Request) => {
    const url = new URL(request.url());
    const id = url.searchParams.get("id");
    if (request.method() === "GET" && url.pathname === "/api/escalas" && id) requestedWorkspaces.push(id);
  };
  page.on("request", recordWorkspace);
  try {
    const branch = picker.getByLabel("Filial", { exact: true });
    if (await branch.count()) {
      if (await branch.inputValue() !== code) await branch.selectOption(code);
    } else {
      await expect(picker.getByText(`Filial ${code}`)).toBeVisible();
    }
    const yearControl = picker.getByLabel("Ano", { exact: true });
    const monthControl = picker.getByLabel("Mês", { exact: true });
    const year = month.slice(0, 4);
    await expect(yearControl).toBeEnabled();
    if (await yearControl.inputValue() !== year) {
      await yearControl.selectOption(year);
      await expect(monthControl).toBeEnabled();
      await expect(monthControl).toHaveValue("");
    }
    if (await monthControl.inputValue() !== month.slice(5)) await monthControl.selectOption(month.slice(5));
    const matching = picker.getByLabel("Planejamento", { exact: true });
    if (await matching.count() && await matching.inputValue() !== workspace.id) {
      await expect(page.getByRole("button", { name: "Abrir planejamento", exact: true })).toBeDisabled();
      await matching.selectOption(workspace.id);
    }
    expect(requestedWorkspaces).toEqual([]);
  } finally {
    page.off("request", recordWorkspace);
  }
  const open = page.getByRole("button", { name: "Abrir planejamento", exact: true });
  const heading = page.locator("#escala-scenario-title");
  if (await open.isEnabled()) {
    const [response] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === "GET" && url.pathname === "/api/escalas" && url.searchParams.get("id") === workspace.id;
      }),
      open.click(),
    ]);
    expect(response.ok()).toBe(true);
    const opened = await response.json() as EscalaWorkspace;
    expect(opened.id).toBe(workspace.id);
    await expect(heading).toHaveText(`Filial ${opened.input.branchCode} · ${opened.input.branchName}`);
    const scenario = page.getByRole("region", { name: `Filial ${opened.input.branchCode} · ${opened.input.branchName}`, exact: true });
    await expect(scenario.getByRole("status")).toContainText(`· revisão ${opened.revision} ·`);
  } else {
    await expect(open).toHaveAttribute("data-opened-plan", workspace.id);
    await expect(heading).toContainText(`Filial ${code} ·`);
  }
}

/** Reveal the saved-plan controls from the planning bar before selecting a period. */
export async function openPlanningPicker(page: Page) {
  const trigger = page.getByRole("button", { name: "Trocar planejamento", exact: true });
  if (await trigger.count() && await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
  const existing = page.getByRole("button", { name: "Abrir existente", exact: true });
  if (await existing.count() && await existing.isVisible() && await existing.getAttribute("aria-pressed") !== "true") await existing.click();
}

/** Mutating tests leave the uncommitted opening preview before exercising saved data. */
export async function discardOpeningPreview(page: Page) {
  await expect(page.locator('[role="status"][aria-busy="true"]')).toHaveCount(0, { timeout: 60_000 });
  const discard = page.getByRole("button", { name: "Descartar sugestão", exact: true });
  if (await discard.isVisible()) await discard.click();
}

/** Open actual disclosure controls, from the outermost group to the requested control. */
export async function revealEscalasControl(control: Locator) {
  await control.waitFor({ state: "attached" });
  const ancestors = control.locator("xpath=ancestor::details");
  for (let index = 0; index < await ancestors.count(); index++) {
    const details = ancestors.nth(index);
    if (!await details.evaluate(element => (element as HTMLDetailsElement).open)) await details.locator(":scope > summary").click();
  }
}

export async function openEscalasArea(page: Page, area: "team" | "generate" | "roster" | "hours" | "files" | "coverage" | "review" | "adjustments") {
  if (area === "adjustments") {
    const admin = page.getByText("Administração de Escalas", { exact: true });
    await revealEscalasControl(admin);
    const menu = page.getByRole("navigation", { name: "Áreas do planejamento", exact: true });
    if (!await menu.isVisible()) await admin.click();
    await menu.getByRole("button", { name: "Filial e planejamento", exact: true }).click();
    await expect(page.locator("#escala-area-adjustments")).toBeVisible();
    return;
  }

  const mainArea = area === "coverage" ? "review" : area === "hours" ? "roster" : area;
  const nav = page.getByRole("navigation", { name: "Etapas do planejamento", exact: true });
  if (await nav.isVisible()) {
    await nav.getByRole("button", { name: mainArea === "roster" ? "Grade" : mainArea === "review" ? "Conferência" : mainArea === "generate" ? "Montar escala" : mainArea === "team" ? "Equipe" : "Arquivos", exact: true }).click();
  } else {
    const labels = { team: "team", generate: "generate", roster: "roster", files: "files", review: "review" } as const;
    await page.getByLabel("Área do planejamento", { exact: true }).selectOption(labels[mainArea]);
  }

  const sectionId = area === "coverage" ? "review" : area === "hours" || area === "roster" ? "roster" : area;
  await expect(page.locator(`#escala-area-${sectionId}`)).toBeVisible();

  if (area === "hours" || area === "roster") {
    const group = page.getByRole("group", { name: "Visualização da grade", exact: true });
    const toggle = group.getByRole("button", { name: area === "hours" ? "Horários" : "Folgas", exact: true });
    if (await toggle.count() && await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
  } else if (area === "coverage") {
    const summary = page.locator("#escala-coverage > summary");
    if (await summary.count() && await summary.evaluate(element => !(element.parentElement as HTMLDetailsElement).open)) await summary.click();
  }
}
