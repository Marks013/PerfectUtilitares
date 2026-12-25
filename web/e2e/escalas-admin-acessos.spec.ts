import { expect, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { removeOwnedWorkspace, responseWorkspace } from "./escalas-access-fixtures";
import { newInput } from "../src/components/escalas/workspace/workspace-model";

test("administration opens the branch team and manages an operator from creation to inactivation", async ({ page }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Only the disposable isolated E2E database may receive these writes");
  test.setTimeout(150_000);
  await loginAsAdmin(page);
  await page.goto("/escala");
  // Only a branch that already has a planning can be granted to an operator.
  const branch = `AC-${Date.now().toString(36)}`.toUpperCase();
  const headers = { origin: new URL(page.url()).origin };
  const workspace = await responseWorkspace(
    await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input: newInput(branch, "Acessos sintéticos", "2026-12", 42) } }),
    201,
  );

  // The branch base reads through the same query layer as the planning screens.
  const failures: string[] = [];
  page.on("pageerror", error => failures.push(error.message));
  await page.goto("/admin/escalas");
  await page.getByRole("button", { name: "Equipe por filial", exact: true }).click();
  await expect(page.getByRole("button", { name: "Importar arquivos", exact: true })).toHaveAttribute("aria-pressed", "false");

  await page.goto("/admin/escalas/operadores");
  await expect(page.getByRole("heading", { name: "Operadores e acessos", exact: true })).toBeVisible();
  const create = page.getByRole("button", { name: "Novo operador", exact: true });
  await expect(create).toBeEnabled();
  await create.click();
  const stamp = String(Date.now()).slice(-7);
  const username = `operador-${stamp}`;
  const panel = page.getByRole("dialog");
  await panel.getByLabel("Nome usado para entrar", { exact: true }).fill(username);
  await panel.getByLabel("Nome de exibição", { exact: true }).fill(`Operador ${stamp}`);
  await expect(panel.getByText("Há alterações não salvas.", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Fechar", exact: true })).toBeDisabled();
  await panel.getByRole("button", { name: "Adicionar filial", exact: true }).click();
  const submit = panel.getByRole("button", { name: "Cadastrar operador e filiais", exact: true });
  await panel.getByLabel("Código da filial 1", { exact: true }).fill(branch);
  await panel.getByRole("checkbox", { name: `Consultar planejamentos · filial ${branch}`, exact: true }).check();
  const written = () =>
    page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/escalas/access/admin");
  let response = written();
  await submit.click();
  const created = await response;
  expect(created.status()).toBe(200);
  expect(created.request().postDataJSON()).toMatchObject({
    action: "CREATE_OPERATOR",
    username,
    displayName: `Operador ${stamp}`,
    active: true,
    branchGrants: [{ branchCode: branch, active: true, capabilities: ["workspace.read"] }],
  });

  // The new operator stays open for editing.
  await expect(panel.getByRole("heading", { name: `Operador ${stamp}`, exact: true })).toBeVisible();
  await expect(panel.getByRole("status").filter({ hasText: "Alteração confirmada." })).toBeVisible();
  const name = panel.getByLabel("Nome de exibição", { exact: true });
  const saveProfile = panel.getByRole("button", { name: "Salvar nome e situação", exact: true });
  const saveGrants = panel.getByRole("button", { name: "Salvar filiais e ações", exact: true });
  await name.fill(`Operador ${stamp} revisado`);
  await expect(saveGrants).toBeDisabled();
  await expect(panel.getByText("Salve primeiro o nome e a situação", { exact: false })).toBeVisible();

  // A refused save keeps what was typed.
  await page.route("**/api/escalas/access/admin", route =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, json: { error: { code: "E2E", message: "A lista mudou durante o teste." } } })
      : route.fallback(),
  );
  await saveProfile.click();
  await expect(panel.getByRole("alert").filter({ hasText: "As alterações abertas foram mantidas." })).toBeVisible();
  await expect(name).toHaveValue(`Operador ${stamp} revisado`);
  await page.unroute("**/api/escalas/access/admin");
  response = written();
  await saveProfile.click();
  const updated = await response;
  expect(updated.status()).toBe(200);
  expect(updated.request().postDataJSON()).toMatchObject({ action: "UPDATE_OPERATOR", displayName: `Operador ${stamp} revisado`, active: true });
  await expect(panel.getByText("Há alterações não salvas.", { exact: true })).toHaveCount(0);

  await panel.getByRole("checkbox", { name: `Salvar alterações permitidas · filial ${branch}`, exact: true }).check();
  await expect(saveProfile).toBeDisabled();
  response = written();
  await saveGrants.click();
  const granted = await response;
  expect(granted.status()).toBe(200);
  expect(granted.request().postDataJSON()).toMatchObject({
    action: "REPLACE_BRANCH_GRANTS",
    branchGrants: [{ branchCode: branch, capabilities: ["workspace.read", "workspace.save"] }],
  });
  await expect(panel.getByText("Há alterações não salvas.", { exact: true })).toHaveCount(0);

  await panel.getByRole("checkbox", { name: "Acesso ativo", exact: true }).uncheck();
  await panel.getByRole("button", { name: "Descartar e fechar", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await page.getByRole("button", { name: `Editar Operador ${stamp} revisado`, exact: true }).click();
  await expect(panel.getByRole("checkbox", { name: "Acesso ativo", exact: true })).toBeChecked();
  await panel.getByRole("checkbox", { name: "Acesso ativo", exact: true }).uncheck();
  response = written();
  await saveProfile.click();
  expect((await response).status()).toBe(200);
  await panel.getByRole("button", { name: "Fechar", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: username })).toContainText("Inativo");
  response = written();
  await page.getByRole("button", { name: `Encerrar sessões de Operador ${stamp} revisado`, exact: true }).click();
  expect((await response).request().postDataJSON()).toMatchObject({ action: "REVOKE_SESSIONS" });
  expect(failures).toEqual([]);
  await removeOwnedWorkspace(page, workspace);
});
