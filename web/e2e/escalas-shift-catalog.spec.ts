import { expect, test } from "./fixtures";
import { discardOpeningPreview, openEscalasArea, selectEscalasWorkspace } from "./escalas-selection";
import { downloadBytes, ownedAccountScope } from "./escalas-access-fixtures";
import { newEmployee, newInput } from "../src/components/escalas/workspace/workspace-model";
import type { EscalaWorkspace } from "../src/lib/escalas/types";
import type { TurnoCatalogEntryDto, TurnoCatalogPageDto, TurnoCatalogSyncResult, TurnoSwapPreviewDto } from "../src/lib/escalas/shift-catalog/contracts";
import type { TurnoCatalogOptionsDto } from "../src/lib/escalas/shift-catalog/flow-contracts";
import type { APIResponse, Locator, Page } from "@playwright/test";

test.use({ trace: "off", screenshot: "off", video: "off" });

const previousPayroll = {
  report: "FPRE136" as const,
  code: "0026",
  description: "Referência anterior sintética",
  weekday: "08:00-12:00 / 13:00-17:00",
  saturday: "00:00-00:00",
};

/** Reports live in Administração; a second tab keeps the planning screen as it was. */
async function openScheduleReports(planning: Page) {
  await discardOpeningPreview(planning);
  const page = await planning.context().newPage();
  await page.goto("/admin/escalas/relatorios");
  const panel = page.getByRole("region", { name: "Relatórios para a folha", exact: true });
  await expect(panel.getByRole("heading", { name: "Relatórios de horários", exact: true })).toBeVisible();
  return panel;
}

/** Choose only this planning and download one report through the real screen. */
async function expectScheduleReport(panel: Locator, workspace: EscalaWorkspace, button: string) {
  const page = panel.page();
  await panel.getByLabel("Mês dos planejamentos", { exact: true }).selectOption("2026-12");
  for (const select of await panel.getByLabel(/^Planejamento da filial /).all()) await select.selectOption("");
  await panel.getByLabel(`Planejamento da filial ${workspace.input.branchCode}`, { exact: true }).selectOption(workspace.id);
  const receiving = page.waitForResponse(response => new URL(response.url()).pathname === "/api/escalas/turnos/report");
  const downloading = page.waitForEvent("download");
  await panel.getByRole("button", { name: button, exact: true }).click();
  const response = await receiving;
  expect(response.status()).toBe(200);
  expect(new URL(response.url()).searchParams.getAll("plan")).toEqual([`${workspace.id}:${workspace.revision}`]);
  const download = await downloading;
  try {
    expect((await downloadBytes(download)).subarray(0, 4).toString()).toBe("%PDF");
  } finally {
    await download.delete();
  }
}

const catalogTest = test.extend<{ catalogScope: Awaited<ReturnType<typeof ownedAccountScope>> }>({
  catalogScope: [
    async ({ browser }, use, info) => {
      info.skip(process.env.E2E_MUTATION !== "1", "Requires the disposable isolated E2E database");
      // A retry gets a new tenant and must also get a fresh local IP bucket.
      const scope = await ownedAccountScope(browser, undefined, info.retry > 0 ? `catalog-retry-${info.retry}` : undefined);
      try {
        await use(scope);
      } finally {
        await scope.cleanup();
      }
    },
    { timeout: 90_000 },
  ],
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
      expect(payload).toMatchObject({
        cutoverPaused: false,
        rejected: [],
        additions: [{ code: 1298, markings: "06:13 12:13 00:00 00:00", source: "ADMIN_CONFIRMED", linkOnly: false }],
      });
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
    } finally {
      await anonymous.close();
    }
  });
});

