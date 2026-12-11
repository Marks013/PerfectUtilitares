import { expect, test } from "./fixtures";
import { discardOpeningPreview, openEscalasArea, revealEscalasControl, selectEscalasWorkspace } from "./escalas-selection";
import { downloadBytes, ownedAccountScope } from "./escalas-access-fixtures";
import { newEmployee, newInput } from "../src/components/escalas/workspace-model";
import type { EscalaWorkspace } from "../src/lib/escalas/types";
import type { TurnoCatalogEntryDto, TurnoCatalogPageDto, TurnoCatalogSyncResult, TurnoSwapPreviewDto } from "../src/lib/escalas/shift-catalog/contracts";
import type { TurnoCatalogOptionsDto, TurnoSelectionManifestDto } from "../src/lib/escalas/shift-catalog/flow-contracts";
import type { APIResponse, Locator, Page } from "@playwright/test";
import { parse } from "csv-parse/sync";

test.use({ trace: "off", screenshot: "off", video: "off" });

const previousPayroll = { report: "FPRE136" as const, code: "0026", description: "Referência anterior sintética",
  weekday: "08:00-12:00 / 13:00-17:00", saturday: "00:00-00:00" };

async function openIntegrationFiles(page: Page) {
  await discardOpeningPreview(page);
  const company = page.getByRole("button", { name: "Empresa", exact: true, includeHidden: true });
  await revealEscalasControl(company);
  await company.click();
  const area = page.getByRole("region", { name: "TXT da folha", exact: true });
  const summary = area.locator("summary").filter({ hasText: /^Turnos e arquivos de integração$/ });
  const panel = summary.locator("..");
  await revealEscalasControl(summary);
  await expect(panel).toHaveAttribute("open", "");
  return panel;
}

const catalogTest = test.extend<{ catalogScope: Awaited<ReturnType<typeof ownedAccountScope>> }>({
  catalogScope: [async ({ browser }, use, info) => {
    info.skip(process.env.E2E_MUTATION !== "1", "Requires the disposable isolated E2E database");
    // A retry gets a new tenant and must also get a fresh local IP bucket.
    const scope = await ownedAccountScope(browser, undefined, info.retry > 0 ? `catalog-retry-${info.retry}` : undefined);
    try {
      await use(scope);
    } finally {
      await scope.cleanup();
    }
  }, { timeout: 90_000 }],
});

test.describe("cópia administrativa das referências da folha", () => {
  // A confirmação grava no catálogo global do banco descartável. Não repetir a escrita.
  test.describe.configure({ retries: 0 });
  catalogTest("confere, grava e relê um código independente e recusa acesso sem sessão", async ({ catalogScope: scope }) => {
    catalogTest.setTimeout(120_000);
    const includeValidator = false;
    const supplements = [{ code: "1298", markings: "06:13 12:13" }];
    const requestPreview = { action: "PREVIEW_PAYROLL_REFERENCES", includeValidator, supplements };
    const request = (data: object) => scope.admin.request.post("/api/escalas/turnos", { headers: scope.headers, data });
    const anonymous = await scope.newContext("payroll-reference-anonymous");
    try {
      const expectAuthentication = async (data: object) => {
        const response = await anonymous.request.post("/api/escalas/turnos", { headers: scope.headers, data });
        expect(response.status()).toBe(401);
        expect(await response.json()).toMatchObject({ error: { code: "ESCALA_ACCESS_REQUIRED" } });
      };
      await expectAuthentication(requestPreview);

      const preview = await request(requestPreview);
      expect(preview.status()).toBe(200);
      const payload = await preview.json();
      expect(payload).toMatchObject({ cutoverPaused: false, rejected: [], additions: [
        { code: 1298, markings: "06:13 12:13 00:00 00:00", source: "ADMIN_CONFIRMED", linkOnly: false },
      ] });
      const apply = { ...requestPreview, action: "APPLY_PAYROLL_REFERENCES", previewId: payload.previewId, confirm: true };
      await expectAuthentication(apply);
      const result = await request(apply);
      expect(result.status()).toBe(200);
      expect(await result.json()).toEqual({ copied: 1, skipped: 0 });
      const stale = await request(apply);
      expect(stale.status()).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: "TURNO_PAYROLL_COPY_STALE" } });
      const persisted = await request(requestPreview);
      expect(persisted.status()).toBe(200);
      expect(await persisted.json()).toMatchObject({ existing: payload.existing + 1, additions: [], rejected: [] });
    } finally { await anonymous.close(); }
  });
});

