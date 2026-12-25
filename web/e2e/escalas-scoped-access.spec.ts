import { expect, test as base } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { strFromU8, unzipSync } from "fflate";
import { newEmployee, newInput, changeMixed42Sectors } from "../src/components/escalas/workspace/workspace-model";
import type { WorkforceImportPreview } from "../src/components/escalas/workforce/workforce-panel-client";
import type { EscalaInput, EscalaWorkspace } from "../src/lib/escalas/types";
import type { TurnoCatalogSyncResult, TurnoSwapPreviewDto } from "../src/lib/escalas/shift-catalog/contracts";
import { pdfJsServerDocumentOptions } from "../src/lib/pdf/pdfjs-server";
import {
  downloadBytes,
  employeeCsv,
  ensureSyntheticFpre136Clock,
  nominalEntry,
  operationalCapabilities,
  ownedAccountScope,
  prepareBasicExport,
  readWorkspace,
  responseWorkspace,
  syntheticBranch,
} from "./escalas-access-fixtures";
import { discardOpeningPreview, fillPlanningCreationMonth, openEscalasArea, revealEscalasControl, selectEscalasWorkspace } from "./escalas-selection";
import { escalaCommandUrl } from "../src/lib/escalas/workspace/command-url";

type OwnedScope = Awaited<ReturnType<typeof ownedAccountScope>>;
type NominalInfrastructure = { foreign: OwnedScope; second: BrowserContext; other: Page };

let ownedNominalScope: OwnedScope | undefined;
function nominalScope() {
  if (!ownedNominalScope) throw new Error("The nominal tenant has not been provisioned");
  return ownedNominalScope;
}

function usesIsolatedNominalProfile() {
  return process.env.E2E_MUTATION === "1" && process.env.E2E_SUITE_PHASE === "nominal";
}

async function warmDevelopmentRoutes(admin: Page) {
  if (process.env.E2E_PRODUCTION === "1") return;
  // Compile routes using requests that never load a workspace, change permissions or warm the PDF cache.
  for (const [path, status] of [
    ["/escala", 200],
    ["/api/escalas/export", 400],
    ["/api/escalas/operational-report", 400],
    ["/api/escalas/turnos/report", 400],
  ] as const) {
    const response = await admin.request.get(path, { maxRedirects: 0, timeout: 40_000 });
    try {
      expect(response.status(), "Development warmup " + path).toBe(status);
    } finally {
      await response.dispose();
    }
  }
}

const test = base.extend<{ scenarioScope: OwnedScope; nominalInfrastructure: NominalInfrastructure }>({
  scenarioScope: async ({}, use) => {
    const scope = nominalScope();
    await scope.withScenarioAdmin(() => use(scope));
  },
  nominalInfrastructure: [
    async ({ browser, scenarioScope: scope }, use) => {
      let foreign: OwnedScope | undefined;
      let second: BrowserContext | undefined;
      const failures: unknown[] = [];
      try {
        const [external, secondary] = await Promise.allSettled([
          ownedAccountScope(browser, undefined, "nominal-foreign-tenant").then(value => {
            foreign = value;
            return value;
          }),
          (async () => {
            second = await scope.newContext();
            return { second, other: await second.newPage() };
          })(),
        ]);
        if (external.status === "rejected" || secondary.status === "rejected") {
          throw new AggregateError(
            [external, secondary].flatMap(result => (result.status === "rejected" ? [result.reason] : [])),
            "Nominal infrastructure setup failed.",
          );
        }
        await use({ foreign: external.value, ...secondary.value });
      } catch (cause) {
        failures.push(cause);
      } finally {
        for (const cleanup of [() => second?.close(), () => foreign?.cleanup()]) {
          try {
            await cleanup();
          } catch (cause) {
            failures.push(cause);
          }
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, "Nominal infrastructure setup or cleanup failed.");
    },
    { scope: "test", timeout: 120_000 },
  ],
});

// The runner reserves one disposable tenant before server boot. Scenarios use separate
// operators, workspaces and browser contexts, and run serially because the mode is tenant-wide.
test.skip(() => !usesIsolatedNominalProfile(), "Requires an explicitly authorized disposable nominal database");
// Routes compiled on demand can take longer than the app response itself on the isolated runner.
test.use({ trace: "off", screenshot: "off", video: "off", actionTimeout: 40_000 });
test.describe.configure({ mode: "serial", retries: 0, timeout: 240_000 });

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const slug = process.env.E2E_EXCLUSIVE_SCOPED_TENANT_SLUG;
  if (!usesIsolatedNominalProfile() || !slug || !/^e2e-[a-z0-9]+-[a-f0-9]{16}$/.test(slug) || process.env.DEFAULT_TENANT_SLUG !== slug) {
    throw new Error("Set a fresh E2E_EXCLUSIVE_SCOPED_TENANT_SLUG and the same DEFAULT_TENANT_SLUG before server boot; never reuse principal");
  }
  ownedNominalScope = await ownedAccountScope(browser, slug, "nominal-owned-tenant");
  await warmDevelopmentRoutes(ownedNominalScope.admin);
});

test.afterAll(async () => {
  test.setTimeout(120_000);
  await ownedNominalScope?.cleanup();
});

async function pdfText(bytes: Buffer) {
  expect(bytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");
  expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(0);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument(pdfJsServerDocumentOptions(Uint8Array.from(bytes)));
  try {
    const document = await task.promise,
      parts: string[] = [];
    for (let i = 1; i <= document.numPages; i++) {
      const content = await (await document.getPage(i)).getTextContent();
      parts.push(
        content.items
          .filter(item => "str" in item)
          .map(item => item.str)
          .join(" "),
      );
    }
    return parts.join(" ").replace(/\s+/g, " ");
  } finally {
    await task.destroy();
  }
}

async function expectBasicDownloads(page: Page, workspace: EscalaWorkspace, employeeName: string) {
  await openEscalasArea(page, "files");
  for (const format of ["pdf", "xlsx"] as const) {
    const expected = await prepareBasicExport(page, workspace, format === "pdf" ? "PDF" : "XLSX");
    const link = page.getByRole("link", { name: `Baixar ${format.toUpperCase()}`, exact: true });
    await expect(link).toHaveAttribute("download", new RegExp(`-r${workspace.revision}-both\\.${format}$`));
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15_000 }), link.click()]);
    try {
      const bytes = await downloadBytes(download);
      expect(bytes.equals(expected), `Arquivo ${format}: ${bytes.length} baixados, ${expected.length} enviados`).toBe(true);
      if (format === "pdf") {
        const text = await pdfText(bytes);
        expect(text).toContain(employeeName);
        expect(text).not.toMatch(/Desfalques de cobertura|Capacidade semanal/);
      } else {
        const archive = unzipSync(bytes);
        expect(strFromU8(archive["xl/workbook.xml"])).not.toMatch(/Capacidade|Desfalques|Análises|Analises/);
      }
    } finally {
      await download.delete();
    }
  }
}

function reviewedConfiguration(input: EscalaInput): EscalaInput["policy"] {
  return { ...input.policy, source: "Referência sintética E2E", reviewed: true, reviewedBy: "Conferência administrativa E2E" };
}

function nominalInput(branchPrefix: string) {
  const input = newInput(syntheticBranch(branchPrefix), "Filial autorizada", "2026-12", 40);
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
    { ...newEmployee(40, "day"), id: "person", registration: "0001", name: "Pessoa nominal", sector: "Loja", role: "Operador", activeFrom: "2020-01-01" },
  ];
  input.policy = { ...reviewedConfiguration(input), holidayDates: ["2026-12-25"], closedDates: ["2026-12-25"] };
  input.employees[0].scheduleMode = "TIMED";
  input.assignments = [
    { employeeId: "person", date: "2026-12-09", kind: "ABSENCE", locked: true },
    { employeeId: "person", date: "2026-12-25", kind: "HOLIDAY", locked: true },
  ];
  return input;
}

async function editName(page: Page, previous: string, next: string) {
  await openEscalasArea(page, "team");
  const edit = page.getByRole("button", { name: `Editar ${previous}`, exact: true, includeHidden: true });
  await revealEscalasControl(edit);
  await edit.click();
  const form = page.getByRole("form", { name: "Editar colaborador", exact: true });
  await form.getByLabel("Nome completo", { exact: true }).fill(next);
  await form.getByRole("button", { name: "Aplicar cadastro à proposta", exact: true }).click();
}