async function catalogPage(page: Page, cursor = "0", limit = 30) {
  const params = new URLSearchParams({ cursor, limit: String(limit) });
  const response = await page.request.get(`/api/escalas/turnos?${params}`);
  expect(response.status()).toBe(200);
  return (await response.json()) as TurnoCatalogPageDto;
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
  catalogTest("catalog choices, schedule reports and a revision conflict use real saved data", async ({ catalogScope: scope }) => {
    catalogTest.setTimeout(150_000);
    const page = scope.admin;
    const branch = "9" + Date.now().toString().slice(-7);
    const input = newInput(branch, "Catálogo sintético", "2026-12", 42);
    input.generationMode = "HOURS_ONLY";
    input.shifts = [
      {
        id: "first",
        name: "Referência A",
        segments: [
          { kind: "WORK", start: 437, end: 677 },
          { kind: "BREAK", start: 677, end: 737 },
          { kind: "WORK", start: 737, end: 1001 },
        ],
      },
      {
        id: "second",
        name: "Referência B",
        segments: [
          { kind: "WORK", start: 499, end: 739 },
          { kind: "BREAK", start: 739, end: 799 },
          { kind: "WORK", start: 799, end: 1063 },
        ],
      },
      {
        id: "manual",
        name: "Referência manual",
        segments: [
          { kind: "WORK", start: 559, end: 799 },
          { kind: "BREAK", start: 799, end: 859 },
          { kind: "WORK", start: 859, end: 1123 },
        ],
      },
      {
        id: "after-closing",
        name: "Referência após o fechamento",
        segments: [
          { kind: "WORK", start: 700, end: 940 },
          { kind: "BREAK", start: 940, end: 1000 },
          { kind: "WORK", start: 1000, end: 1264 },
        ],
      },
    ];
    // The selected 08:24 differs from a known payroll baseline; neither candidate is inferred from a blank history.
    input.employees = [
      {
        ...newEmployee(42, ["first", "second"]),
        id: "person",
        registration: "0001",
        name: "Pessoa de teste",
        sector: "Loja",
        role: "Repositor",
        activeFrom: "2020-01-01",
        sourceSchedule: previousPayroll,
      },
      {
        ...newEmployee(42, ["first"]),
        id: "excluded",
        registration: "0002",
        name: "Pessoa excluída da geração",
        sector: "Loja",
        role: "Aprendiz",
        activeFrom: "2020-01-01",
        planningEnabled: false,
        scheduleMode: "TIMED",
        sourceSchedule: previousPayroll,
      },
    ];
    input.assignments = [{ employeeId: "person", date: "2026-12-05", kind: "ABSENCE", locked: true }];
    const origin = new URL(page.url()).origin;
    const headers = { origin };
    const create = await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } });
    expect(create.status()).toBe(201);
    const workspace = scope.trackWorkspace((await create.json()) as EscalaWorkspace);
    expect(workspace.revision).toBe(1);
    await catalogTest.step("Conferir relatórios, troca de turno e revisão", async () => {
      const sync = await page.request.post("/api/escalas/turnos", {
        headers,
        data: {
          action: "SYNC",
          confirm: true,
          sources: [{ workspaceId: workspace.id, expectedRevision: workspace.revision, localShiftIds: ["first", "second", "manual", "after-closing"] }],
        },
      });
      const syncBody: unknown = await sync.json().catch(() => null);
      const syncError = syncBody !== null && typeof syncBody === "object" && "error" in syncBody ? syncBody.error : null;
      const errorCode =
        syncError !== null &&
        typeof syncError === "object" &&
        "code" in syncError &&
        typeof syncError.code === "string" &&
        /^[A-Z][A-Z0-9_]{0,79}$/.test(syncError.code)
          ? syncError.code
          : "UNAVAILABLE";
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
      const reportPanel = await openScheduleReports(page);
      await expectScheduleReport(reportPanel, workspace, "Alterações de horário (PDF)");
      await expectScheduleReport(reportPanel, workspace, "Novas jornadas e turnos (PDF)");
      const unchanged: EscalaWorkspace = await page.request.get("/api/escalas?id=" + workspace.id).then(response => response.json());
      expect(unchanged.input.assignments).toEqual(input.assignments);
      await openEscalasArea(page, "team");
      const team = page.locator("#escala-team-restrictions");
      await expect(team).toBeVisible();
      await team.getByRole("button", { name: "Alterar horário de Pessoa de teste", exact: true }).click();
      const swap = page.getByRole("region", { name: "Atribuir turno cadastrado a Pessoa de teste", exact: true });
      async function findSwapOption(code: number) {
        const back = swap.getByRole("button", { name: "Voltar à escolha", exact: true });
        if (await back.isVisible()) await back.click();
        const searching = page.waitForResponse(
          response => new URL(response.url()).pathname === "/api/escalas/turnos/opcoes" && new URL(response.url()).searchParams.get("search") === String(code),
        );
        await swap.getByLabel("Buscar horário pelo código ou pelas horas", { exact: true }).fill(String(code));
        const response = await searching;
        expect(response.status()).toBe(200);
        const options: TurnoCatalogOptionsDto = await response.json();
        expect(options.context).toMatchObject({ workspaceId: workspace.id, employeeId: "person" });
        expect(options.entries.map(entry => entry.code)).toContain(code);
        return swap.getByRole("radio", { name: new RegExp("^" + code + " ·") });
      }
      async function chooseAndPreview(code: number) {
        await (await findSwapOption(code)).check();
        const previewing = page.waitForResponse(
          response => response.request().method() === "POST" && response.request().postDataJSON()?.action === "PREVIEW_SWAP",
        );
        await swap.getByRole("button", { name: "Conferir troca de turno", exact: true }).click();
        const result = await previewing;
        expect(result.status()).toBe(200);
        expect(result.request().postDataJSON()).not.toHaveProperty("effectiveUntil");
        await expect(swap.getByText("Altera a referência de horário; não cria dias de trabalho nem folgas.", { exact: true })).toBeVisible();
        return result.json() as Promise<TurnoSwapPreviewDto>;
      }
      await swap.getByLabel("Aplicar a partir de", { exact: true }).fill("2026-12-10");
      await expect(await findSwapOption(afterClosingCode)).toBeDisabled();
      const invalidResponse = await page.request.post("/api/escalas/turnos", {
        headers,
        data: {
          action: "PREVIEW_SWAP",
          workspaceId: workspace.id,
          expectedRevision: workspace.revision,
          employeeId: "person",
          catalogCode: afterClosingCode,
          effectiveFrom: "2026-12-10",
        },
      });
      expect(invalidResponse.status()).toBe(200);
      const invalidPreview = (await invalidResponse.json()) as TurnoSwapPreviewDto;
      expect(invalidPreview.canApply).toBe(false);
      expect(invalidPreview.validationIssues).toContainEqual(expect.objectContaining({ code: "STORE_CLOSING_EXCEEDED" }));
      await expect(swap.getByRole("button", { name: "Salvar troca de turno", exact: true })).toHaveCount(0);
      const invalidApply = await page.request.post("/api/escalas/turnos", {
        headers,
        data: {
          action: "APPLY_SWAP",
          workspaceId: workspace.id,
          expectedRevision: workspace.revision,
          employeeId: "person",
          catalogCode: afterClosingCode,
          effectiveFrom: "2026-12-10",
          previewId: invalidPreview.previewId,
          confirm: true,
        },
      });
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
      await reportPanel.page().close();
      const updatedReportPanel = await openScheduleReports(page);
      await expectScheduleReport(updatedReportPanel, afterSwap, "Alterações de horário (PDF)");
      await updatedReportPanel.page().close();
      await openEscalasArea(page, "team");
      await expect(team.getByRole("button", { name: "Alterar horário de Pessoa de teste", exact: true })).toBeEnabled();
      await team.getByRole("button", { name: "Alterar horário de Pessoa de teste", exact: true }).click();
      expect((await chooseAndPreview(firstCode)).canApply).toBe(true);
      const saved = await page.request.post("/api/escalas/rascunho", {
        headers,
        data: {
          action: "SAVE",
          id: workspace.id,
          expectedRevision: afterSwap.revision,
          input: { ...afterSwap.input, branchName: "Catálogo sintético atualizado" },
        },
      });
      expect(saved.status()).toBe(200);
      const conflicting = page.waitForResponse(
        response => response.request().method() === "POST" && response.request().postDataJSON()?.action === "APPLY_SWAP",
      );
      await swap.getByRole("button", { name: "Salvar troca de turno", exact: true }).click();
      expect((await conflicting).status()).toBe(409);
      await expect(swap.getByRole("alert")).toContainText(/revisão|atualize/i);
      const afterConflict: EscalaWorkspace = await page.request.get("/api/escalas?id=" + workspace.id).then(response => response.json());
      expect(afterConflict.input.assignments).toEqual(afterSwap.input.assignments);
      expect(afterConflict.input.employees.find(person => person.id === "person")?.shiftIds).toEqual(
        afterSwap.input.employees.find(person => person.id === "person")?.shiftIds,
      );
    });
  });
}

