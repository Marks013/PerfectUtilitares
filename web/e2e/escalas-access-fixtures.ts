import { createHash, randomUUID } from "node:crypto";
import type { APIResponse, Browser, BrowserContextOptions, Download, Locator, Page, Response, Route } from "@playwright/test";
import { expect, test } from "./fixtures";
import { loginAsAdmin } from "./admin-session";
import { discardOpeningPreview, openEscalasArea, revealEscalasControl } from "./escalas-selection";
import type { EscalaWorkspace } from "../src/lib/escalas/types";
import type { ImportSyncApplyResult, ImportSyncPreview, ImportSyncPurpose } from "../src/lib/escalas/imports/import-sync-contracts";
import type {
  EscalaAdministrationView,
  EscalaApprovedPolicyView,
  EscalaOperatorAdminHttpCommand,
  EscalaOperatorView,
  EscalaPolicyCommand,
} from "../src/lib/escalas/access/access-contracts";
import type { EscalaInput } from "../src/lib/escalas/types";
import type { TurnoCatalogEntryDto, TurnoCatalogPageDto, TurnoClockMarks } from "../src/lib/escalas/shift-catalog/contracts";
import { escalaCommandUrl } from "../src/lib/escalas/workspace/command-url";

export const operationalCapabilities = [
  "workspace.read",
  "workspace.save",
  "employee.manage",
  "schedule.generate",
  "schedule.apply",
  "shift.manage",
  "export.schedule.pdf",
  "export.schedule.xlsx",
] as const;