test("nominal access owns its scope, preserves admin configuration, operates the roster and revokes stale contexts and downloads", async ({
  page,
  nominalInfrastructure,
  scenarioScope: scope,
}) => {
  test.setTimeout(360_000);
  const { foreign, second, other } = nominalInfrastructure;
  const headers = scope.headers;
  const post = (data: Record<string, unknown>) => page.request.post(escalaCommandUrl(data.action), { headers, data });
  let heldRelease = () => {};
  try {
    const input = nominalInput("AUTHORIZED");
    const approved = await scope.approve(input);
    const legacyInput = { ...newInput(input.branchCode, input.branchName, "2027-01", 40), employees: input.employees, shifts: input.shifts };
    const legacyWorkspace = scope.trackWorkspace(
      await responseWorkspace(
        await scope.post({
          action: "CREATE",
          input: legacyInput,
        }),
        201,
      ),
    );
    const extraRegistration = "0002";
    const importCommand = {
      purpose: "EMPLOYEES",
      workspaceId: legacyWorkspace.id,
      expectedRevision: legacyWorkspace.revision,
      startDate: legacyWorkspace.input.startDate,
      endDate: legacyWorkspace.input.endDate,
      completeScopeConfirmed: true,
    };
    const importFile = {
      name: "equipe-sintetica.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(employeeCsv(["0001", extraRegistration]).toString("utf8").replace("Pessoa 0001", "Pessoa nominal")),
    };
    const importPreview = await scope.admin.request.post("/api/escalas/import", {
      headers,
      multipart: {
        command: JSON.stringify({ ...importCommand, action: "PREVIEW_REPLACE" }),
        file: importFile,
      },
    });
    expect(importPreview.status()).toBe(200);
    const { preview: reviewedImport } = (await importPreview.json()) as {
      preview: import("../src/lib/escalas/imports/import-sync-contracts").ImportSyncPreview;
    };
    expect(reviewedImport).toMatchObject({ canApply: true, counts: { addedPeople: 1 } });
    const importApplied = await scope.admin.request.post("/api/escalas/import", {
      headers,
      multipart: {
        command: JSON.stringify({ ...importCommand, action: "APPLY_REPLACE", confirm: true, expectedImpactHash: reviewedImport.expectedImpactHash }),
        file: importFile,
      },
    });
    expect(importApplied.status()).toBe(200);
    const { workspace: importedWorkspace } = (await importApplied.json()) as { workspace: EscalaWorkspace };
    const importedExtra = importedWorkspace.input.employees.find(person => person.registration === extraRegistration);
    if (!importedExtra) throw new Error("Imported synthetic employee missing from confirmed revision");
    let administrative = newInput(syntheticBranch("ADMIN"), "Configuração administrativa", "2026-12", 42);
    administrative.employees = [
      {
        ...newEmployee(42, administrative.shifts[0].id),
        id: "admin-person",
        registration: "0099",
        name: "Pessoa administrativa",
        sector: "Loja",
        role: "Operador",
        activeFrom: "2020-01-01",
      },
    ];
    administrative.policy = reviewedConfiguration(administrative);
    administrative.employees[0].scheduleMode = "TIMED";
    administrative = changeMixed42Sectors(administrative, ["Loja"]);
    expect(administrative.mixed42Sectors).toEqual(["Loja"]);
    const adminPolicy = await scope.approve(administrative);
    const adminOnlyWorkspace = scope.trackWorkspace(
      await responseWorkspace(await scope.post({ action: "CREATE_APPROVED", approvedPolicyVersionId: adminPolicy.id }), 201),
    );
    await scope.admin.goto("/escala");
    await selectEscalasWorkspace(scope.admin, adminOnlyWorkspace);
    await openEscalasArea(scope.admin, "generate");
    await expect(scope.admin.getByLabel("Jornada semanal", { exact: true })).toHaveValue("42");
    const mixed = scope.admin.getByRole("group", { name: "Setores com dias de 8h e 9h", exact: true, includeHidden: true });
    await revealEscalasControl(mixed);
    await expect(mixed.getByRole("checkbox", { name: "Loja", exact: true })).toBeChecked();
    await expect(mixed.getByRole("checkbox", { name: "Loja", exact: true })).toBeEnabled();
    const operator = await scope.createOperator([
      { branchCode: input.branchCode, active: true, capabilities: ["workspace.create", ...operationalCapabilities] },
    ]);
    const otherOperator = await scope.createOperator([{ branchCode: input.branchCode, active: true, capabilities: [...operationalCapabilities] }]);

    // Admission #1: default ADMIN_ONLY fails closed, even for a registered name.
    await page.goto("/escala");
    const username = page.getByLabel("Nome cadastrado", { exact: true });
    await expect(username).toBeFocused();
    await username.fill(operator.username);
    const admission = page.waitForResponse(
      response =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/escalas/access/session" &&
        response.request().postDataJSON()?.username === operator.username,
    );
    await page.getByRole("button", { name: "Liberar planejamento", exact: true }).click();
    expect((await admission).status()).toBe(401);
    await expect(username).toHaveAttribute("aria-invalid", "true");
    await expect(username).toHaveAttribute("aria-describedby", "escala-access-error escala-access-help");
    await expect(page.locator("#escala-access-error").and(page.getByRole("alert"))).toBeVisible();
    await expect(username).toBeFocused();
    await scope.setMode("SCOPED");
    // Admission #2: the browser supplies only the registered name, never a password or role.
    const access = await nominalEntry(page, operator.username, { reuseOpenForm: true });
    expect(access.access.role).toBe("OPERATIONAL");
    expect(access.context.administrator).toBe(false);
    expect(access.context.allBranches).toBe(false);
    expect(access.context.branches.map(branch => branch.code)).toEqual([input.branchCode]);
    const cookie = (await page.context().cookies()).find(value => value.name === "perfectutilitares.escalas-access");
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Strict" });
    expect((await page.request.get("/api/admin/users")).status()).toBe(401);
    expect((await page.request.get("/api/unimed/access/session")).status()).toBe(401);

    const payrollPreview = { action: "PREVIEW_PAYROLL_REFERENCES", includeValidator: false, supplements: [{ code: "1298", markings: "06:13 12:13" }] };
    const adminPreview = await scope.admin.request.post("/api/escalas/turnos", { headers, data: payrollPreview });
    expect(adminPreview.status()).toBe(200);
    const { previewId } = (await adminPreview.json()) as { previewId: string };
    expect(previewId).toMatch(/^[a-f0-9]{64}$/);
    for (const data of [payrollPreview, { ...payrollPreview, action: "APPLY_PAYROLL_REFERENCES", previewId, confirm: true }]) {
      const denied = await page.request.post("/api/escalas/turnos", { headers, data });
      expect(denied.status()).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: "ESCALA_ACTION_FORBIDDEN" } });
    }

    await page.getByText("Criar planejamento", { exact: true }).click();
    await fillPlanningCreationMonth(page, "2026-12");
    await page.getByLabel("Configuração aprovada", { exact: true }).selectOption(approved.id);
    const creating = page.waitForResponse(response => {
      if (response.request().method() !== "POST") return false;
      const request = response.request().postDataJSON();
      return request?.action === "CREATE_MONTH" && request.approvedPolicyVersionId === approved.id;
    });
    await page.getByRole("button", { name: "Criar com esta equipe", exact: true }).click();
    const createdResponse = await creating;
    expect(createdResponse.status()).toBe(201);
    let workspace = scope.trackWorkspace((await createdResponse.json()) as EscalaWorkspace);
    expect(workspace).toMatchObject({ approvedPolicyVersionId: approved.id, status: "DRAFT", teamSeed: "LATEST_IMPORT" });
    expect(workspace.input).toMatchObject({ startDate: "2026-12-01", endDate: "2026-12-31", planningWeekStartsOn: "SUNDAY" });
    expect(workspace.input.employees.map(person => person.registration).sort()).toEqual(["0001", extraRegistration]);
    expect(workspace.input.employees).toContainEqual(expect.objectContaining({ id: importedExtra.id, registration: extraRegistration }));
    expect(workspace.input.assignments).toEqual(expect.arrayContaining(input.assignments));
    workspace = await responseWorkspace(
      await post({
        action: "REMOVE_EMPLOYEE",
        id: workspace.id,
        expectedRevision: workspace.revision,
        employeeId: importedExtra.id,
      }),
    );
    expect(workspace.input.employees.map(person => person.registration)).toEqual(["0001"]);
    workspace = await responseWorkspace(
      await post({
        action: "ADD_EMPLOYEE",
        id: workspace.id,
        expectedRevision: workspace.revision,
        regimeModelId: "regime-person",
        registration: extraRegistration,
        name: "Pessoa cadastrada",
      }),
    );
    const enrolled = workspace.input.employees.find(person => person.registration === extraRegistration);
    if (!enrolled) throw new Error("Manually enrolled synthetic employee missing from current revision");
    expect(enrolled).toMatchObject({ name: "Pessoa cadastrada" });
    workspace = await responseWorkspace(
      await post({
        action: "REMOVE_EMPLOYEE",
        id: workspace.id,
        expectedRevision: workspace.revision,
        employeeId: enrolled.id,
      }),
    );
    expect(workspace.input.employees.map(person => person.registration)).toEqual(["0001"]);
    expect(workspace.input.assignments).toEqual(expect.arrayContaining(input.assignments));
    const foreignWorkspace = foreign.trackWorkspace(
      await responseWorkspace(await foreign.post({ action: "CREATE", input: { ...input, branchName: "Outro tenant sintético" } }), 201),
    );
    expect((await page.request.get(`/api/escalas?id=${foreignWorkspace.id}`)).status()).toBe(404);
    expect((await page.request.get(`/api/escalas/export?id=${foreignWorkspace.id}&revision=${foreignWorkspace.revision}&format=pdf`)).status()).toBe(404);
    for (const action of ["SAVE", "GENERATE"] as const)
      expect(
        (
          await post({ action, id: foreignWorkspace.id, expectedRevision: foreignWorkspace.revision, ...(action === "SAVE" ? { input: workspace.input } : {}) })
        ).status(),
      ).toBe(404);
    // Operators have no delete capability, so both owned and foreign IDs are denied before lookup.
    const deleteBody = { workspaceId: foreignWorkspace.id, expectedRevision: foreignWorkspace.revision };
    expect((await page.request.delete("/api/escalas", { headers, data: deleteBody })).status()).toBe(403);
    expect((await page.request.delete("/api/escalas", { headers, data: { workspaceId: workspace.id, expectedRevision: workspace.revision } })).status()).toBe(
      403,
    );
    // The authorized administrator still cannot resolve an ID from another tenant.
    expect((await scope.admin.request.delete("/api/escalas", { headers, data: deleteBody })).status()).toBe(404);
    expect((await readWorkspace(foreign.admin, foreignWorkspace.id)).revision).toBe(foreignWorkspace.revision);
    await page.reload();
    await selectEscalasWorkspace(page, workspace);
    await expect(page.getByLabel("Ano", { exact: true }).locator('option[value="2027"]')).toHaveCount(1);
    const draftTarget = { id: importedWorkspace.id, expectedRevision: importedWorkspace.revision };
    const [listResponse, draftResponse] = await Promise.all([page.request.get("/api/escalas"), page.request.get(`/api/escalas?id=${draftTarget.id}`)]);
    expect(listResponse.status()).toBe(200);
    const list = (await listResponse.json()) as { workspaces: EscalaWorkspace[] };
    expect(list.workspaces.map(({ id, revision }) => ({ id, revision }))).toEqual([
      { id: draftTarget.id, revision: draftTarget.expectedRevision },
      { id: workspace.id, revision: workspace.revision },
    ]);
    const draft = await responseWorkspace(draftResponse);
    expect(access.context.branches[0].capabilities).not.toContain("workspace.publish");
    expect(draft).toMatchObject({
      id: draftTarget.id,
      revision: draftTarget.expectedRevision,
      status: "DRAFT",
      canEdit: true,
      canPublish: false,
      approvedPolicyVersionId: null,
      input: { visibleMonth: "2027-01" },
    });
    const validation = await post({ action: "VALIDATE", ...draftTarget, input: draft.input });
    expect(validation.status()).toBe(200);
    expect(await validation.json()).toMatchObject({ valid: expect.any(Boolean) });
    expect((await page.request.get(`/api/escalas?id=${adminOnlyWorkspace.id}`)).status()).toBe(403);
    expect((await post({ action: "GENERATE", id: adminOnlyWorkspace.id, expectedRevision: adminOnlyWorkspace.revision })).status()).toBe(403);
    await openEscalasArea(page, "generate");
    await expect(page.getByLabel("Jornada semanal", { exact: true })).toHaveValue("40");
    await expect(page.getByText(/^Alternar dias de 8h e 9h/)).toHaveCount(0);
    await openEscalasArea(page, "files");
    const reports = page.locator("#escala-area-files").getByRole("region", { name: "Relatórios e gráficos PDF", exact: true });
    await expect(reports).toBeVisible();
    await expect(page.getByRole("button", { name: "Empresa", exact: true, includeHidden: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Relatórios de horários", exact: true, includeHidden: true })).toHaveCount(0);
    await openEscalasArea(page, "team");
    await expect(page.getByText("Importar ou atualizar arquivos da equipe", { exact: true })).toHaveCount(0);

    // Probe each guard separately: removing the holiday is a calendar conflict, not the absence permission check.
    const alterations: { label: string; patch: Partial<EscalaInput>; status: number; code: string }[] = [
      { label: "fora do regime", patch: { mixed42Sectors: ["Loja"] }, status: 403, code: "ESCALA_PROTECTED_INPUT" },
      {
        label: "turno aprovado",
        patch: { shifts: workspace.input.shifts.map(shift => ({ ...shift, name: "Definição indevida" })) },
        status: 403,
        code: "ESCALA_PROTECTED_INPUT",
      },
      {
        label: "limite de dias seguidos",
        patch: { policy: { ...workspace.input.policy, maxConsecutiveWorkDays: 4 } },
        status: 403,
        code: "ESCALA_PROTECTED_INPUT",
      },
      {
        label: "afastamento protegido",
        patch: { assignments: workspace.input.assignments.filter(day => day.kind !== "ABSENCE") },
        status: 403,
        code: "ESCALA_PROTECTED_INPUT",
      },
      {
        label: "feriado fechado",
        patch: { assignments: workspace.input.assignments.filter(day => day.kind !== "HOLIDAY") },
        status: 409,
        code: "ESCALA_MANUAL_HOLIDAY",
      },
    ];
    for (const { label, patch, status, code } of alterations) {
      const denied = await post({ action: "SAVE", id: workspace.id, expectedRevision: workspace.revision, input: { ...workspace.input, ...patch } });
      const responseCode = (await denied.json()).error?.code;
      expect({ status: denied.status(), code: responseCode }, label).toEqual({ status, code });
    }
    const unchanged = await readWorkspace(scope.admin, workspace.id);
    expect(unchanged.revision).toBe(workspace.revision);
    expect(unchanged.input).toEqual(workspace.input);
    expect(
      (
        await page.request.post("/api/escalas/turnos", {
          headers,
          data: { action: "SYNC", confirm: true, sources: [{ workspaceId: workspace.id, expectedRevision: workspace.revision, localShiftIds: ["day"] }] },
        })
      ).status(),
    ).toBe(403);
    expect((await page.request.get("/api/escalas/import?purpose=EMPLOYEES")).status()).toBe(403);
    const deniedImport = await page.request.post("/api/escalas/import", {
      headers,
      multipart: {
        command: JSON.stringify({
          action: "PREVIEW_REPLACE",
          purpose: "EMPLOYEES",
          workspaceId: workspace.id,
          expectedRevision: workspace.revision,
          startDate: workspace.input.startDate,
          endDate: workspace.input.endDate,
          completeScopeConfirmed: true,
        }),
        file: { name: "equipe-sintetica.csv", mimeType: "text/csv", buffer: employeeCsv(["0001"]) },
      },
    });
    expect(deniedImport.status()).toBe(403);
    expect((await page.request.get("/api/escalas/access/admin")).status()).toBe(403);
    expect((await page.request.post("/api/escalas/approved-policy", { headers, data: { action: "REVOKE", id: approved.id } })).status()).toBe(403);
    expect((await post({ action: "PUBLISH", id: workspace.id, expectedRevision: workspace.revision })).status()).toBe(403);

    // The administrator creates the definition. The branch may only assign that existing permitted reference.
    const synced = await scope.admin.request.post("/api/escalas/turnos", {
      headers,
      data: { action: "SYNC", confirm: true, sources: [{ workspaceId: workspace.id, expectedRevision: workspace.revision, localShiftIds: ["day"] }] },
    });
    expect(synced.status()).toBe(201);
    const catalog = (await synced.json()) as TurnoCatalogSyncResult;
    expect(catalog.entries).toHaveLength(1);
    expect(catalog.entries[0].code).toBeGreaterThanOrEqual(1500);
    await discardOpeningPreview(page);
    const swapButton = page
      .locator("#escala-team-restrictions")
      .getByRole("button", { name: "Alterar horário de Pessoa nominal", exact: true, includeHidden: true });
    await revealEscalasControl(swapButton);
    await expect(swapButton).toBeEnabled();
    await swapButton.click();
    const swap = page.getByRole("region", { name: "Atribuir turno cadastrado a Pessoa nominal", exact: true });
    await swap.getByRole("radio", { name: new RegExp(`^${catalog.entries[0].code} ·`) }).check();
    const previewing = page.waitForResponse(response => response.request().method() === "POST" && response.request().postDataJSON()?.action === "PREVIEW_SWAP");
    await swap.getByRole("button", { name: "Conferir troca de turno", exact: true }).click();
    const swapResponse = await previewing;
    expect(swapResponse.status()).toBe(200);
    const preview = (await swapResponse.json()) as TurnoSwapPreviewDto;
    expect(preview.canApply).toBe(true);
    expect(preview.validationIssues).toEqual([]);
    const swapping = page.waitForResponse(response => response.request().method() === "POST" && response.request().postDataJSON()?.action === "APPLY_SWAP");
    await swap.getByRole("button", { name: "Salvar troca de turno", exact: true }).click();
    const swapped = await swapping;
    const swappedBody = await swapped.json();
    const swapCode = typeof swappedBody?.error?.code === "string" && /^[A-Z_]+$/.test(swappedBody.error.code) ? swappedBody.error.code : "UNCLASSIFIED";
    expect(swapped.status(), `APPLY_SWAP public code: ${swapCode}`).toBe(200);
    workspace = swappedBody as EscalaWorkspace;
    expect(workspace.input.assignments).toEqual(expect.arrayContaining(input.assignments));
    expect((await readWorkspace(scope.admin, adminOnlyWorkspace.id)).input.mixed42Sectors).toEqual(["Loja"]);

    // Admission #3: another real module session cannot inspect/cancel the first session's operation.
    await nominalEntry(other, otherOperator.username);
    const started = await post({ action: "START_GENERATION", id: workspace.id, expectedRevision: workspace.revision });
    expect(started.status()).toBe(201);
    const { operationId } = (await started.json()) as { operationId: string };
    for (const action of ["GENERATION_STATUS", "CANCEL_GENERATION"]) {
      expect((await other.request.post("/api/escalas/geracao", { headers, data: { action, operationId } })).status()).toBe(404);
    }
    expect(await (await post({ action: "GENERATION_STATUS", operationId })).json()).toMatchObject({ state: "CREATED" });
    expect((await post({ action: "START_GENERATION", id: workspace.id, expectedRevision: workspace.revision })).status()).toBe(429);
    for (let index = 0; index < 2; index++)
      expect(await (await post({ action: "CANCEL_GENERATION", operationId })).json()).toMatchObject({ state: "CANCELLED" });

    if (!cookie) throw new Error("The nominal module credential is missing");
    await scope.admin.context().addCookies([cookie]);
    expect(await (await scope.admin.request.get("/api/escalas/access/session")).json()).toMatchObject({
      access: { role: "ACCOUNT" },
      context: { administrator: true, allBranches: true },
    });
    expect((await scope.admin.request.delete("/api/escalas/access/session", { headers })).status()).toBe(200);
    expect((await scope.admin.request.get("/api/auth/session").then(response => response.json())).user.role).toBe("ADMIN");

    // Expiry is observed on a real protected SAVE. A new access may recover only after an explicit choice.
    // Use the second session's still-live cookie: deleting the admin's copied token revoked the first one.
    await page.context().addCookies((await second.cookies()).filter(item => item.name === "perfectutilitares.escalas-access"));
    const live = (await page.context().cookies()).find(item => item.name === "perfectutilitares.escalas-access");
    if (!live) throw new Error("Module cookie missing");
    await page.context().addCookies([{ ...live, expires: Math.floor(Date.now() / 1000) - 10 }]);
    await editName(page, "Pessoa nominal", "Pessoa autorizada");
    await expect(page.getByLabel("Nome cadastrado", { exact: true })).toBeVisible();
    expect((await readWorkspace(scope.admin, workspace.id)).revision).toBe(workspace.revision);
    // Admission #4. No hidden replay after a fresh scope is issued.
    await nominalEntry(page, operator.username, { reuseOpenForm: true });
    await selectEscalasWorkspace(page, workspace);
    const recovery = page.getByRole("alert", { name: "Rascunho recuperável", exact: true });
    await expect(recovery).toBeVisible();
    expect((await readWorkspace(scope.admin, workspace.id)).revision).toBe(workspace.revision);
    await recovery.getByRole("button", { name: `Restaurar meu rascunho sobre a revisão ${workspace.revision}`, exact: true }).click();
    await expect.poll(async () => (await readWorkspace(scope.admin, workspace.id)).input.employees[0].name).toBe("Pessoa autorizada");
    workspace = await readWorkspace(scope.admin, workspace.id);

    for (let calculation = 0; calculation < 2; calculation++) {
      await openEscalasArea(page, "generate");
      const generating = page.waitForResponse(
        response =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/escalas/geracao" &&
          response.request().postDataJSON()?.action === "GENERATE" &&
          response.request().postDataJSON()?.id === workspace.id,
        { timeout: 60_000 },
      );
      await page.getByRole("button", { name: "Gerar nova proposta", exact: true }).click();
      const response = await generating;
      const proposal = await response.json();
      const generationCode = typeof proposal?.error?.code === "string" && /^[A-Z_]+$/.test(proposal.error.code) ? proposal.error.code : "UNCLASSIFIED";
      expect(response.status(), `GENERATE public code: ${generationCode}`).toBe(200);
      expect(["FEASIBLE", "OPTIMAL"]).toContain(proposal.result.status);
      expect(proposal.validation.valid).toBe(true);
      expect(proposal.proposalProof).toBeTruthy();
      expect(proposal.proposalInput.assignments).toEqual(expect.arrayContaining(input.assignments));
      expect(proposal.proposalInput.assignments.some((day: { kind: string }) => day.kind === "OFF")).toBe(true);
      const applying = page.waitForResponse(
        response =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/escalas/rascunho" &&
          response.request().postDataJSON()?.action === "APPLY_PROPOSAL" &&
          response.request().postDataJSON()?.id === workspace.id,
      );
      await page
        .getByRole("region", { name: "Proposta pronta para revisão", exact: true })
        .getByRole("button", { name: "Aplicar proposta à grade", exact: true })
        .click();
      const applied = await applying;
      expect(applied.status()).toBe(200);
      workspace = (await applied.json()) as EscalaWorkspace;
      expect(workspace.input.assignments).toEqual(expect.arrayContaining(input.assignments));
      expect(workspace.status).toBe("DRAFT");
      if (calculation === 0) {
        const editable = workspace.input.assignments.find(
          day => day.employeeId === "person" && day.kind === "WORK" && day.locked === false && day.date >= "2026-12-01" && day.date <= "2026-12-31",
        );
        if (!editable) throw new Error("The generated roster must contain a real unlocked workday for the branch to edit");
        await openEscalasArea(page, "roster");
        await page.getByRole("button", { name: new RegExp(`^Pessoa autorizada, ${editable.date.split("-").reverse().join("/")}:`) }).click();
        const editor = page.locator("#escala-day-editor");
        await expect(editor.getByRole("checkbox", { name: "Preservar esta decisão nas próximas gerações", exact: true, includeHidden: true })).toHaveCount(0);
        await editor.getByRole("button", { name: "Marcar folga", exact: true }).click();
        const saving = page.waitForResponse(
          response =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === "/api/escalas/rascunho" &&
            response.request().postDataJSON()?.action === "SAVE" &&
            response.request().postDataJSON()?.id === workspace.id,
        );
        await editor.getByRole("button", { name: /^(Confirmar alteração|Aplicar com conflitos ao rascunho)$/ }).click();
        const saved = await saving;
        expect(saved.status()).toBe(200);
        workspace = (await saved.json()) as EscalaWorkspace;
        expect(workspace.input.assignments).toContainEqual({ employeeId: "person", date: editable.date, kind: "OFF", locked: false });
        expect(workspace.input.assignments).toEqual(expect.arrayContaining(input.assignments));
      }
    }

    expect(workspace.input.needsRegeneration).not.toBe(true);
    const exportUrl = (format: "pdf" | "xlsx", projection = "BASIC_SCHEDULE") =>
      `/api/escalas/export?id=${workspace.id}&revision=${workspace.revision}&format=${format}&mode=both&projection=${projection}`;
    // Warm the full administrative PDF first; a later basic request must not receive analytical cached bytes.
    const full = await scope.admin.request.get(exportUrl("pdf", "ADMIN_FULL"));
    expect(full.status()).toBe(200);
    const [fullText, deniedFull, branchReport, deniedReport, deniedScheduleReport] = await Promise.all([
      full.body().then(pdfText),
      page.request.get(exportUrl("pdf", "ADMIN_FULL")),
      page.request.get(`/api/escalas/operational-report?workspaceId=${workspace.id}&revision=${workspace.revision}&month=2026-12&section=journeys`),
      page.request.get(
        `/api/escalas/operational-report?workspaceId=${adminOnlyWorkspace.id}&revision=${adminOnlyWorkspace.revision}&month=2026-12&section=journeys`,
      ),
      page.request.get(`/api/escalas/turnos/report?kind=changes&month=2026-12&plan=${workspace.id}:${workspace.revision}`),
    ]);
    expect(fullText).toContain("Desfalques de cobertura");
    expect(deniedFull.status()).toBe(403);
    expect(branchReport.status()).toBe(200);
    expect(branchReport.headers()["content-type"]).toContain("application/pdf");
    expect(await pdfText(await branchReport.body())).toContain("Pessoa autorizada");
    expect(deniedReport.status()).toBe(403);
    expect(deniedScheduleReport.status()).toBe(403);
    await expectBasicDownloads(page, workspace, "Pessoa autorizada");

    // Revoke between the visible preparation click and the real request reaching the server; no bytes/download may escape.
    await openEscalasArea(page, "files");
    let arrived!: () => void;
    const requestHeld = new Promise<void>(resolve => {
      arrived = resolve;
    });
    const release = new Promise<void>(resolve => {
      heldRelease = resolve;
    });
    let downloads = 0;
    page.on("download", () => downloads++);
    await page.route("**/api/escalas/export?*", async route => {
      arrived();
      await release;
      await route.continue();
    });
    const rejected = page.waitForResponse(response => new URL(response.url()).pathname === "/api/escalas/export");
    await page.getByRole("button", { name: "Gerar PDF", exact: true }).click();
    await requestHeld;
    const current = (await scope.administration()).operators.find(item => item.id === operator.id);
    if (!current) throw new Error("Owned operator missing");
    await scope.administration({
      action: "REPLACE_BRANCH_GRANTS",
      operatorId: current.id,
      expectedPermissionVersion: current.permissionVersion,
      branchGrants: [{ branchCode: administrative.branchCode, active: true, capabilities: [...operationalCapabilities] }],
    });
    heldRelease();
    const denied = await rejected;
    expect(denied.status()).toBe(401);
    expect(denied.headers()["content-type"]).toContain("application/json");
    expect(await denied.json()).toMatchObject({ error: { code: "ESCALA_ACCESS_REQUIRED" } });
    await page.unrouteAll({ behavior: "wait" });
    expect(downloads).toBe(0);
    await expect(page.getByRole("link", { name: "Baixar PDF", exact: true })).toHaveCount(0);
    // After the grant change, the new session opens B only and cannot reuse A's recovery.
    await nominalEntry(page, operator.username, { reuseOpenForm: true });
    await selectEscalasWorkspace(page, adminOnlyWorkspace);
    expect((await page.request.get(`/api/escalas?id=${workspace.id}`)).status()).toBe(403);
    await expect(page.getByRole("alert", { name: "Rascunho recuperável", exact: true })).toHaveCount(0);
    expect((await readWorkspace(scope.admin, workspace.id)).revision).toBe(workspace.revision);
    expect(
      (
        await page.request.post("/api/escalas/access/session", { headers: { origin: "https://foreign.invalid" }, data: { username: operator.username } })
      ).status(),
    ).toBe(403);
    const rateLimitClient = await scope.newContext("nominal-unlock-rate-limit");
    try {
      const attempt = () => rateLimitClient.request.post("/api/escalas/access/session", { headers, data: { username: "unknown-synthetic-person" } });
      for (let count = 0; count < 5; count++) expect((await attempt()).status()).toBe(401);
      const limited = await attempt();
      expect(limited.status()).toBe(429);
      expect(limited.headers()["retry-after"]).toMatch(/^[1-9]\d*$/);
      expect(await limited.json()).toMatchObject({
        error: { code: "ESCALA_ACCESS_REJECTED_LIMIT" },
      });
    } finally {
      await rateLimitClient.close();
    }
    const last = (await scope.administration()).operators.find(item => item.id === operator.id);
    if (!last) throw new Error("Owned operator missing");
    await scope.administration({ action: "REVOKE_SESSIONS", operatorId: last.id, expectedPermissionVersion: last.permissionVersion });
    expect((await page.request.get("/api/escalas/access/session")).status()).toBe(401);
    await scope.setMode("ADMIN_ONLY");
    expect((await other.request.get("/api/escalas/access/session")).status()).toBe(401);
  } finally {
    heldRelease();
    if (!page.isClosed()) await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("blocked account cannot borrow a nominal session and site logout permits scoped re-entry", async ({ page, scenarioScope: scope }) => {
  const headers = scope.headers;
  const input = nominalInput("LOGOUT");
  const foreignInput = nominalInput("LOGOUT-DENIED");
  const approved = await scope.approve(input);
  const foreignApproval = await scope.approve(foreignInput);
  const workspace = scope.trackWorkspace(
    await responseWorkspace(
      await scope.post({
        action: "CREATE_APPROVED",
        approvedPolicyVersionId: approved.id,
      }),
      201,
    ),
  );
  const adminOnlyWorkspace = scope.trackWorkspace(
    await responseWorkspace(
      await scope.post({
        action: "CREATE_APPROVED",
        approvedPolicyVersionId: foreignApproval.id,
      }),
      201,
    ),
  );
  const operator = await scope.createOperator([{ branchCode: input.branchCode, active: true, capabilities: [...operationalCapabilities] }]);

  await scope.setMode("SCOPED");
  try {
    await nominalEntry(page, operator.username);
    const cookie = (await page.context().cookies()).find(value => value.name === "perfectutilitares.escalas-access");
    if (!cookie) throw new Error("The nominal module credential is missing");
    // A real account takes precedence over a valid module cookie and cannot borrow its grants.
    const logoutRateLimitScope = "nominal-site-logout";
    const noGrant = await scope.createUser("OPERATOR", logoutRateLimitScope);
    await noGrant.context.addCookies([cookie]);
    const accountSession = await noGrant.page.request.get("/api/escalas/access/session");
    expect(accountSession.status()).toBe(200);
    expect(await accountSession.json()).toMatchObject({ access: { role: "ACCOUNT" }, context: { administrator: false, branches: [] } });
    expect((await noGrant.page.request.get(`/api/escalas?id=${workspace.id}`)).status()).toBe(403);

    await test.step("blocked site account cannot use an old nominal session and real site logout permits scoped re-entry", async () => {
      const recoveryPage = noGrant.page;
      const moduleCookie = "perfectutilitares.escalas-access";
      const hasSiteCookie = async () =>
        (await noGrant.context.cookies(scope.origin)).some(({ name }) => /^(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/.test(name));
      const hasNominalCookie = async () => (await noGrant.context.cookies(scope.origin)).some(({ name }) => name === moduleCookie);

      // Use a separately issued session so this regression can revoke it without affecting the main scenario.
      const carrier = await scope.newContext(logoutRateLimitScope);
      try {
        const prior = await carrier.request.post("/api/escalas/access/session", {
          headers,
          data: { username: operator.username },
        });
        expect(prior.status()).toBe(200);
        const oldNominal = (await carrier.cookies(scope.origin)).find(({ name }) => name === moduleCookie);
        if (!oldNominal) throw new Error("The owned nominal fixture did not issue a session cookie");
        await noGrant.context.addCookies([oldNominal]);
      } finally {
        await carrier.close();
      }

      expect(await hasSiteCookie()).toBe(true);
      expect(await hasNominalCookie()).toBe(true);
      await scope.blockOwnedAccount(noGrant.id);

      await recoveryPage.goto("/escala");
      await expect(recoveryPage.getByRole("heading", { name: "Acesso a Escalas indisponível para esta conta", exact: true })).toBeVisible();
      await expect(recoveryPage.getByLabel("Nome cadastrado", { exact: true })).toHaveCount(0);
      await expect(recoveryPage.getByRole("button", { name: "Bloquear Escalas", exact: true })).toHaveCount(0);
      expect(await hasSiteCookie()).toBe(true);
      expect(await hasNominalCookie()).toBe(true);
      const denied = [
        await recoveryPage.request.get("/api/escalas/access/session"),
        await recoveryPage.request.post("/api/escalas/access/session", { headers, data: { username: operator.username } }),
        await recoveryPage.request.get(`/api/escalas?id=${workspace.id}`),
      ];
      for (const response of denied) {
        expect(response.status()).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: "ESCALA_ACCOUNT_REAUTH_REQUIRED" } });
      }

      await recoveryPage.getByRole("button", { name: "Encerrar sessão do site", exact: true }).click();
      await expect(recoveryPage).toHaveURL(/\/dashboard$/);
      expect(await hasSiteCookie()).toBe(false);
      expect(await hasNominalCookie()).toBe(true);

      // End only this fixture's prior nominal session so the next access must submit the name again.
      const revocation = await recoveryPage.request.delete("/api/escalas/access/session", { headers });
      expect(revocation.status()).toBe(200);
      expect(await revocation.json()).toEqual({ revoked: true });
      expect(await hasNominalCookie()).toBe(false);

      const reentered = await nominalEntry(recoveryPage, operator.username);
      expect(reentered.access.role).toBe("OPERATIONAL");
      expect(reentered.context).toMatchObject({ channel: "USERNAME", administrator: false, allBranches: false });
      expect(reentered.context.branches.map(branch => branch.code)).toEqual([workspace.input.branchCode]);
      const allowed = await readWorkspace(recoveryPage, workspace.id);
      expect(allowed.input.visibleMonth).toBe("2026-12");
      expect(allowed.input.branchCode).toBe(workspace.input.branchCode);
      const otherBranch = await recoveryPage.request.get(`/api/escalas?id=${adminOnlyWorkspace.id}`);
      expect(otherBranch.status()).toBe(403);
      expect(await otherBranch.json()).toMatchObject({ error: { code: "ESCALA_BRANCH_FORBIDDEN" } });
    });
  } finally {
    await scope.setMode("ADMIN_ONLY");
  }
});

test("nominal operator records and removes only an authorized draft's manual absence", async ({ scenarioScope: scope }) => {
  const input = nominalInput("ABSENCE");
  const foreignInput = nominalInput("ABSENCE-DENIED");
  const approved = await scope.approve(input);
  const foreignApproved = await scope.approve(foreignInput);
  const workspace = scope.trackWorkspace(
    await responseWorkspace(
      await scope.post({
        action: "CREATE_APPROVED",
        approvedPolicyVersionId: approved.id,
      }),
      201,
    ),
  );
  const otherBranch = scope.trackWorkspace(
    await responseWorkspace(
      await scope.post({
        action: "CREATE_APPROVED",
        approvedPolicyVersionId: foreignApproved.id,
      }),
      201,
    ),
  );
  const operator = await scope.createOperator([{ branchCode: input.branchCode, active: true, capabilities: [...operationalCapabilities] }]);
  const context = await scope.newContext("nominal-manual-absence");
  try {
    await scope.setMode("SCOPED");
    const page = await context.newPage();
    await nominalEntry(page, operator.username);
    const openPanel = async () => {
      await openEscalasArea(page, "team");
      await page.getByText("Afastamentos do planejamento", { exact: true }).click();
    };
    const waitForAction = (action: string) =>
      page.waitForResponse(
        response =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === escalaCommandUrl(action) &&
          response.request().postDataJSON()?.action === action,
      );
    const range = { employeeId: "person", startDate: "2026-12-10", endDate: "2026-12-11" };
    const days = ["2026-12-10", "2026-12-11"];
    const manualDays = (draft: EscalaWorkspace) =>
      draft.input.assignments
        .filter(day => day.employeeId === range.employeeId && days.includes(day.date) && day.kind === "ABSENCE" && day.absenceSource === "MANUAL")
        .map(day => day.date)
        .sort();

    await selectEscalasWorkspace(page, workspace);
    await discardOpeningPreview(page);
    await openPanel();
    await page.getByLabel("Colaborador", { exact: true }).selectOption(range.employeeId);
    await page.getByLabel("Início do afastamento", { exact: true }).fill(range.startDate);
    await page.getByLabel("Último dia do afastamento", { exact: true }).fill(range.endDate);
    const adding = waitForAction("ADD_ABSENCE");
    await page.getByRole("button", { name: "Salvar afastamento", exact: true }).click();
    const addedResponse = await adding;
    expect(addedResponse.status()).toBe(200);
    const added = (await addedResponse.json()) as EscalaWorkspace;
    expect(added).toMatchObject({ id: workspace.id, revision: workspace.revision + 1, status: "DRAFT", input: { needsRegeneration: true } });
    expect(manualDays(added)).toEqual(days);

    const denied = await page.request.post("/api/escalas/equipe", {
      headers: scope.headers,
      data: {
        action: "ADD_ABSENCE",
        id: otherBranch.id,
        expectedRevision: otherBranch.revision,
        ...range,
      },
    });
    expect(denied.status()).toBe(403);
    const stale = await page.request.post("/api/escalas/equipe", {
      headers: scope.headers,
      data: {
        action: "REMOVE_ABSENCE",
        id: added.id,
        expectedRevision: workspace.revision,
        ...range,
      },
    });
    expect(stale.status()).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "ESCALA_STALE_REVISION" } });

    const openCellAbsence = async (draft: EscalaWorkspace) => {
      await page.reload();
      await selectEscalasWorkspace(page, draft);
      await discardOpeningPreview(page);
      await openEscalasArea(page, "roster");
      await page.getByRole("button", { name: /^Pessoa nominal, 10\/12\/2026:/ }).click();
      await page.getByText("Conferir ou corrigir afastamento", { exact: true }).click();
      return page.getByRole("form", { name: "Afastamento deste colaborador", exact: true });
    };
    const absenceEditor = await openCellAbsence(added);
    await expect(absenceEditor.getByLabel("Início do afastamento", { exact: true })).toHaveValue(range.startDate);
    await expect(absenceEditor.getByLabel("Último dia do afastamento", { exact: true })).toHaveValue(range.endDate);
    const editedRange = { ...range, endDate: "2026-12-12" };
    await absenceEditor.getByLabel("Último dia do afastamento", { exact: true }).fill(editedRange.endDate);
    const editing = waitForAction("UPDATE_ABSENCE");
    await absenceEditor.getByRole("button", { name: "Salvar afastamento", exact: true }).click();
    const edited = await responseWorkspace(await editing, 200);
    expect(edited).toMatchObject({ revision: added.revision + 1 });
    expect(edited.input.assignments).toContainEqual({ employeeId: range.employeeId, date: editedRange.endDate, kind: "ABSENCE", absenceSource: "MANUAL" });

    const removeEditor = await openCellAbsence(edited);
    await removeEditor.getByRole("button", { name: "Excluir afastamento", exact: true }).click();
    const removing = waitForAction("REMOVE_ABSENCE");
    await removeEditor.getByRole("button", { name: "Confirmar exclusão", exact: true }).click();
    const removedResponse = await removing;
    expect(removedResponse.status()).toBe(200);
    const saved = await readWorkspace(page, added.id);
    expect(saved).toMatchObject({ revision: edited.revision + 1, status: "DRAFT" });
    expect(saved.input.assignments.filter(day => day.employeeId === range.employeeId && [...days, editedRange.endDate].includes(day.date))).toEqual([]);
    expect(saved.input.assignments).toContainEqual({ employeeId: "person", date: "2026-12-09", kind: "ABSENCE", locked: true });
  } finally {
    await context.close();
    await scope.setMode("ADMIN_ONLY");
  }
});

