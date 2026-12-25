import { expect, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { responseWorkspace } from "./escalas-access-fixtures";
import { discardOpeningPreview, openEscalasArea, revealEscalasControl, selectEscalasWorkspace } from "./escalas-selection";
import { newEmployee, newInput } from "../src/components/escalas/workspace/workspace-model";

const approval = "/api/escalas/approved-policy";

test("branch approval reviews models, keeps a refusal visible, approves and revokes a version", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(180_000);
  await loginAsAdmin(page);
  await page.goto("/escala");
  const headers = { origin: new URL(page.url()).origin };
  const stamp = String(Date.now()).slice(-6);
  const branch = "76",
    registration = `76${stamp}`,
    name = `Pessoa modelo ${stamp}`;
  const input = newInput(branch, `Filial aprovação ${stamp}`, "2026-12", 40);
  input.shifts = [
    {
      id: "day",
      name: "Diurno",
      segments: [
        { kind: "WORK", start: 480, end: 720 },
        { kind: "BREAK", start: 720, end: 780 },
        { kind: "WORK", start: 780, end: 1020 },
      ],
    },
  ];
  input.employees = [{ ...newEmployee(40, "day"), registration, name, sector: "Loja", role: "Operadora", activeFrom: "2020-01-01", scheduleMode: "TIMED" }];
  // The publication area only appears once the grid has decisions.
  input.assignments = [{ employeeId: input.employees[0]!.id, date: "2026-12-06", kind: "OFF", locked: true }];
  input.policy = { ...input.policy, source: "Referência sintética E2E", reviewed: true, reviewedBy: "Conferência E2E" };
  const workspace = await responseWorkspace(await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } }), 201);
  const written = () => page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === approval);
  // The approval keeps its origin, so this synthetic draft stays in the disposable database.
  await page.route("**/api/escalas/fixed-rest-changes?*", route =>
    route.fulfill({
      json: {
        previous: { startDate: "2026-11-01", endDate: "2026-11-30" },
        changes: { people: 0, holidayPeople: 0, byRole: [], bySector: [], changes: [] },
      },
    }),
  );
  await page.goto("/escala");
  await selectEscalasWorkspace(page, workspace);
  await discardOpeningPreview(page);
  await openEscalasArea(page, "review");
  const comparison = page.getByText("Sem mudanças de folga fixa em relação ao mês publicado anterior.", { exact: true });
  await revealEscalasControl(comparison);
  await expect(comparison).toBeVisible();
  await openEscalasArea(page, "adjustments");
  await page.getByRole("button", { name: "Liberar para a filial", exact: true }).click();
  const panel = page.getByRole("region", { name: "Aprovar configuração e modelos para a filial", exact: true });
  const release = panel.getByRole("button", { name: "Liberar esta configuração para a filial", exact: true });
  const authorize = panel.getByLabel("Autorizo esta filial a usar a configuração, os modelos e os dados iniciais desta revisão", { exact: true });
  await authorize.check();
  await expect(release).toBeDisabled();
  await panel.getByLabel(`Liberar modelo a partir de ${name} · ${registration}`, { exact: true }).check();
  await expect(authorize).not.toBeChecked();
  const label = panel.getByLabel(`Nome do modelo de ${name}`, { exact: true });
  await expect(label).toHaveValue("Loja · Operadora");
  await authorize.check();
  await label.fill("Modelo sintético");
  await expect(authorize).not.toBeChecked();
  await authorize.check();
  await expect(release).toBeEnabled();

  // A refusal stays visible and keeps what was chosen.
  await page.route(`**${approval}`, route =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, json: { error: { code: "E2E", message: "Aprovação recusada no teste." } } })
      : route.fallback(),
  );
  await release.click();
  await expect(panel.getByRole("alert")).toHaveText("Aprovação recusada no teste.");
  await expect(label).toHaveValue("Modelo sintético");
  await expect(authorize).toBeChecked();
  await page.unroute(`**${approval}`);

  let response = written();
  await release.click();
  const approved = await response;
  expect(approved.status()).toBe(201);
  expect(approved.request().postDataJSON()).toMatchObject({
    action: "APPROVE",
    origin: { workspaceId: workspace.id, revision: workspace.revision },
    regimeModelSelections: [{ employeeId: input.employees[0]!.id, label: "Modelo sintético" }],
    selectedSeedAssignments: [],
  });
  const { policy } = (await approved.json()) as { policy: { id: string; version: number } };
  await expect(panel.getByRole("status").filter({ hasText: "Configuração aprovada." })).toBeVisible();
  await expect(authorize).not.toBeChecked();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  const versions = panel.getByLabel("Versão aprovada deste período", { exact: true });
  await expect(versions).toHaveValue(policy.id);
  await expect(versions.locator("option:checked")).toHaveText(`Versão ${policy.version} · 1 modelo(s)`);
  await expect(panel.getByRole("button", { name: "Vincular versão ao planejamento atual", exact: true })).toBeEnabled();

  await panel.getByText("Revogar uma versão aprovada", { exact: true }).click();
  response = written();
  await panel.getByRole("button", { name: `Revogar versão ${policy.version}`, exact: true }).click();
  const revoked = await response;
  expect(revoked.status()).toBeLessThan(300);
  expect(revoked.request().postDataJSON()).toEqual({ action: "REVOKE", id: policy.id });
  await expect(panel.getByRole("status").filter({ hasText: "Versão revogada." })).toBeVisible();
  await expect(versions).toHaveValue("");
});