async function queryReferences(panel: Locator, workspaces: EscalaWorkspace[]) {
  await panel.getByLabel("O que deseja exportar?", { exact: true }).selectOption("EMPLOYEES");
  await panel.getByLabel("Mês dos planejamentos", { exact: true }).fill("2026-12");
  for (const workspace of workspaces) await panel.getByLabel(`Planejamento da filial ${workspace.input.branchCode}`, { exact: true }).selectOption(workspace.id);
  await panel.getByRole("button", { name: "Consultar itens", exact: true }).click();
  await expect(panel.getByRole("button", { name: /^Selecionar todos os/ })).toBeVisible();
}

async function markFilter(panel: Locator, label: string, name: string | RegExp) {
  const group = panel.getByRole("group", { name: label, exact: true, includeHidden: true });
  await revealEscalasControl(group);
  await group.getByRole("checkbox", { name, exact: typeof name === "string" }).check();
}

async function conferFile(page: Page, panel: Locator) {
  const receiving = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/escalas/turnos/export/manifest");
  await panel.getByRole("button", { name: "Conferir seleção para arquivo", exact: true }).click();
  const response = await receiving; expect(response.status()).toBe(201);
  return response.json() as Promise<TurnoSelectionManifestDto>;
}

async function catalogFilePreview(page: Page, panel: Locator, code: number) {
  await panel.getByLabel("O que deseja exportar?", { exact: true }).selectOption("CATALOG");
  await panel.getByLabel("Quais turnos incluir?", { exact: true }).selectOption("ALL");
  await panel.getByLabel("Mês de referência do arquivo", { exact: true }).fill("2026-12");
  await panel.getByRole("button", { name: "Consultar itens", exact: true }).click();
  await expect(panel.getByRole("button", { name: "Conferir seleção para arquivo", exact: true })).toBeDisabled();
  await markFilter(panel, "Turno", new RegExp(`^${code} ·`));
  await panel.locator("ul").getByRole("checkbox", { name: `${code} · 07:17 / 11:17 / 12:17 / 16:41`, exact: true }).check();
  const manifest = await conferFile(page, panel);
  expect(manifest).toMatchObject({ mode: "CATALOG", context: { scope: "ALL" }, counts: { includedCodes: 1 } });
  await expect(panel.getByRole("button", { name: "Preparar cadastro em massa de jornadas", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Preparar arquivo de colaboradores (TXT1)", exact: true })).toHaveCount(0);
  return manifest;
}

const directCatalogDownload = (page: Page, manifest: TurnoSelectionManifestDto) =>
  page.request.get("/api/escalas/turnos/export?" + new URLSearchParams({ manifestId: manifest.manifestId, format: "TXT2" }));

const testFileLabels = {
  TXT1: ["Preparar arquivo de colaboradores (TXT1)", "Baixar TXT1 conferido"],
  TXT2: ["Preparar definições de turnos (TXT2)", "Baixar TXT2 conferido"],
  CADASTRO: ["Preparar cadastro em massa de jornadas", "Baixar cadastro de jornadas"],
  VINCULOS: ["Preparar alteração de jornadas dos colaboradores", "Baixar vínculos por matrícula"],
} as const;

async function expectTxt(page: Page, panel: Locator, manifest: TurnoSelectionManifestDto, format: keyof typeof testFileLabels) {
  const [prepareLabel, downloadLabel] = testFileLabels[format];
  const prepare = panel.getByRole("button", { name: prepareLabel, exact: true, includeHidden: true });
  await revealEscalasControl(prepare);
  const receiving = page.waitForResponse(response => new URL(response.url()).pathname === "/api/escalas/turnos/export" && new URL(response.url()).searchParams.get("format") === format);
  await prepare.click();
  const response = await receiving; expect(response.status()).toBe(200); expect(new URL(response.url()).searchParams.get("manifestId")).toBe(manifest.manifestId);
  const downloading = page.waitForEvent("download"); await panel.getByRole("link", { name: downloadLabel, exact: true }).click();
  const download = await downloading;
  try {
    const bytes = await downloadBytes(download); expect(bytes).toEqual(await response.body());
    const text = bytes.toString("utf8"); expect(text.endsWith("\r\n")).toBe(true); expect(text).not.toMatch(/(?<!\r)\n/);
    const rows = parse(text, { delimiter: format === "VINCULOS" || format === "CADASTRO" ? ";" : ",", skip_empty_lines: true }) as string[][];
    if (format === "TXT1") {
      if (manifest.mode !== "EMPLOYEES") throw new Error("TXT1 requires explicit employee selection");
      expect(rows).toEqual(manifest.rows.map(row => [row.registration, ...row.markings]));
      expect(rows.map(row => row[0])).toContain("0001");
    } else if (format === "VINCULOS") {
      if (manifest.mode !== "EMPLOYEES") throw new Error("VINCULOS requires explicit employee selection");
      expect(rows).toEqual(manifest.rows.map(row => [row.registration, String(row.code)]));
      expect(rows.map(row => row[0])).toContain("0001");
    } else {
      const definitions = [...new Map(manifest.rows.map(row => [row.code, row])).values()].sort((a,b) => a.code-b.code);
      expect(rows).toEqual(definitions.map(row => [String(row.code), row.markings.join(" "), ...row.markings]));
    }
    return rows;
  } finally { await download.delete(); }
}

async function catalogPage(page: Page, cursor = "0", limit = 30) {
  const params = new URLSearchParams({ cursor, limit: String(limit) });
  const response = await page.request.get(`/api/escalas/turnos?${params}`);
  expect(response.status()).toBe(200);
  return await response.json() as TurnoCatalogPageDto;
}

async function catalogSnapshot(page: Page) {
  const entries: TurnoCatalogEntryDto[] = [];
  let cursor = "0";
  for (;;) {
    const result = await catalogPage(page, cursor, 100);
    entries.push(...result.entries);
    if (!result.nextCursor) return entries;
    expect(Number(result.nextCursor)).toBeGreaterThan(Number(cursor));
    cursor = result.nextCursor;
  }
}

function registerCatalogChoices() {
catalogTest("catalog choices, two files and a revision conflict use real saved data", async ({ catalogScope: scope }) => {
  catalogTest.setTimeout(150_000);
  const page = scope.admin;
  const branch = "9" + Date.now().toString().slice(-7);
  const input = newInput(branch, "Catálogo sintético", "2026-12", 42);
  input.generationMode = "HOURS_ONLY";
  input.shifts = [
    { id: "first", name: "Referência A", segments: [{ kind: "WORK", start: 437, end: 677 }, { kind: "BREAK", start: 677, end: 737 }, { kind: "WORK", start: 737, end: 1001 }] },
    { id: "second", name: "Referência B", segments: [{ kind: "WORK", start: 499, end: 739 }, { kind: "BREAK", start: 739, end: 799 }, { kind: "WORK", start: 799, end: 1063 }] },
    { id: "manual", name: "Referência manual", segments: [{ kind: "WORK", start: 559, end: 799 }, { kind: "BREAK", start: 799, end: 859 }, { kind: "WORK", start: 859, end: 1123 }] },
    { id: "after-closing", name: "Referência após o fechamento", segments: [{ kind: "WORK", start: 700, end: 940 }, { kind: "BREAK", start: 940, end: 1000 }, { kind: "WORK", start: 1000, end: 1264 }] },
  ];
  // The selected 08:24 differs from a known payroll baseline; neither candidate is inferred from a blank history.
  input.employees = [{ ...newEmployee(42, ["first", "second"]), id: "person", registration: "0001", name: "Pessoa de teste", sector: "Loja", role: "Repositor", activeFrom: "2020-01-01", sourceSchedule: previousPayroll },
    { ...newEmployee(42, ["first"]), id: "excluded", registration: "0002", name: "Pessoa excluída da geração", sector: "Loja", role: "Aprendiz", activeFrom: "2020-01-01", planningEnabled: false, scheduleMode: "TIMED", sourceSchedule: previousPayroll }];
  input.assignments = [{ employeeId: "person", date: "2026-12-05", kind: "ABSENCE", locked: true }];
  const origin = new URL(page.url()).origin;
  const headers = { origin };
  const create = await page.request.post("/api/escalas", { headers, data: { action: "CREATE", input } });
  expect(create.status()).toBe(201);
  const workspace = scope.trackWorkspace(await create.json() as EscalaWorkspace);
  expect(workspace.revision).toBe(1);
  await catalogTest.step("Conferir seleção, exportação e revisão", async () => {
    const sync = await page.request.post("/api/escalas/turnos", { headers, data: { action: "SYNC", confirm: true, sources: [
      { workspaceId: workspace.id, expectedRevision: workspace.revision, localShiftIds: ["first", "second", "manual", "after-closing"] },
    ] } });
    const syncBody: unknown = await sync.json().catch(() => null);
    const syncError = syncBody !== null && typeof syncBody === "object" && "error" in syncBody ? syncBody.error : null;
    const errorCode = syncError !== null && typeof syncError === "object" && "code" in syncError
      && typeof syncError.code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(syncError.code) ? syncError.code : "UNAVAILABLE";
    expect(sync.status(), "Initial catalog SYNC: " + JSON.stringify({ status: sync.status(), errorCode })).toBe(201);
    async function findCode(markings: string[]) {
      const response = await page.request.get("/api/escalas/turnos?search=" + encodeURIComponent(markings.join(" ")));
      expect(response.status()).toBe(200);
      const result: TurnoCatalogPageDto = await response.json();
      const entry = result.entries.find(item => item.markings.join("|") === markings.join("|"));
      expect(entry).toBeTruthy();
      if (!entry) throw new Error("Expected catalog reference was not returned");
      expect(entry.code).toBeGreaterThanOrEqual(1500);
      return entry.code;
    }
    const firstCode = await findCode(["07:17", "11:17", "12:17", "16:41"]);
    await findCode(["08:19", "12:19", "13:19", "17:43"]);
    const manualCode = await findCode(["09:19", "13:19", "14:19", "18:43"]);
    const afterClosingCode = await findCode(["11:40", "15:40", "16:40", "21:04"]);
    await page.goto("/escala");
    await selectEscalasWorkspace(page, workspace);
    await openEscalasArea(page, "hours");
    await expect(page.getByRole("region", { name: "Grade mensal da filial", exact: true })).toHaveCount(0);
    await expect(page.getByText("Nenhum dia de trabalho ou folga foi criado", { exact: false })).toBeVisible();
    const exportPanel = await openIntegrationFiles(page);
    const initialCatalog = await catalogFilePreview(page, exportPanel, firstCode);
    const sealButton = exportPanel.getByRole("button", { name: "Fixar códigos e liberar arquivos", exact: true });
    const tooEarly = await directCatalogDownload(page, initialCatalog);
    if (initialCatalog.catalogPreparation) {
      await expect(sealButton).toHaveCount(0);
      await expect(exportPanel.getByText(/A primeira emissão precisa usar/)).toBeVisible();
      await expect(exportPanel.getByRole("button", { name: "Preparar cadastro em massa de jornadas", exact: true })).toBeDisabled();
      expect(tooEarly.status()).toBe(409);
      expect(await tooEarly.json()).toMatchObject({ error: { code: "TURNO_CATALOG_PREPARATION" } });
    } else if (tooEarly.status() === 409) {
      // Another scenario in the same database can have sealed without issuing a file.
      expect(await tooEarly.json()).toMatchObject({ error: { code: "TURNO_INITIAL_USED_ONLY" } });
    } else {
      expect(tooEarly.status()).toBe(200);
    }
    await queryReferences(exportPanel, [workspace]);
    await markFilter(exportPanel, "Filial", `Filial ${branch}`);
    await markFilter(exportPanel, "Colaborador", / · 0001 · Pessoa de teste$/);
    await markFilter(exportPanel, "Setor", `${branch} · Loja`);
    await markFilter(exportPanel, "Turno", new RegExp("^" + firstCode + " ·"));
    await markFilter(exportPanel, "Matrícula", "0001");
    await expect(exportPanel.getByText(/1 pessoa encontrada · 0 selecionados para conferir/)).toBeVisible();
    await expect(exportPanel.getByRole("button", { name: "Conferir seleção para arquivo", exact: true })).toBeDisabled();
    await markFilter(exportPanel, "Colaborador", / · 0002 · Pessoa excluída da geração$/); await markFilter(exportPanel, "Matrícula", "0002");
    await exportPanel.getByLabel("Referência para 0001", { exact: true }).selectOption("first");
    await exportPanel.getByRole("button", { name: "Selecionar todos os 2 resultados", exact: true }).click();
    let manifest = await conferFile(page, exportPanel);
    expect(manifest.mode).toBe("EMPLOYEES"); expect(manifest.counts.includedEmployees).toBe(2);
    expect(manifest).toMatchObject({ unchanged: [], rows: [{ previous: { code: "0026" } }, { previous: { code: "0026" } }] });
    expect(manifest.omissions).toEqual([]);
    if (manifest.catalogPreparation) {
      await expect(sealButton).toBeDisabled();
      await exportPanel.getByRole("checkbox", { name: "Confirmei os planejamentos e não preciso mais excluir ou renumerar códigos", exact: true }).check();
      const finalizing = page.waitForResponse(response => {
        const request = response.request();
        return request.method() === "POST" && new URL(response.url()).pathname === "/api/escalas/turnos/export/manifest"
          && request.postDataJSON()?.action === "FINALIZE_CODES";
      });
      await sealButton.click();
      const finalized = await finalizing;
      expect(finalized.status()).toBe(201);
      expect(finalized.request().postDataJSON()).toEqual({
        action: "FINALIZE_CODES", manifestId: manifest.manifestId, confirm: true, acceptOmissions: false,
      });
      const finalManifest = await finalized.json() as TurnoSelectionManifestDto;
      expect(finalManifest.catalogPreparation).toBeUndefined();
      expect(finalManifest).toMatchObject({ mode: "EMPLOYEES", selectionDigest: manifest.selectionDigest, rows: manifest.rows });
      await expect(sealButton).toHaveCount(0);
      manifest = finalManifest;
      const sealedButUnused = await directCatalogDownload(page, initialCatalog);
      expect(sealedButUnused.status()).toBe(409);
      expect(await sealedButUnused.json()).toMatchObject({ error: { code: "TURNO_INITIAL_USED_ONLY" } });
    }
    await expectTxt(page, exportPanel, manifest, "VINCULOS");
    expect((await directCatalogDownload(page, initialCatalog)).status()).toBe(200);
    for (const format of ["TXT1", "TXT2"] as const) {
      await expectTxt(page, exportPanel, manifest, format);
    }
    const catalogManifest = await catalogFilePreview(page, exportPanel, firstCode);
    expect(catalogManifest.catalogPreparation).toBeUndefined();
    await expectTxt(page, exportPanel, catalogManifest, "TXT2");
    await expectTxt(page, exportPanel, catalogManifest, "CADASTRO");
    const unchanged: EscalaWorkspace = await page.request.get("/api/escalas?id=" + workspace.id).then(response => response.json());
    expect(unchanged.input.assignments).toEqual(input.assignments);
    await openEscalasArea(page, "team");
    const team = page.locator("#escala-team-restrictions");
    const teamToggle = team.locator(":scope > summary").filter({ hasText: /^Ver colaboradores e ajustar cadastro$/ });
    await expect(teamToggle).toHaveCount(1);
    await expect(teamToggle).toBeVisible();
    await revealEscalasControl(teamToggle);
    await expect(team).toHaveAttribute("open", "");
    await team.getByRole("button", { name: "Alterar horário de Pessoa de teste", exact: true }).click();
    const swap = page.getByRole("region", { name: "Atribuir turno cadastrado a Pessoa de teste", exact: true });
    async function findSwapOption(code: number) {
      const back = swap.getByRole("button", { name: "Voltar à escolha", exact: true });
      if (await back.isVisible()) await back.click();
      const searching = page.waitForResponse(response => new URL(response.url()).pathname === "/api/escalas/turnos/opcoes" && new URL(response.url()).searchParams.get("search") === String(code));
      await swap.getByLabel("Buscar horário pelo código ou pelas horas", { exact: true }).fill(String(code));
      const response = await searching; expect(response.status()).toBe(200);
      const options: TurnoCatalogOptionsDto = await response.json();
      expect(options.context).toMatchObject({ workspaceId: workspace.id, employeeId: "person" });
      expect(options.entries.map(entry => entry.code)).toContain(code);
      return swap.getByRole("radio", { name: new RegExp("^" + code + " ·") });
    }
    async function chooseAndPreview(code: number) {
      await (await findSwapOption(code)).check();
      const previewing = page.waitForResponse(response => response.request().method() === "POST" && response.request().postDataJSON()?.action === "PREVIEW_SWAP");
      await swap.getByRole("button", { name: "Conferir troca de turno", exact: true }).click();
      const result = await previewing; expect(result.status()).toBe(200);
      expect(result.request().postDataJSON()).not.toHaveProperty("effectiveUntil");
      await expect(swap.getByText("Altera a referência de horário; não cria dias de trabalho nem folgas.", { exact: true })).toBeVisible();
      return result.json() as Promise<TurnoSwapPreviewDto>;
    }
    await swap.getByLabel("Aplicar a partir de", { exact: true }).fill("2026-12-10");
    await expect(await findSwapOption(afterClosingCode)).toBeDisabled();
    const invalidResponse = await page.request.post("/api/escalas/turnos", { headers, data: {
      action: "PREVIEW_SWAP", workspaceId: workspace.id, expectedRevision: workspace.revision, employeeId: "person",
      catalogCode: afterClosingCode, effectiveFrom: "2026-12-10",
    } });
    expect(invalidResponse.status()).toBe(200);
    const invalidPreview = await invalidResponse.json() as TurnoSwapPreviewDto;
    expect(invalidPreview.canApply).toBe(false);
    expect(invalidPreview.validationIssues).toContainEqual(expect.objectContaining({ code: "STORE_CLOSING_EXCEEDED" }));
    await expect(swap.getByRole("button", { name: "Salvar troca de turno", exact: true })).toHaveCount(0);
    const invalidApply = await page.request.post("/api/escalas/turnos", { headers, data: {
      action: "APPLY_SWAP", workspaceId: workspace.id, expectedRevision: workspace.revision, employeeId: "person",
      catalogCode: afterClosingCode, effectiveFrom: "2026-12-10",
      previewId: invalidPreview.previewId, confirm: true,
    } });
    expect(invalidApply.status()).toBe(422);
    expect(await invalidApply.json()).toMatchObject({ error: { code: "TURNO_VALIDATION_FAILED" } });
    const afterRejection: EscalaWorkspace = await page.request.get("/api/escalas?id=" + workspace.id).then(response => response.json());
    expect(afterRejection.revision).toBe(workspace.revision);
    expect(afterRejection.input.assignments).toEqual(unchanged.input.assignments);
    expect(afterRejection.input.employees).toEqual(unchanged.input.employees);
    expect((await chooseAndPreview(manualCode)).canApply).toBe(true);
    const applying = page.waitForResponse(response => response.request().method() === "POST" && response.request().postDataJSON()?.action === "APPLY_SWAP");
    await swap.getByRole("button", { name: "Salvar troca de turno", exact: true }).click();
    const applied = await applying;
    const nextRevision = workspace.revision + 1;
    expect(applied.status()).toBe(200);
    expect(await applied.json()).toMatchObject({ id: workspace.id, revision: nextRevision, status: "DRAFT" });
    const reloaded = await page.request.get("/api/escalas?id=" + workspace.id);
    expect(reloaded.status()).toBe(200);
    const afterSwap: EscalaWorkspace = await reloaded.json();
    expect(afterSwap.revision).toBe(nextRevision);
    expect(afterSwap.input.assignments).toEqual(input.assignments);
    expect(afterSwap.input.assignments.some(day => day.kind === "WORK")).toBe(false);
    const swappedScenario = page.getByRole("region", { name: `Filial ${afterSwap.input.branchCode} · ${afterSwap.input.branchName}`, exact: true });
    const savedStatus = swappedScenario.getByRole("status");
    await expect(savedStatus).toBeVisible();
    await expect(savedStatus).toHaveAttribute("data-state", "saved");
    await expect(savedStatus).toHaveText(`Rascunho · revisão ${nextRevision} · Salvo`);
    await openIntegrationFiles(page);
    await queryReferences(exportPanel, [afterSwap]);
    const manualChoice = exportPanel.getByLabel("Referência para 0001", { exact: true });
    await expect(manualChoice.locator("option")).toHaveCount(4);
    const manualOption = manualChoice.locator("option").filter({ hasText: "09:19" });
    await expect(manualOption).toHaveCount(1);
    await manualChoice.selectOption(await manualOption.getAttribute("value") ?? "");
    await exportPanel.getByRole("checkbox", { name: /^0001 · Pessoa de teste/ }).check();
    await exportPanel.getByRole("checkbox", { name: /^0002 · Pessoa excluída da geração/ }).check();
    const manualResult = await conferFile(page, exportPanel);
    expect(manualResult.counts.includedEmployees).toBe(2); expect(manualResult.omissions).toEqual([]);
    const lines = await expectTxt(page, exportPanel, manualResult, "TXT1");
    expect(lines.find(line => line[0] === "0001")?.slice(1)).toEqual(["09:19", "13:19", "14:19", "18:43"]);
    expect(lines.find(line => line[0] === "0002")?.slice(1)).toEqual(["07:17", "11:17", "12:17", "16:41"]);
    await openEscalasArea(page, "team");
    await revealEscalasControl(teamToggle);
    await expect(team).toHaveAttribute("open", "");
    await expect(team.getByRole("button", { name: "Alterar horário de Pessoa de teste", exact: true })).toBeEnabled();
    await team.getByRole("button", { name: "Alterar horário de Pessoa de teste", exact: true }).click();
    expect((await chooseAndPreview(firstCode)).canApply).toBe(true);
    const saved = await page.request.post("/api/escalas", { headers, data: { action: "SAVE", id: workspace.id, expectedRevision: afterSwap.revision, input: { ...afterSwap.input, branchName: "Catálogo sintético atualizado" } } });
    expect(saved.status()).toBe(200);
    const conflicting = page.waitForResponse(response => response.request().method() === "POST" && response.request().postDataJSON()?.action === "APPLY_SWAP");
    await swap.getByRole("button", { name: "Salvar troca de turno", exact: true }).click();
    expect((await conflicting).status()).toBe(409);
    await expect(swap.getByRole("alert")).toContainText(/revisão|atualize/i);
    const afterConflict: EscalaWorkspace = await page.request.get("/api/escalas?id=" + workspace.id).then(response => response.json());
    expect(afterConflict.input.assignments).toEqual(afterSwap.input.assignments);
    expect(afterConflict.input.employees.find(person => person.id === "person")?.shiftIds).toEqual(afterSwap.input.employees.find(person => person.id === "person")?.shiftIds);
  });
});
}

// The database is disposable; catalog entries persist across tenant fixtures within that database.
test.describe("global catalog lifecycle", () => {
test.describe.configure({ retries: 0 });
test("global catalog adds references atomically and stale pagination cannot pollute a new search", async ({ browser }) => {
  test.skip(process.env.E2E_MUTATION !== "1", "Requires a disposable isolated database");
  test.setTimeout(150_000);
  const scope = await ownedAccountScope(browser); const page = scope.admin;
  const headers = { origin: new URL(page.url()).origin };
  const workspaces: EscalaWorkspace[] = [];
  try {
    const before = await catalogSnapshot(page);
    const occupied = new Set(before.map(entry => entry.markings.join(" ")));
    const clock = (time: number) => `${String(Math.floor(time / 60)).padStart(2, "0")}:${String(time % 60).padStart(2, "0")}`;
    const synthetic = Array.from({ length: 240 }, (_, i) => {
      const start = 360 + i, marks = [start, start + 240, start + 303, start + 543];
      return { marks, signature: marks.map(clock).join(" ") };
    }).filter(({ signature }) => !occupied.has(signature)).slice(0, 32);
    expect(synthetic).toHaveLength(32);
    for (let branchIndex = 0; branchIndex < 2; branchIndex++) {
      const input = newInput((branchIndex ? "8" : "9") + Date.now().toString().slice(-7), "Filial sintética", "2026-12", 40);
      input.generationMode = "HOURS_ONLY";
      input.shifts = synthetic.slice(branchIndex * 16, (branchIndex + 1) * 16).map(({ marks: [start, firstEnd, secondStart, end] }, i) => {
        return { id: `shift-${i}`, name: `Referência ${i}`, segments: [{ kind: "WORK" as const, start, end: firstEnd },
          { kind: "BREAK" as const, start: firstEnd, end: secondStart }, { kind: "WORK" as const, start: secondStart, end }] };
      });
      input.employees = input.shifts.map((shift, i) => ({ ...newEmployee(40, [shift.id]), id: `person-${i}`, registration: `${branchIndex + 1}${String(i).padStart(4, "0")}`, name: `Pessoa ${i}`, sector: "Loja", role: "Repositor", activeFrom: "2020-01-01", scheduleMode: "TIMED", sourceSchedule: previousPayroll }));
      const response = await page.request.post("/api/escalas", { headers, data: { action: "CREATE", input } });
      expect(response.status()).toBe(201); workspaces.push(scope.trackWorkspace(await response.json() as EscalaWorkspace));
    }
    await page.goto("/escala"); await selectEscalasWorkspace(page, workspaces[0]);
    const panel = await openIntegrationFiles(page);
    await queryReferences(panel, [...workspaces].reverse());
    await panel.getByRole("button", { name: "Selecionar todos os 32 resultados", exact: true }).click();
    const manifest = await conferFile(page, panel); expect(manifest.omissions).toHaveLength(32);
    expect(new Set(manifest.omissions.map(omission => omission.reason))).toEqual(new Set(["CATALOG_REQUIRED"]));
    await panel.getByLabel(/Confirmo o cadastro das referências/).check();
    let syncCount = 0;
    page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/escalas/turnos" && request.postDataJSON()?.action === "SYNC") syncCount++; });
    const sync = page.waitForResponse(response => response.request().method() === "POST" && response.request().postDataJSON()?.action === "SYNC");
    await panel.getByRole("button", { name: "Cadastrar referências confirmadas", exact: true }).click();
    const result = await sync; expect(result.status()).toBe(201);
    expect(result.request().postDataJSON().sources).toHaveLength(2); expect(syncCount).toBe(1);
    const batch = await result.json() as TurnoCatalogSyncResult;
    expect(batch).toMatchObject({ createdCount: 32, unchangedCount: 0 });
    expect(batch.entries.map(entry => entry.markings.join(" ")).sort()).toEqual(synthetic.map(shift => shift.signature).sort());
    const knownCodes = new Set(before.map(entry => entry.code));
    expect(batch.entries.every(entry => !knownCodes.has(entry.code))).toBe(true);
    expect(new Set(batch.entries.map(entry => entry.code)).size).toBe(32);
    const page1 = await catalogPage(page);
    if (!page1.nextCursor) throw new Error("The first catalog page must expose the remaining definitions");
    const page2 = await catalogPage(page, page1.nextCursor);
    const complete = await catalogSnapshot(page);
    expect([...page1.entries, ...page2.entries]).toEqual(complete.slice(0, 60));
    expect(complete).toEqual(expect.arrayContaining([...before, ...batch.entries]));
    const active = complete.filter(entry => !entry.archived);
    const repeat = await page.request.post("/api/escalas/turnos", { headers, data: result.request().postDataJSON() });
    expect(repeat.status()).toBe(201);
    const repeated = await repeat.json() as TurnoCatalogSyncResult;
    expect(repeated).toEqual({ createdCount: 0, unchangedCount: 32, entries: batch.entries });
    expect(await catalogSnapshot(page)).toEqual(complete);
    await page.locator('button[aria-controls="escala-area-team"]').click();
    const team = page.locator("#escala-team-restrictions");
    const teamToggle = team.locator(":scope > summary").filter({ hasText: /^Ver colaboradores e ajustar cadastro$/ });
    await expect(teamToggle).toHaveCount(1);
    await expect(teamToggle).toBeVisible();
    await revealEscalasControl(teamToggle);
    await expect(team).toHaveAttribute("open", "");
    const initialOptionsResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/escalas/turnos/opcoes" && url.searchParams.get("workspaceId") === workspaces[0].id
        && url.searchParams.get("employeeId") === "person-0" && url.searchParams.get("cursor") === "0";
    });
    await team.getByRole("button", { name: "Alterar horário de Pessoa 0", exact: true }).click();
    const swap = page.getByRole("region", { name: "Atribuir turno cadastrado a Pessoa 0", exact: true });
    const initialOptions = await initialOptionsResponse; expect(initialOptions.status()).toBe(200);
    const initialPage: TurnoCatalogOptionsDto = await initialOptions.json();
    expect(initialPage.context).toEqual({ workspaceId: workspaces[0].id, employeeId: "person-0",
      revision: workspaces[0].revision, effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-31" });
    expect(initialPage.entries.map(entry => entry.code)).toEqual(active.slice(0, 30).map(entry => entry.code));
    expect(initialPage.nextCursor).toBe(String(active[29].code));
    const more = swap.getByRole("button", { name: "Carregar mais turnos", exact: true });
    await expect(more).toBeVisible();
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let captured!: (response: APIResponse) => void; const pending = new Promise<APIResponse>(resolve => { captured = resolve; });
    await page.route("**/api/escalas/turnos/opcoes?*", async route => {
      if (new URL(route.request().url()).searchParams.get("cursor") === "0") return route.continue();
      const response = await route.fetch(); captured(response); await gate; await route.fulfill({ response }).catch(() => {});
    });
    const pageSettled = new Promise<void>(resolve => {
      const settled = (request: import("@playwright/test").Request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/escalas/turnos/opcoes" && url.searchParams.get("cursor") !== "0") {
          page.off("requestfinished", settled); page.off("requestfailed", settled); resolve();
        }
      };
      page.on("requestfinished", settled); page.on("requestfailed", settled);
    });
    const radios = swap.getByRole("radio");
    try {
      await more.click();
      const oldResponse = await pending; expect(oldResponse.status()).toBe(200);
      const oldPage: TurnoCatalogOptionsDto = await oldResponse.json();
      expect(oldPage.entries.map(entry => entry.code)).toEqual(active.slice(30, 60).map(entry => entry.code));
      expect(oldPage.context).toEqual(initialPage.context);
      const exactClock = batch.entries[0].markings.join(" ");
      const searchB = page.waitForResponse(response => { const url = new URL(response.url()); return url.pathname === "/api/escalas/turnos/opcoes" && url.searchParams.get("search") === exactClock && url.searchParams.get("cursor") === "0"; });
      await swap.getByLabel("Buscar horário pelo código ou pelas horas").fill(exactClock);
      const searchResult = await searchB; expect(searchResult.status()).toBe(200);
      const searchPage: TurnoCatalogOptionsDto = await searchResult.json();
      expect(searchPage.context).toEqual(initialPage.context);
      expect(searchPage.entries).toEqual([batch.entries[0]]);
      await expect(radios).toHaveCount(1);
      await expect(radios.first()).toHaveAccessibleName(new RegExp("^" + batch.entries[0].code + " ·"));
      await expect(more).toHaveCount(0);
    } finally { release(); await page.unrouteAll({ behavior: "wait" }); }
    await pageSettled;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(radios).toHaveCount(1);
    await expect(radios.first()).toHaveAccessibleName(new RegExp("^" + batch.entries[0].code + " ·"));
    await expect(more).toHaveCount(0);
  } finally {
    for (const workspace of workspaces) {
      const current: EscalaWorkspace = await page.request.get("/api/escalas?id=" + workspace.id).then(response => response.json());
      expect(current.status).toBe("DRAFT"); expect(current.input.branchCode).toBe(workspace.input.branchCode);
      expect((await page.request.delete("/api/escalas", { headers, data: { workspaceId: current.id, expectedRevision: current.revision } })).status()).toBe(200);
    }
    await scope.cleanup();
  }
});
});
registerCatalogChoices();