export function syntheticBranch(prefix = "E2E") {
  return `${prefix}-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

/** Register a synthetic FPRE136 geometry only in the runner-owned disposable application. */
export async function ensureSyntheticFpre136Clock(page: Page, markings: TurnoClockMarks): Promise<TurnoCatalogEntryDto> {
  const runner = process.env.E2E_EXTERNAL_URL;
  const origin = new URL(page.url()).origin;
  if (
    process.env.E2E_MUTATION !== "1" ||
    process.env.E2E_OWNED_ACCOUNT_PROVISIONING !== "1" ||
    !runner ||
    !["general", "nominal"].includes(process.env.E2E_SUITE_PHASE ?? "") ||
    !["localhost", "127.0.0.1", "[::1]"].includes(new URL(runner).hostname) ||
    new URL(runner).origin !== origin
  ) {
    throw new Error("Catalog fixtures require the runner-owned disposable E2E application");
  }
  const response = await page.request.post("/api/escalas/turnos", { headers: { origin }, data: { action: "CREATE_CATALOG", markings } });
  if (response.status() === 201) {
    const entry = (await response.json()) as TurnoCatalogEntryDto;
    expect(entry.markings).toEqual(markings);
    expect(entry.code).toBeGreaterThanOrEqual(1500);
    return entry;
  }
  expect(response.status()).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "TURNO_DUPLICATE" } });
  // Retries keep the global catalog in this database. Reuse only the one exact active entry.
  const result = await page.request.get(`/api/escalas/turnos?${new URLSearchParams({ search: markings.join(" ") })}`);
  expect(result.status()).toBe(200);
  const { entries } = (await result.json()) as TurnoCatalogPageDto;
  const exact = entries.filter(entry => entry.code >= 1500 && !entry.archived && entry.markings.join(" ") === markings.join(" "));
  expect(exact).toHaveLength(1);
  return exact[0];
}

/** Public provisioning only, deferred until a real test runs in a disposable environment.
 * Invitation delivery must be captured by that environment, never sent to a real recipient.
 * No fallback to an existing tenant: a duplicate slug is an isolation failure.
 */
export async function ownedAccountScope(browser: Browser, tenantSlug = `e2e-${randomUUID()}`, attemptRateLimitScope?: string) {
  if (process.env.E2E_MUTATION !== "1" || process.env.E2E_OWNED_ACCOUNT_PROVISIONING !== "1") {
    throw new Error("Owned accounts require a disposable database and explicit test-mail provisioning");
  }
  const captureUrl = process.env.E2E_RESEND_CAPTURE_URL,
    mailBase = process.env.RESEND_API_BASE_URL;
  const localHosts = ["localhost", "127.0.0.1", "[::1]"];
  if (
    !captureUrl ||
    !mailBase ||
    !localHosts.includes(new URL(captureUrl).hostname) ||
    new URL(captureUrl).pathname !== "/__messages" ||
    new URL(captureUrl).origin !== new URL(mailBase).origin
  ) {
    throw new Error("Invitation delivery requires the runner's existing local E2E_RESEND_CAPTURE_URL and RESEND_API_BASE_URL");
  }
  const captureEndpoint = new URL(captureUrl).toString();
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is required");
  if (!localHosts.includes(new URL(baseURL).hostname)) throw new Error("Owned-account provisioning requires the runner's local isolated application");
  const origin = new URL(baseURL).origin;
  const headers = { origin };
  // Match the existing fixtures.ts isolation for every explicit context, including the second nominal session.
  const host = process.env.E2E_EXTERNAL_URL ? new URL(process.env.E2E_EXTERNAL_URL).hostname : "";
  const newContext = (rateLimitScope?: string, storageState?: BrowserContextOptions["storageState"]) => {
    const source = createHash("sha256").update(test.info().testId);
    if (attemptRateLimitScope) source.update("\0" + attemptRateLimitScope);
    if (rateLimitScope) source.update("\0" + rateLimitScope);
    const hash = source.digest();
    const extraHTTPHeaders = {
      ...test.info().project.use.extraHTTPHeaders,
      ...(["localhost", "127.0.0.1", "[::1]"].includes(host) ? { "x-real-ip": `198.18.${hash[0]}.${hash[1]}` } : {}),
    };
    return browser.newContext({
      baseURL,
      extraHTTPHeaders,
      storageState,
      ignoreHTTPSErrors: test.info().project.use.ignoreHTTPSErrors ?? process.env.E2E_PRODUCTION === "1",
    });
  };
  const rootContext = await newContext();
  const contexts: import("@playwright/test").BrowserContext[] = [];
  async function setupFailed(cause: unknown): Promise<never> {
    await Promise.allSettled([...contexts, rootContext].map(context => context.close()));
    throw cause;
  }
  async function provisionTenant() {
    const root = await rootContext.newPage();
    await loginAsAdmin(root);
    const tenantResponse = await root.request.post("/api/admin/tenants", { headers, data: { name: "E2E exclusivo", slug: tenantSlug } });
    expect(tenantResponse.status(), "The tenant must be newly created, never reused").toBe(201);
    const tenant = (await tenantResponse.json()) as { id: string; slug: string };
    expect(tenant.slug).toBe(tenantSlug);
    return { root, tenant };
  }
  const { root, tenant } = await provisionTenant().catch(setupFailed);
  const identities: string[] = [];
  const workspaces: EscalaWorkspace[] = [];
  const policies: string[] = [];
  const operators: string[] = [];
  const retainedApprovers = new Set<string>();

  async function createUser(role: "ADMIN" | "OPERATOR", rateLimitScope?: string) {
    const email = `e2e-${randomUUID()}@example.invalid`,
      password = `E2e!${randomUUID()}`;
    const invitation = await root.request.post("/api/admin/invitations", { headers, data: { tenantId: tenant.id, name: "Conta sintética", email, role } });
    expect(invitation.status()).toBe(201);
    const { inviteUrl } = (await invitation.json()) as { inviteUrl: string };
    // Never clear the shared capture mailbox: select only this fixture's synthetic recipient.
    await expect
      .poll(
        async () => {
          const response = await root.request.get(captureEndpoint);
          expect(response.status()).toBe(200);
          const messages = (await response.json()) as { to?: string | string[]; html?: string }[];
          return messages.some(message => (Array.isArray(message.to) ? message.to.includes(email) : message.to === email) && message.html?.includes(inviteUrl));
        },
        { message: "The owned invitation must reach the local test mail capture" },
      )
      .toBe(true);
    const token = new URL(inviteUrl).pathname.split("/").at(-1);
    expect(token).toBeTruthy();
    const accepted = await root.request.post("/api/invitations/accept", { headers, data: { token, password } });
    expect(accepted.status()).toBe(201);
    const user = (await accepted.json()) as { id: string; tenantId: string; role: string };
    expect(user).toMatchObject({ tenantId: tenant.id, role });
    identities.push(user.id);
    const context = await newContext(rateLimitScope);
    contexts.push(context);
    const page = await context.newPage();
    await page.goto("/login");
    await page.locator('input[name="email"]').fill(email);
    await page.locator('input[name="password"]').fill(password);
    await page.getByRole("button", { name: "Entrar", exact: true }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
    return { page, context, id: user.id };
  }
  const owner = await createUser("ADMIN").catch(setupFailed);
  let admin = owner.page;
  async function withScenarioAdmin(run: () => Promise<void>) {
    // Keep the same owned tenant and session. Each test gets its own local client
    // budget, and cleanup uses the original context instead of a test's budget.
    const context = await newContext("scenario-admin", await owner.context.storageState());
    try {
      admin = await context.newPage();
      await run();
    } finally {
      admin = owner.page;
      await context.close();
    }
  }
  async function blockOwnedAccount(id: string) {
    if (id === owner.id || !identities.includes(id)) throw new Error("Only an owned non-owner fixture may be blocked");
    const response = await root.request.patch(`/api/admin/users/${id}`, { headers, data: { status: "BLOCKED" } });
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ id, status: "BLOCKED" });
  }
  const post = (data: Record<string, unknown>) => admin.request.post(escalaCommandUrl(data.action), { headers, data });
  async function administration(command?: EscalaOperatorAdminHttpCommand): Promise<EscalaAdministrationView> {
    const response = command
      ? await admin.request.post("/api/escalas/access/admin", { headers, data: command })
      : await admin.request.get("/api/escalas/access/admin");
    expect(response.status()).toBe(200);
    return response.json();
  }
  async function setMode(mode: "ADMIN_ONLY" | "SCOPED") {
    const before = await administration();
    const after = await administration({ action: "SET_ACCESS_MODE", mode, expectedVersion: before.policy.version });
    expect(after.policy).toEqual({ mode, version: before.policy.version + 1 });
    return after;
  }
  async function createOperator(branchGrants: EscalaOperatorView["branchGrants"]) {
    const username = `pessoa-${randomUUID()}`;
    const result = await administration({ action: "CREATE_OPERATOR", username, displayName: "Pessoa sintética", active: true, branchGrants });
    const operator = result.operators.find(item => item.username === username);
    if (!operator) throw new Error("Created operator missing from canonical list");
    operators.push(operator.id);
    return operator;
  }
  async function approve(input: EscalaInput) {
    const data: EscalaPolicyCommand = {
      action: "APPROVE",
      input,
      origin: null,
      selectedSeedAssignments: input.assignments
        .filter(day => day.kind === "ABSENCE" || day.kind === "HOLIDAY")
        .map(day => ({ employeeId: day.employeeId, date: day.date, kind: day.kind as "ABSENCE" | "HOLIDAY" })),
      regimeModelSelections: input.employees.map(person => ({ id: `regime-${person.id}`, label: `Regime ${person.registration}`, employeeId: person.id })),
    };
    // A committed approval can outlive a lost/unreadable acknowledgement. Preserve its possible signer before sending.
    retainedApprovers.add(owner.id);
    const response = await admin.request.post("/api/escalas/approved-policy", { headers, data });
    const body = (await response.json()) as { policy?: EscalaApprovedPolicyView; error?: { code?: unknown } };
    const code = typeof body.error?.code === "string" && /^[A-Z_]+$/.test(body.error.code) ? body.error.code : "UNCLASSIFIED";
    expect(response.status(), `APPROVE public code: ${code}`).toBe(201);
    if (!body.policy) throw new Error("Approved configuration missing from response");
    policies.push(body.policy.id);
    return body.policy;
  }
  async function cleanup() {
    const failures: Error[] = [];
    async function attempt(resource: string, remove: () => Promise<void>) {
      try {
        await remove();
      } catch (cause) {
        failures.push(new Error(`Owned fixture cleanup failed: ${resource}`, { cause }));
      }
    }
    try {
      // Every mutation is bounded to IDs returned during this fixture; other workers are untouched.
      for (const id of operators) {
        await attempt(`operator ${id}`, async () => {
          const current = (await administration()).operators.find(item => item.id === id);
          if (current)
            await administration({
              action: "UPDATE_OPERATOR",
              operatorId: id,
              expectedPermissionVersion: current.permissionVersion,
              username: current.username,
              displayName: current.displayName,
              active: false,
            });
        });
      }
      await attempt("access policy", async () => {
        await setMode("ADMIN_ONLY");
      });
      for (const workspace of workspaces) await attempt(`workspace ${workspace.id}`, () => removeOwnedWorkspace(admin, workspace));
      for (const id of policies)
        await attempt(`approval ${id}`, async () => {
          expect((await admin.request.post("/api/escalas/approved-policy", { headers, data: { action: "REVOKE", id } })).status()).toBe(200);
        });
      for (const id of identities)
        await attempt(`account ${id}`, async () => {
          // REVOKE keeps approvedById/FK Restrict. Block this historical identity; never delete it or its tenant indirectly.
          if (retainedApprovers.has(id))
            expect((await root.request.patch(`/api/admin/users/${id}`, { headers, data: { status: "BLOCKED" } })).status()).toBe(200);
          // The first DELETE can spend most of the default 15 s compiling this route in isolation.
          else expect((await root.request.delete(`/api/admin/users/${id}`, { headers, timeout: 40_000 })).status()).toBe(200);
        });
    } finally {
      for (const [index, context] of contexts.entries()) await attempt(`context ${index}`, () => context.close());
      await attempt("root context", () => rootContext.close());
    }
    // Public APIs cannot remove tenants/catalog/audit records. Dispose the owned test database afterwards.
    if (failures.length) throw new AggregateError(failures, `Owned fixture cleanup failed for ${failures.length} resource(s)`);
  }
  return {
    get admin() {
      return admin;
    },
    origin,
    headers,
    tenantId: tenant.id,
    tenantSlug,
    newContext,
    createUser,
    blockOwnedAccount,
    post,
    administration,
    setMode,
    createOperator,
    approve,
    withScenarioAdmin,
    trackWorkspace: (workspace: EscalaWorkspace) => {
      workspaces.push(workspace);
      return workspace;
    },
    cleanup,
  };
}

export async function nominalEntry(page: Page, username: string, { reuseOpenForm = false } = {}) {
  const field = page.getByLabel("Nome cadastrado", { exact: true });
  if (reuseOpenForm) {
    const baseURL = test.info().project.use.baseURL;
    if (!baseURL) throw new Error("Playwright baseURL is required");
    const current = new URL(page.url());
    expect(current.origin).toBe(new URL(baseURL).origin);
    expect(current.pathname).toBe("/escala");
    await expect(field).toBeVisible();
  } else await page.goto("/escala");
  await field.fill(username);
  await page.getByRole("button", { name: /^(Liberar planejamento|Entrar e abrir um novo acesso|Tentar novamente)$/ }).click();
  await expect(page.getByRole("button", { name: "Bloquear Escalas", exact: true })).toBeVisible();
  const session = await page.request.get("/api/escalas/access/session");
  expect(session.status()).toBe(200);
  return session.json() as Promise<import("../src/lib/escalas/access/access-contracts").EscalaSessionResponse>;
}

export async function responseWorkspace(response: Pick<APIResponse, "status" | "json">, status = 200): Promise<EscalaWorkspace> {
  const received = response.status();
  if (received !== status) {
    const payload = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
    const reported = payload?.error?.code;
    const code = typeof reported === "string" && /^(?:ESCALA|API)_[A-Z0-9_]{1,63}$/.test(reported) ? reported : "NO_SAFE_CODE";
    expect(received, `Resposta de Escalas: HTTP ${received} (${code}).`).toBe(status);
  }
  return response.json();
}

export async function readWorkspace(page: Page, id: string) {
  return responseWorkspace(await page.request.get("/api/escalas?id=" + encodeURIComponent(id), { maxRetries: 1 }));
}

/** Delete only the exact draft created by this test, after verifying its branch identity. */
export async function removeOwnedWorkspace(page: Page, owned: Pick<EscalaWorkspace, "id" | "input">) {
  const response = await page.request.get("/api/escalas?id=" + encodeURIComponent(owned.id));
  if (response.status() === 404) return;
  const current = await responseWorkspace(response);
  expect(current.id).toBe(owned.id);
  expect(current.input.branchCode).toBe(owned.input.branchCode);
  expect(current.status).toBe("DRAFT");
  expect(
    (
      await page.request.delete("/api/escalas", {
        headers: { origin: new URL(page.url()).origin },
        data: { workspaceId: current.id, expectedRevision: current.revision },
      })
    ).status(),
  ).toBe(200);
}

export function isImportResponse(response: Response, action: "PREVIEW_REPLACE" | "APPLY_REPLACE") {
  const request = response.request();
  if (request.method() !== "POST" || new URL(response.url()).pathname !== "/api/escalas/import") return false;
  // Chromium response events may omit multipart bodies. Waiters are armed for one
  // UI action after the preceding preview/apply settled and validate its response.
  const body = request.postDataBuffer();
  return body === null || body.includes(Buffer.from(`"action":"${action}"`));
}

export async function importPanel(page: Page, purpose: ImportSyncPurpose): Promise<Locator> {
  await discardOpeningPreview(page);
  await openEscalasArea(page, "team");
  const summary = page
    .locator("summary")
    .filter({ hasText: purpose === "EMPLOYEES" ? /^Importar e substituir equipe$/ : /^Importar e substituir afastamentos$/ });
  await revealEscalasControl(summary);
  const panel = summary.locator("..");
  if (!(await panel.evaluate(element => (element as HTMLDetailsElement).open))) await summary.click();
  return panel;
}

export async function previewReplacement(
  page: Page,
  purpose: ImportSyncPurpose,
  file: { name: string; mimeType: string; buffer: Buffer },
  scope?: { startDate: string; endDate: string },
) {
  const panel = await importPanel(page, purpose);
  await panel.getByLabel(purpose === "EMPLOYEES" ? "Arquivo de equipe CSV ou XLSX" : "Arquivo de afastamentos CSV", { exact: true }).setInputFiles(file);
  if (scope) {
    await panel.getByLabel("Substituir afastamentos a partir de", { exact: true }).fill(scope.startDate);
    await panel.getByLabel("Substituir afastamentos até", { exact: true }).fill(scope.endDate);
  }
  await panel.getByRole("checkbox", { name: /^Declaro que o arquivo cobre integralmente/ }).check();
  const receiving = page.waitForResponse(response => isImportResponse(response, "PREVIEW_REPLACE"));
  await panel
    .getByRole("button", { name: purpose === "EMPLOYEES" ? "Conferir substituição de equipe" : "Conferir substituição de afastamentos", exact: true })
    .click();
  const response = await receiving;
  expect(response.status()).toBe(200);
  const { preview } = (await response.json()) as { preview: ImportSyncPreview };
  expect(preview).toMatchObject({ purpose });
  await expect(panel.getByRole("region", { name: "Conferência da substituição", exact: true })).toBeVisible();
  return { panel, preview };
}

export async function applyReplacement(page: Page, panel: Locator, purpose: ImportSyncPurpose): Promise<ImportSyncApplyResult> {
  const confirmation = panel.getByRole("checkbox", { name: /^Confirmo substituir/ });
  await expect(confirmation).toBeEnabled();
  await confirmation.check();
  const receiving = page.waitForResponse(response => isImportResponse(response, "APPLY_REPLACE"));
  await panel
    .getByRole("button", {
      name: purpose === "EMPLOYEES" ? "Confirmar e salvar substituição de equipe" : "Confirmar e salvar substituição de afastamentos",
      exact: true,
    })
    .click();
  const response = await receiving;
  expect(response.status()).toBe(200);
  const result: ImportSyncApplyResult = await response.json();
  expect(result.summary.purpose).toBe(purpose);
  expect(result.workspace.status).toBe("DRAFT");
  expect(result.workspace.revision).toBe(result.summary.context.revision + 1);
  await expect(page.locator('[data-state="saved"]')).toBeVisible();
  return result;
}

/** Capture the actual export before relaying it; Chromium can expose an empty observer body for binary fetches. */
export async function prepareBasicExport(
  page: Page,
  workspace: Pick<EscalaWorkspace, "id" | "revision">,
  format: "PDF" | "XLSX",
  { draftForReview = false } = {},
): Promise<Buffer> {
  await openEscalasArea(page, "files");
  const matches = ({ pathname, searchParams }: URL) =>
    pathname === "/api/escalas/export" &&
    searchParams.get("id") === workspace.id &&
    searchParams.get("revision") === String(workspace.revision) &&
    searchParams.get("format") === format.toLowerCase() &&
    searchParams.get("mode") === "both" &&
    (searchParams.get("draft") === "true") === draftForReview &&
    searchParams.get("projection") === "BASIC_SCHEDULE";
  const capture: { bytes?: Buffer } = {};
  const relay = async (route: Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const upstream = await route.fetch({ maxRedirects: 0 });
    try {
      capture.bytes = await upstream.body();
      await route.fulfill({ response: upstream, body: capture.bytes });
    } finally {
      await upstream.dispose();
    }
  };
  await page.route(matches, relay);
  try {
    const [response] = await Promise.all([
      page.waitForResponse(response => response.request().method() === "GET" && matches(new URL(response.url()))),
      page.getByRole("button", { name: "Gerar " + format + (draftForReview ? " do rascunho" : ""), exact: true }).click(),
    ]);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain(format === "PDF" ? "application/pdf" : "spreadsheetml");
    const bytes = capture.bytes;
    if (!bytes?.length) throw new Error("A resposta real de " + format + " voltou vazia.");
    return bytes;
  } finally {
    await page.unroute(matches, relay);
  }
}

export async function downloadBytes(download: Download) {
  expect(await download.failure()).toBeNull();
  const stream = await download.createReadStream();
  if (!stream) throw new Error("Missing downloaded file stream");
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export function employeeCsv(registrations: string[]) {
  return Buffer.from(
    [
      "Matricula;Nome;Setor;Cargo;CargaSemanal;Horarios;Admissao;RegraDomingos;Sexo",
      ...registrations.map(registration => `${registration};Pessoa ${registration};Loja;Operador;40;08:00-12:00 / 13:00-17:00;2020-01-01;;F`),
    ].join("\r\n"),
  );
}

export function absenceCsv(rows: { registration: string; start: string; end: string }[], period = { start: "01/12/2026", end: "31/12/2026" }) {
  return Buffer.from(
    [
      ["Período", period.start, "a", period.end],
      ["Empresa", "Tipo", "Cadastro", "Nome", "Função", "Admissão", "Afastamento", "CID", "Situação", "Término", "Dias"],
      ...rows.map(row => [
        "1",
        "1",
        row.registration,
        "Pessoa sintética",
        "Operador",
        "01/01/2020",
        row.start,
        "SYNTHETIC-MEDICAL-DO-NOT-KEEP",
        "SYNTHETIC-PRIVATE",
        "2",
        "Afastamento",
        row.end,
        "1",
      ]),
    ]
      .map(row => row.map(value => JSON.stringify(value)).join(","))
      .join("\r\n"),
  );
}