test("nominal operator configures branch generation and saves independent fixed and rotating rests", async ({ scenarioScope: scope }) => {
  const input = nominalInput("PERSONAL-REST");
  input.policy.coverageReview = "CONFIRMED";
  const approved = await scope.approve(input);
  const initial = scope.trackWorkspace(
    await responseWorkspace(
      await scope.post({
        action: "CREATE_APPROVED",
        approvedPolicyVersionId: approved.id,
      }),
      201,
    ),
  );
  const operator = await scope.createOperator([{ branchCode: input.branchCode, active: true, capabilities: [...operationalCapabilities] }]);
  const context = await scope.newContext("nominal-personal-rest");
  try {
    await scope.setMode("SCOPED");
    const page = await context.newPage();
    await nominalEntry(page, operator.username);
    await selectEscalasWorkspace(page, initial);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "generate");
    const generationMode = page.getByRole("group", { name: "O que gerar?", exact: true });
    await expect(generationMode.getByRole("radio", { name: "Folgas e horários", exact: true })).toBeChecked();
    const configuring = page.waitForResponse(
      response =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/escalas/rascunho" &&
        response.request().postDataJSON()?.action === "SAVE" &&
        response.request().postDataJSON()?.id === initial.id,
    );
    await generationMode.getByRole("radio", { name: "Só folgas", exact: true }).check();
    const workspace = await responseWorkspace(await configuring, 200);
    expect(workspace).toMatchObject({
      revision: initial.revision + 1,
      approvedPolicyVersionId: approved.id,
      input: {
        generationMode: "REST_ONLY",
        policy: initial.input.policy,
        assignments: initial.input.assignments,
      },
    });
    await expect(page.getByRole("button", { name: /^(Gerar nova proposta|Gerar folgas)$/ })).toBeEnabled();

    const openEditor = async () => {
      await openEscalasArea(page, "team");
      const edit = page.getByRole("button", { name: "Editar Pessoa nominal", exact: true, includeHidden: true });
      await revealEscalasControl(edit);
      await edit.click();
      return page.getByRole("form", { name: "Editar colaborador", exact: true });
    };
    const saveRest = async (form: ReturnType<Page["getByRole"]>) => {
      const saving = page.waitForResponse(
        response =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/api/escalas/rascunho" &&
          response.request().postDataJSON()?.action === "SAVE",
      );
      await form.getByRole("button", { name: "Aplicar cadastro à proposta", exact: true }).click();
      const response = await saving;
      expect(response.status()).toBe(200);
      return (await response.json()) as EscalaWorkspace;
    };
    const editor = await openEditor();
    await editor.getByLabel("Primeira folga", { exact: true }).selectOption("1");
    await editor.getByLabel("Segunda folga", { exact: true }).selectOption("3");
    const fixed = await saveRest(editor);
    expect(fixed).toMatchObject({
      revision: workspace.revision + 1,
      approvedPolicyVersionId: approved.id,
      input: {
        needsRegeneration: true,
        policy: { coverageReview: "CONFIRMED" },
        assignments: workspace.input.assignments,
        employees: [{ offMode: "FIXED", fixedOffDays: [1, 3] }],
      },
    });

    await page.reload();
    await selectEscalasWorkspace(page, fixed);
    await discardOpeningPreview(page);
    const reopened = await openEditor();
    await expect(reopened.getByLabel("Primeira folga", { exact: true })).toHaveValue("1");
    await reopened.getByLabel("Primeira folga", { exact: true }).selectOption("variable");
    const rotated = await saveRest(reopened);
    expect(rotated).toMatchObject({
      revision: fixed.revision + 1,
      approvedPolicyVersionId: approved.id,
      input: {
        assignments: workspace.input.assignments,
        employees: [
          {
            offMode: "MIXED",
            fixedOffDays: [3],
            fixedRestSlots: [
              { enabled: false, weekday: 1 },
              { enabled: true, weekday: 3 },
            ],
          },
        ],
      },
    });
    expect((await readWorkspace(scope.admin, workspace.id)).input.employees).toEqual(rotated.input.employees);
  } finally {
    await scope.setMode("ADMIN_ONLY");
  }
});