// The database is disposable; catalog entries persist across tenant fixtures within that database.
test.describe("global catalog lifecycle", () => {
  test.describe.configure({ retries: 0 });
  test("global catalog adds references atomically and stale pagination cannot pollute a new search", async ({ browser }) => {
    test.skip(process.env.E2E_MUTATION !== "1", "Requires a disposable isolated database");
    test.setTimeout(150_000);
    const scope = await ownedAccountScope(browser);
    const page = scope.admin;
    const headers = { origin: new URL(page.url()).origin };
    const workspaces: EscalaWorkspace[] = [];
    try {
      const before = await catalogSnapshot(page);
      const occupied = new Set(before.map(entry => entry.markings.join(" ")));
      const clock = (time: number) => `${String(Math.floor(time / 60)).padStart(2, "0")}:${String(time % 60).padStart(2, "0")}`;
      const synthetic = Array.from({ length: 240 }, (_, i) => {
        const start = 360 + i,
          marks = [start, start + 240, start + 303, start + 543];
        return { marks, signature: marks.map(clock).join(" ") };
      })
        .filter(({ signature }) => !occupied.has(signature))
        .slice(0, 32);
      expect(synthetic).toHaveLength(32);
      for (let branchIndex = 0; branchIndex < 2; branchIndex++) {
        const input = newInput((branchIndex ? "8" : "9") + Date.now().toString().slice(-7), "Filial sintética", "2026-12", 40);
        input.generationMode = "HOURS_ONLY";
        input.shifts = synthetic.slice(branchIndex * 16, (branchIndex + 1) * 16).map(({ marks: [start, firstEnd, secondStart, end] }, i) => {
          return {
            id: `shift-${i}`,
            name: `Referência ${i}`,
            segments: [
              { kind: "WORK" as const, start, end: firstEnd },
              { kind: "BREAK" as const, start: firstEnd, end: secondStart },
              { kind: "WORK" as const, start: secondStart, end },
            ],
          };
        });
        input.employees = input.shifts.map((shift, i) => ({
          ...newEmployee(40, [shift.id]),
          id: `person-${i}`,
          registration: `${branchIndex + 1}${String(i).padStart(4, "0")}`,
          name: `Pessoa ${i}`,
          sector: "Loja",
          role: "Repositor",
          activeFrom: "2020-01-01",
          scheduleMode: "TIMED",
          sourceSchedule: previousPayroll,
        }));
        const response = await page.request.post("/api/escalas/criacao", { headers, data: { action: "CREATE", input } });
        expect(response.status()).toBe(201);
        workspaces.push(scope.trackWorkspace((await response.json()) as EscalaWorkspace));
      }
      await page.goto("/escala");
      await selectEscalasWorkspace(page, workspaces[0]);
      await discardOpeningPreview(page);
      const syncData = {
        action: "SYNC",
        confirm: true,
        sources: workspaces.map(workspace => ({
          workspaceId: workspace.id,
          expectedRevision: workspace.revision,
          localShiftIds: workspace.input.shifts.map(shift => shift.id),
        })),
      };
      const result = await page.request.post("/api/escalas/turnos", { headers, data: syncData });
      expect(result.status()).toBe(201);
      const batch = (await result.json()) as TurnoCatalogSyncResult;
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
      const repeat = await page.request.post("/api/escalas/turnos", { headers, data: syncData });
      expect(repeat.status()).toBe(201);
      const repeated = (await repeat.json()) as TurnoCatalogSyncResult;
      expect(repeated).toEqual({ createdCount: 0, unchangedCount: 32, entries: batch.entries });
      expect(await catalogSnapshot(page)).toEqual(complete);
      await page.locator('button[aria-controls="escala-area-team"]').click();
      const team = page.locator("#escala-team-restrictions");
      await expect(team).toBeVisible();
      const initialOptionsResponse = page.waitForResponse(response => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/escalas/turnos/opcoes" &&
          url.searchParams.get("workspaceId") === workspaces[0].id &&
          url.searchParams.get("employeeId") === "person-0" &&
          url.searchParams.get("cursor") === "0"
        );
      });
      await team.getByRole("button", { name: "Alterar horário de Pessoa 0", exact: true }).click();
      const swap = page.getByRole("region", { name: "Atribuir turno cadastrado a Pessoa 0", exact: true });
      const initialOptions = await initialOptionsResponse;
      expect(initialOptions.status()).toBe(200);
      const initialPage: TurnoCatalogOptionsDto = await initialOptions.json();
      expect(initialPage.context).toEqual({
        workspaceId: workspaces[0].id,
        employeeId: "person-0",
        revision: workspaces[0].revision,
        effectiveFrom: "2026-12-01",
        effectiveUntil: "2026-12-31",
      });
      expect(initialPage.entries.map(entry => entry.code)).toEqual(active.slice(0, 30).map(entry => entry.code));
      expect(initialPage.nextCursor).toBe(String(active[29].code));
      const more = swap.getByRole("button", { name: "Carregar mais turnos", exact: true });
      await expect(more).toBeVisible();
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let captured!: (response: APIResponse) => void;
      const pending = new Promise<APIResponse>(resolve => {
        captured = resolve;
      });
      await page.route("**/api/escalas/turnos/opcoes?*", async route => {
        if (new URL(route.request().url()).searchParams.get("cursor") === "0") return route.continue();
        const response = await route.fetch();
        captured(response);
        await gate;
        await route.fulfill({ response }).catch(() => {});
      });
      const pageSettled = new Promise<void>(resolve => {
        const settled = (request: import("@playwright/test").Request) => {
          const url = new URL(request.url());
          if (url.pathname === "/api/escalas/turnos/opcoes" && url.searchParams.get("cursor") !== "0") {
            page.off("requestfinished", settled);
            page.off("requestfailed", settled);
            resolve();
          }
        };
        page.on("requestfinished", settled);
        page.on("requestfailed", settled);
      });
      const radios = swap.getByRole("radio");
      try {
        await more.click();
        const oldResponse = await pending;
        expect(oldResponse.status()).toBe(200);
        const oldPage: TurnoCatalogOptionsDto = await oldResponse.json();
        expect(oldPage.entries.map(entry => entry.code)).toEqual(active.slice(30, 60).map(entry => entry.code));
        expect(oldPage.context).toEqual(initialPage.context);
        const exactClock = batch.entries[0].markings.join(" ");
        const searchB = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === "/api/escalas/turnos/opcoes" && url.searchParams.get("search") === exactClock && url.searchParams.get("cursor") === "0";
        });
        await swap.getByLabel("Buscar horário pelo código ou pelas horas").fill(exactClock);
        const searchResult = await searchB;
        expect(searchResult.status()).toBe(200);
        const searchPage: TurnoCatalogOptionsDto = await searchResult.json();
        expect(searchPage.context).toEqual(initialPage.context);
        expect(searchPage.entries).toEqual([batch.entries[0]]);
        await expect(radios).toHaveCount(1);
        await expect(radios.first()).toHaveAccessibleName(new RegExp("^" + batch.entries[0].code + " ·"));
        await expect(more).toHaveCount(0);
      } finally {
        release();
        await page.unrouteAll({ behavior: "wait" });
      }
      await pageSettled;
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(radios).toHaveCount(1);
      await expect(radios.first()).toHaveAccessibleName(new RegExp("^" + batch.entries[0].code + " ·"));
      await expect(more).toHaveCount(0);
    } finally {
      for (const workspace of workspaces) {
        const current: EscalaWorkspace = await page.request.get("/api/escalas?id=" + workspace.id).then(response => response.json());
        expect(current.status).toBe("DRAFT");
        expect(current.input.branchCode).toBe(workspace.input.branchCode);
        expect((await page.request.delete("/api/escalas", { headers, data: { workspaceId: current.id, expectedRevision: current.revision } })).status()).toBe(
          200,
        );
      }
      await scope.cleanup();
    }
  });
});
registerCatalogChoices();