test("nominal clock search finds new company codes, refuses an incompatible workload and preserves protected days", async ({
  scenarioScope: scope,
}, testInfo) => {
  const { admin, headers } = scope;
  // The API context already has a base URL; the page starts at about:blank.
  // Enter the isolated app before a fixture verifies the page's actual origin.
  await admin.goto("/escala");
  const branch = "90",
    outsideBranch = "91",
    registration = "900090";
  const workforce = "/api/escalas/workforce";
  const prior = await admin.request.get(`${workforce}?branchCode=${branch}`);
  expect(prior.status()).toBe(200);
  const { sourceCompanyCode = "1" } = (await prior.json()) as { sourceCompanyCode?: string };
  const shortClock = await ensureSyntheticFpre136Clock(admin, ["07:10", "11:10", "12:10", "15:30"]);
  // The catalog outlives the tenant between retries; don't reuse the previously confirmed geometry.
  const minute = 1 + testInfo.retry;
  const part = (value: number) => String(value).padStart(2, "0");
  const otherBranchMarks = [`10:${part(minute)}`, `14:${part(minute)}`, `15:${part(minute)}`, `19:${part(24 + minute)}`] as const;
  const [otherIn, otherOut, otherReturn, otherEnd] = otherBranchMarks;
  const buffer = Buffer.from(
    [
      `"${sourceCompanyCode}","-","Empresa sintética","Pág.:","1"`,
      '"Quadro de Horários"',
      '"","Nome","Cargo","Horário"',
      '"90.01 , FILIAL, Loja"',
      '"Horário:","101","-","Curto"',
      `"${registration}","-","Pessoa relógio nominal","Atendente","07:10","-","11:10","12:10","-","15:30"`,
      '"Sábado:","07:10","-","11:10","12:10","-","15:30"',
      '"91.01 , FILIAL, Loja"',
      '"Horário:","102","-","Outra filial"',
      `"900091","-","Pessoa da outra filial","Atendente","${otherIn}","-","${otherOut}","${otherReturn}","-","${otherEnd}"`,
      `"Sábado:","${otherIn}","-","${otherOut}","${otherReturn}","-","${otherEnd}"`,
    ].join("\r\n"),
    "utf8",
  );
  const importWorkforce = (command: Record<string, unknown>) =>
    admin.request.post(workforce, {
      headers,
      multipart: {
        command: JSON.stringify({ purpose: "EMPLOYEES", sourceCompanyCode, ...command }),
        file: { name: "equipe-relogio-sintetica.csv", mimeType: "text/csv", buffer },
      },
    });
  const pendingPreview = await importWorkforce({ action: "IMPORT_PREVIEW" });
  expect(pendingPreview.status()).toBe(200);
  const { preview: pending } = (await pendingPreview.json()) as { preview: WorkforceImportPreview };
  expect(pending).toMatchObject({ branchCodes: [branch, outsideBranch], canApply: false });
  expect(pending.missingEmployeeDetails).toMatchObject([
    { branchCode: branch, registration, needsSex: true, needsAdmission: true },
    { branchCode: outsideBranch, registration: "900091", needsSex: true, needsAdmission: true },
  ]);
  const employeeDetails = [
    { branchCode: branch, registration, sex: "F", activeFrom: "2026-12-07" },
    { branchCode: outsideBranch, registration: "900091", sex: "F", activeFrom: "2020-01-01" },
  ];
  const missingClock = await importWorkforce({ action: "IMPORT_PREVIEW", employeeDetails });
  expect(missingClock.status()).toBe(200);
  const { preview: missingReference } = (await missingClock.json()) as { preview: WorkforceImportPreview };
  expect(missingReference).toMatchObject({
    canApply: false,
    missingJourneyCodes: [otherBranchMarks.join(" ")],
    creatableJourneyCodes: [otherBranchMarks.join(" ")],
  });
  const refused = await importWorkforce({
    action: "IMPORT_APPLY",
    expectedRevision: missingReference.revision,
    impactHash: missingReference.impactHash,
    employeeDetails,
  });
  expect(refused.status()).toBe(422);
  expect(await refused.json()).toMatchObject({ error: { code: "ESCALA_WORKFORCE_JOURNEY_CODES_REQUIRED" } });

  const otherBranchClock = await ensureSyntheticFpre136Clock(admin, otherBranchMarks);
  const importPreview = await importWorkforce({ action: "IMPORT_PREVIEW", employeeDetails });
  expect(importPreview.status()).toBe(200);
  const { preview: imported } = (await importPreview.json()) as { preview: WorkforceImportPreview };
  expect(imported).toMatchObject({ branchCodes: [branch, outsideBranch], canApply: true, revision: missingReference.revision });
  expect(
    (await importWorkforce({ action: "IMPORT_APPLY", expectedRevision: imported.revision, impactHash: imported.impactHash, employeeDetails })).status(),
  ).toBe(200);

  const clock = (id: string, start: number): EscalaInput["shifts"][number] => ({
    id,
    name: id,
    segments: [
      { start, end: start + 240, kind: "WORK" },
      { start: start + 240, end: start + 300, kind: "BREAK" },
      { start: start + 300, end: start + 564, kind: "WORK" },
    ],
  });
  const first = clock("grade-0917", 557),
    second = clock("grade-1017", 617);
  const input = newInput(branch, "Filial relógio sintética", "2026-12", 42);
  input.storeClosingMinutes = 1260;
  input.shifts = [first, second];
  input.employees = [
    {
      ...newEmployee(42, [first.id, second.id]),
      id: "relogio-pessoa",
      registration,
      name: "Pessoa relógio nominal",
      role: "Atendente",
      sector: "Loja",
      activeFrom: "2026-12-07",
      activeUntil: "2026-12-09",
      scheduleMode: "TIMED",
      weeklyHoursMode: "BRANCH",
    },
  ];
  input.assignments = [{ employeeId: input.employees[0].id, date: "2026-12-09", kind: "ABSENCE", locked: true }];
  const initial = scope.trackWorkspace(await responseWorkspace(await scope.post({ action: "CREATE", input }), 201));
  const outside = scope.trackWorkspace(
    await responseWorkspace(await scope.post({ action: "CREATE", input: newInput(outsideBranch, "Outra filial relógio", "2026-12", 42) }), 201),
  );
  const person = initial.input.employees.find(item => item.registration === registration);
  if (!person || !outside.input.employees[0]) throw new Error("Equipe sintética ausente na projeção da filial");
  const firstDay = { employeeId: person.id, date: "2026-12-07", kind: "WORK" as const, shiftId: first.id, locked: false };
  const secondDay = { employeeId: person.id, date: "2026-12-08", kind: "WORK" as const, shiftId: second.id, locked: false };
  const absence = initial.input.assignments.find(day => day.employeeId === person.id && day.date === "2026-12-09");
  expect(absence).toMatchObject({ kind: "ABSENCE", locked: true });
  if (!absence) throw new Error("Afastamento sintético ausente do rascunho");
  const saved = await responseWorkspace(
    await scope.post({
      action: "SAVE",
      id: initial.id,
      expectedRevision: initial.revision,
      input: {
        ...initial.input,
        employees: initial.input.employees.map(item =>
          item.id === person.id ? { ...item, shiftIds: [...new Set([...item.shiftIds, first.id, second.id])] } : item,
        ),
        assignments: [firstDay, secondDay, absence],
      },
    }),
  );
  expect(saved.validation.issues.filter(issue => issue.severity === "ERROR").map(issue => issue.code)).toEqual([]);
  const createCode = async (markings: TurnoSwapPreviewDto["target"]["markings"]) => {
    const response = await admin.request.post("/api/escalas/turnos", { headers, data: { action: "CREATE_CATALOG", markings } });
    expect(response.status()).toBe(201);
    const entry = (await response.json()) as import("../src/lib/escalas/shift-catalog/contracts").TurnoCatalogEntryDto;
    expect(entry).toMatchObject({ code: expect.any(Number), markings });
    expect(entry.code).toBeGreaterThanOrEqual(1500);
    return entry;
  };
  const availableClock = await createCode(["08:33", "12:33", "13:33", "17:57"]);
  expect(availableClock.code).not.toBe(shortClock.code);
  const availableSegments = clock("candidate", 513).segments;
  expect(saved.input.shifts.map(shift => shift.segments)).not.toContainEqual(availableSegments);

  const operator = await scope.createOperator([{ branchCode: branch, active: true, capabilities: [...operationalCapabilities] }]);
  const context = await scope.newContext("nominal-clock-options");
  try {
    await scope.setMode("SCOPED");
    const page = await context.newPage();
    await nominalEntry(page, operator.username);
    await selectEscalasWorkspace(page, saved);
    await discardOpeningPreview(page);
    await openEscalasArea(page, "team");
    const record = page.getByRole("button", { name: "Editar cadastro de Pessoa relógio nominal", exact: true });
    await revealEscalasControl(record);
    await record.click();
    const drawer = page.getByRole("dialog", { name: "Pessoa relógio nominal", exact: true });
    const name = "Ficha de Pessoa relógio nominal";
    const file = drawer.getByRole("region", { name, exact: true });
    await expect(file.getByRole("heading", { name, exact: true })).toBeFocused();
    await expect(file.getByLabel("Matrícula", { exact: true })).toHaveValue(registration);
    await expect(file.getByLabel("Nome", { exact: true })).toBeEditable();
    await expect(file.getByLabel("Sexo cadastral", { exact: true })).toBeDisabled();
    await expect(file.getByRole("button", { name: "Salvar dados do colaborador", exact: true })).toBeEnabled();
    await drawer.getByRole("button", { name: "Fechar", exact: true }).click();
    await expect(record).toBeFocused();
    const editor = page
      .locator("#escala-team-restrictions")
      .getByRole("button", { name: "Alterar horário de Pessoa relógio nominal", exact: true, includeHidden: true });
    await revealEscalasControl(editor);
    await editor.click();
    const swap = page.getByRole("region", { name: "Atribuir turno cadastrado a Pessoa relógio nominal", exact: true });
    await swap.getByLabel("Aplicar a partir de", { exact: true }).fill("2026-12-08");
    const search = swap.getByLabel("Buscar horário pelo código ou pelas horas", { exact: true });
    const searchFor = async (clock: string) => {
      const response = page.waitForResponse(
        result => new URL(result.url()).pathname === "/api/escalas/turnos/opcoes" && new URL(result.url()).searchParams.get("search") === clock,
      );
      await search.fill(clock);
      const result = await response;
      expect(result.status()).toBe(200);
      return (await result.json()) as import("../src/lib/escalas/shift-catalog/flow-contracts").TurnoCatalogOptionsDto;
    };
    expect((await searchFor(String(shortClock.code))).entries).toMatchObject([
      {
        code: shortClock.code,
        markings: shortClock.markings,
        unavailableReason: "O horário soma 07:20 de trabalho. A duração prevista para esta jornada é 08:24.",
      },
    ]);
    await expect(swap.getByRole("radio", { name: new RegExp(`^${shortClock.code} · 07:10`) })).toBeDisabled();
    const previewShort = await page.request.post("/api/escalas/turnos", {
      headers,
      data: {
        action: "PREVIEW_SWAP",
        workspaceId: saved.id,
        expectedRevision: saved.revision,
        employeeId: person.id,
        effectiveFrom: "2026-12-08",
        catalogCode: shortClock.code,
      },
    });
    expect(previewShort.status()).toBe(200);
    const rejected = (await previewShort.json()) as TurnoSwapPreviewDto;
    expect(rejected).toMatchObject({
      canApply: false,
      target: { code: shortClock.code },
      validationIssues: expect.arrayContaining([{ code: "MANUAL_SHIFT_WEEKLY_HOURS", message: expect.any(String), date: secondDay.date }]),
    });
    expect(
      (
        await page.request.post("/api/escalas/turnos", {
          headers,
          data: {
            action: "APPLY_SWAP",
            workspaceId: saved.id,
            expectedRevision: saved.revision,
            employeeId: person.id,
            effectiveFrom: "2026-12-08",
            catalogCode: shortClock.code,
            previewId: rejected.previewId,
            confirm: true,
          },
        })
      ).status(),
    ).toBe(422);
    // A registered clock is global; access to the other branch and its assignments remains denied below.
    expect((await searchFor(otherIn)).entries).toMatchObject([{ code: otherBranchClock.code, markings: otherBranchClock.markings }]);
    expect((await searchFor("09:17")).entries).toEqual([]);
    const uncoded = await page.request.post("/api/escalas/turnos", {
      headers,
      data: {
        action: "PREVIEW_SWAP",
        workspaceId: saved.id,
        expectedRevision: saved.revision,
        employeeId: person.id,
        effectiveFrom: "2026-12-08",
        branchShiftId: `workspace:${first.id}`,
      },
    });
    expect(uncoded.status()).toBe(400);
    expect(await uncoded.json()).toMatchObject({ error: { code: "TURNO_INVALID_COMMAND" } });
    const deniedQuery = new URLSearchParams({
      workspaceId: outside.id,
      expectedRevision: String(outside.revision),
      employeeId: outside.input.employees[0].id,
      effectiveFrom: "2026-12-08",
    });
    expect((await page.request.get(`/api/escalas/turnos/opcoes?${deniedQuery}`)).status()).toBe(403);
    expect(
      (
        await page.request.post("/api/escalas/turnos", {
          headers,
          data: {
            action: "PREVIEW_SWAP",
            workspaceId: outside.id,
            expectedRevision: outside.revision,
            employeeId: outside.input.employees[0].id,
            effectiveFrom: "2026-12-08",
            catalogCode: availableClock.code,
          },
        })
      ).status(),
    ).toBe(403);
    expect((await searchFor(String(availableClock.code))).entries).toMatchObject([{ code: availableClock.code, markings: availableClock.markings }]);
    await swap.getByRole("radio", { name: new RegExp(`^${availableClock.code} · 08:33`) }).check();
    const capture = (action: "PREVIEW_SWAP" | "APPLY_SWAP") =>
      page.waitForResponse(
        response =>
          new URL(response.url()).pathname === "/api/escalas/turnos" &&
          response.request().method() === "POST" &&
          response.request().postDataJSON()?.action === action,
      );
    const review = capture("PREVIEW_SWAP");
    await swap.getByRole("button", { name: "Conferir troca de turno", exact: true }).click();
    const reviewed = await review;
    expect(reviewed.status()).toBe(200);
    const proposed = (await reviewed.json()) as TurnoSwapPreviewDto;
    expect(reviewed.request().postDataJSON()).toMatchObject({ catalogCode: availableClock.code });
    expect(proposed).toMatchObject({
      canApply: true,
      target: { code: availableClock.code, markings: availableClock.markings },
      affected: [{ date: secondDay.date, nextCatalogCode: availableClock.code }],
      preserved: [{ date: absence.date, reason: "ABSENCE" }],
    });
    expect((await readWorkspace(admin, saved.id)).revision).toBe(saved.revision);
    const confirm = capture("APPLY_SWAP");
    await swap.getByRole("button", { name: "Salvar troca de turno", exact: true }).click();
    const confirmation = await confirm;
    expect(confirmation.status()).toBe(200);
    const updated = (await confirmation.json()) as EscalaWorkspace;
    const nextShiftId = proposed.affected[0].nextShiftId;
    expect(updated).toMatchObject({
      revision: saved.revision + 1,
      status: "DRAFT",
      input: {
        assignments: [firstDay, { ...secondDay, shiftId: nextShiftId }, absence],
        employees: [{ manualShiftOverrides: [{ catalogCode: availableClock.code, shiftId: nextShiftId, markings: availableClock.markings }] }],
      },
    });
    expect(updated.input.shifts.find(shift => shift.id === nextShiftId)?.segments).toEqual(availableSegments);
    expect((await readWorkspace(admin, outside.id)).revision).toBe(outside.revision);
    const archive = await admin.request.post("/api/escalas/turnos", {
      headers,
      data: {
        action: "SET_CATALOG_ARCHIVED",
        code: availableClock.code,
        archived: true,
        confirm: true,
      },
    });
    expect(archive.status()).toBe(200);
    const archivedQuery = new URLSearchParams({
      workspaceId: updated.id,
      expectedRevision: String(updated.revision),
      employeeId: person.id,
      effectiveFrom: "2026-12-08",
      search: availableClock.markings.join(" "),
    });
    const archivedOptions = await page.request.get(`/api/escalas/turnos/opcoes?${archivedQuery}`);
    expect(archivedOptions.status()).toBe(200);
    expect(await archivedOptions.json()).toMatchObject({ entries: [] });
    const archivedSwap = await page.request.post("/api/escalas/turnos", {
      headers,
      data: {
        action: "PREVIEW_SWAP",
        workspaceId: updated.id,
        expectedRevision: updated.revision,
        employeeId: person.id,
        effectiveFrom: "2026-12-08",
        catalogCode: availableClock.code,
      },
    });
    expect(archivedSwap.status()).toBe(409);
    expect(await archivedSwap.json()).toMatchObject({ error: { code: "TURNO_ARCHIVED" } });
    expect((await readWorkspace(admin, updated.id)).input.assignments).toEqual(updated.input.assignments);
  } finally {
    await context.close();
    await scope.setMode("ADMIN_ONLY");
  }
});
