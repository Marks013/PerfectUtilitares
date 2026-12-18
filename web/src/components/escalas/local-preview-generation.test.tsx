import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access-view";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { EscalaAccessProvider } from "./access-context";
import { EscalasWorkspace } from "./escalas-workspace";
import { useEscalasWorkspace } from "./use-escalas-workspace";
import { changeBranchWeeklyHours, changeGenerationMode, newEmployee, newInput } from "./workspace-model";

vi.mock("./use-escalas-workspace", () => ({ useEscalasWorkspace: vi.fn() }));
// Os painéis carregados sob demanda entram de forma síncrona na renderização estática dos testes.
vi.mock("./lazy-panels", async () => ({
  ...await import("./approval-administration"),
  ...await import("./delete-plan"),
  ...await import("./operational-reports"),
  ...await import("./operator-administration"),
  ...await import("./period-report"),
  ...await import("./revision-history"),
  ...await import("./schedule-workbook-import"),
  ...await import("./vacation-report-download"),
  ...await import("./shift-catalog/catalog-management"),
  ...await import("./shift-catalog/turno-export"),
}));
vi.mock("./shift-catalog/catalog-management", () => ({ CatalogManagement: () => <p>Catálogo da empresa</p> }));
vi.mock("./shift-catalog/use-catalog-task", async original => ({
  ...await original<typeof import("./shift-catalog/use-catalog-task")>(),
  CatalogScope: ({ allowed, children }: { allowed: boolean; children: ReactNode }) => allowed ? children : null,
}));
vi.mock("./workforce-panel", async original => ({
  COMPANY_IMPORTS_ID: (await original<typeof import("./workforce-panel")>()).COMPANY_IMPORTS_ID,
  EscalaCompanyImports: () => null,
  EscalaWorkforcePanel({ onChanged }: { onChanged?: () => void }) {
    ui.workforceChanged = onChanged;
    return null;
  },
}));

// Capture real screen callbacks and keep only the root screen's hooks between static renders.
// Navigation tests supply the mounted targets and commit the root effects after each render.
const ui = vi.hoisted(() => {
  type Button = { children?: unknown; "aria-controls"?: string; disabled?: boolean; onClick?: () => void };
  type DisclosureToggle = (event: { currentTarget: { open: boolean } }) => void;
  const buttons = new Map<string, Button>();
  return {
    slots: [] as unknown[], cursor: 0, captureRootHooks: false, buttons,
    effects: [] as (() => void)[],
    nodes: new Map<string, unknown>(),
    workforceChanged: undefined as (() => void) | undefined,
    toggleWorkforce: undefined as DisclosureToggle | undefined,
    capture(type: unknown, raw: unknown) {
      const element = raw as { id?: string; hidden?: boolean; ref?: { current: unknown } } | undefined;
      if (element?.id && element.ref && typeof element.ref === "object" && this.nodes.has(element.id)) {
        element.ref.current = element.hidden ? null : this.nodes.get(element.id);
      }
      if (type === "details" && raw && typeof raw === "object") {
        const details = raw as { children?: unknown[]; onToggle?: DisclosureToggle };
        const summary = Array.isArray(details.children) ? details.children[0] as { props?: { children?: unknown } } : undefined;
        if (summary?.props?.children === "Equipe e horários por filial") this.toggleWorkforce = details.onToggle;
      }
      if (type !== "button" || !raw || typeof raw !== "object") return;
      const props = raw as Button;
      const control = props["aria-controls"];
      if (control) buttons.set(`#${control}`, props);
      if (typeof props.children === "string") buttons.set(props.children, props);
    },
  };
});
vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual,
    useState<T>(initial?: T | (() => T)) {
      const local = actual.useState<T | undefined>(ui.captureRootHooks ? undefined : initial);
      if (!ui.captureRootHooks) return local;
      const slot = ui.cursor++;
      if (!(slot in ui.slots)) ui.slots[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
      return [ui.slots[slot] as T, (next: T | ((previous: T) => T)) => {
        ui.slots[slot] = typeof next === "function" ? (next as (previous: T) => T)(ui.slots[slot] as T) : next;
      }];
    },
    useRef<T>(initial: T) {
      const local = actual.useRef(initial);
      if (!ui.captureRootHooks) return local;
      const slot = ui.cursor++;
      if (!(slot in ui.slots)) ui.slots[slot] = { current: initial };
      return ui.slots[slot];
    },
    useEffect(effect: () => void) {
      if (ui.captureRootHooks) ui.effects.push(effect);
    },
  };
});
vi.mock("react/jsx-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("react/jsx-runtime")>();
  const capture = (factory: typeof actual.jsx) => (...args: Parameters<typeof actual.jsx>) => {
    ui.capture(args[0], args[1]);
    return factory(...args);
  };
  return { ...actual, jsx: capture(actual.jsx), jsxs: capture(actual.jsxs) };
});
vi.mock("react/jsx-dev-runtime", async importOriginal => {
  const actual = await importOriginal<typeof import("react/jsx-dev-runtime")>();
  return { ...actual, jsxDEV: (...args: Parameters<typeof actual.jsxDEV>) => {
    ui.capture(args[0], args[1]);
    return actual.jsxDEV(...args);
  } };
});

const previewAccess: EscalaClientAccess = {
  channel: "USERNAME", roleLabel: "Operador", administrator: false, allBranches: false,
  branches: [{ code: "08", label: "Filial sintética", capabilities: ["workspace.read", "schedule.generate", "shift.manage"] }],
};
const administrator: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };

function model(): ReturnType<typeof useEscalasWorkspace> {
  const input = newInput("08", "Filial sintética", "2026-11", 42);
  input.employees = [{ ...newEmployee(42, input.shifts[0].id), id: "synthetic-person", registration: "0001", name: "Pessoa sintética" }];
  const workspace: EscalaWorkspace = {
    id: "synthetic-plan", revision: 2, status: "DRAFT", input,
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
    canEdit: false, canPublish: false, updatedAt: "2026-11-20T10:00:00Z",
  };
  const action = vi.fn();
  return {
    workforcePreview: null, previewWorkforceUpdate: action, previewAbsencesUpdate: action, keepWorkforceDraft: action, applyWorkforceUpdate: action, dismissWorkforceUpdate: action,
    saveState: "saved", conflict: null, compareLatest: action, useServerRevision: action,
    rebaseDraft: action, closeConflict: action, localBackup: true, saveAndOpen: action,
    indexFailed: false, retryIndex: action, deferredRecovery: false,
    isCurrentRevision: () => true, recovery: null, recoverDraft: action, ignoreRecovery: action,
    flushDraft: vi.fn(async () => workspace), workspaces: [workspace], canCreate: false,
    workspace, input, validation: workspace.validation, dirty: false, outdated: false,
    busy: "", error: "", problem: null, notice: "", generated: null, pendingOpen: null,
    setPendingOpen: action, update: action, open: action, create: action, createApproved: action, createMonth: action,
    addEmployee: vi.fn(async () => false), removeEmployee: vi.fn(async () => false), changeAbsence: vi.fn(async () => false),
    acceptShiftSwap: vi.fn(() => false), acceptWorkbookImport: vi.fn(() => false), acceptHolidayUpdate: vi.fn(() => false), replaceImport: vi.fn(async () => null),
    rebaseApproved: action, restoreRevision: action, changeClosedHolidayRest: action, changeStandingHolidayRest: action, changeStandingHolidayRestAll: action, upgradeCalendar: action, save: action, validate: action,
    generate: vi.fn(), canGenerate: true, generationBlockedReason: null, readOnlyDraft: false, applyGenerated: action, undoRoster: vi.fn(async () => false),
    publish: action, discard: action, deleteWorkspace: action, resetKey: 0, cancellable: false,
    cancelLabel: "Cancelar análise", cancelAnalysis: action, dismissProposals: action, canEdit: false,
  };
}

function WorkspaceHarness() {
  ui.captureRootHooks = true;
  try { return EscalasWorkspace(); }
  finally { ui.captureRootHooks = false; }
}

function markup(state: ReturnType<typeof useEscalasWorkspace>, access: EscalaClientAccess = previewAccess) {
  ui.cursor = 0; ui.buttons.clear(); ui.effects = [];
  vi.mocked(useEscalasWorkspace).mockReturnValue(state);
  return renderToStaticMarkup(<EscalaAccessProvider value={access}><WorkspaceHarness /></EscalaAccessProvider>);
}

function click(label: string) {
  const button = ui.buttons.get(label);
  if (!button?.onClick || button.disabled) throw new Error(`Screen action unavailable: ${label}`);
  button.onClick();
}

function visit(state: ReturnType<typeof useEscalasWorkspace>, access: EscalaClientAccess, label: string) {
  markup(state, access);
  click(label);
  markup(state, access);
  ui.effects.forEach(effect => { effect(); });
  return markup(state, access);
}

function expectCatalog(html: string) {
  expect(html).toContain('aria-label="TXT da folha"');
  expect(html.match(/>Turnos e arquivos de integração<\/summary>/g)).toHaveLength(1);
}

function generationButton(html: string) {
  const match = html.match(/<button\b[^>]*>Gerar escala e horários<\/button>/);
  if (!match) throw new Error("The real screen did not render its generation action");
  return match[0];
}

describe("saved-revision preview in the real scheduling screen", () => {
  beforeEach(() => { vi.clearAllMocks(); ui.slots = []; ui.cursor = 0; ui.buttons.clear(); ui.nodes.clear(); ui.workforceChanged = undefined; ui.toggleWorkforce = undefined; });

  it("opens and closes the planning selector from the current planning context", () => {
    const state = model();
    markup(state);
    ui.effects.forEach(effect => { effect(); });
    const html = markup(state);
    expect(html).toContain("Filial 08 · Filial sintética");
    expect(html).toContain("Rascunho · revisão 2");
    expect(html).toMatch(/aria-expanded="false" aria-controls="escala-plan-picker">Trocar planejamento<\/button>/);
    expect(html).toMatch(/id="escala-plan-picker"[^>]*hidden=""[^>]*inert=""/);
    const opened = visit(state, previewAccess, "Trocar planejamento");
    expect(opened).toMatch(/aria-expanded="true" aria-controls="escala-plan-picker">Trocar planejamento<\/button>/);
    expect(opened).not.toMatch(/id="escala-plan-picker"[^>]*hidden=""/);
    const closed = visit(state, previewAccess, "Trocar planejamento");
    expect(closed).toMatch(/id="escala-plan-picker"[^>]*hidden=""/);
    expect(state.open).not.toHaveBeenCalled();
  });

  it("offers holiday review only in Conferência for a readable draft of the operator's branch", () => {
    const state = model();
    if (!state.workspace) throw new Error("Planning fixture missing");
    const access: EscalaClientAccess = { ...previewAccess, branches: [{ ...previewAccess.branches[0], capabilities: ["workspace.read"] }] };
    expect(markup(state, access)).not.toContain("Conferir feriados");
    expect(visit(state, access, "Conferência")).toContain("Conferir feriados");
    const otherBranch = { ...access, branches: [{ ...access.branches[0], code: "02" }] };
    expect(markup(state, otherBranch)).not.toContain("Conferir feriados");
    expect(markup({ ...state, workspace: { ...state.workspace, status: "PUBLISHED" } }, access)).not.toContain("Conferir feriados");
  });

  it.each(["DAYS_AND_HOURS", "REST_ONLY", "HOURS_ONLY"] as const)("scopes Pessoas por horário to Conferência in %s", mode => {
    const state = model();
    if (!state.input || !state.workspace) throw new Error("Planning fixture missing");
    const input = changeGenerationMode(state.input, mode);
    const scenario = { ...state, input, workspace: { ...state.workspace, input } };
    expect(markup(scenario, administrator)).not.toContain(">Pessoas por horário</summary>");
    const review = visit(scenario, administrator, "Conferência");
    expect(review).toContain("Conferência da escala");
    if (mode === "HOURS_ONLY") expect(review).not.toContain(">Pessoas por horário</summary>");
    else expect(review).toContain(">Pessoas por horário</summary>");
  });

  it("switches between Folgas and Horários under one Grade and remembers the selected view", () => {
    const state = model();
    const grade = visit(state, previewAccess, "Grade");
    expect(grade).toContain("Grade de folgas e horários");
    expect(grade).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Folgas<\/button>/);
    const hours = visit(state, previewAccess, "Horários");
    expect(hours).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Horários<\/button>/);
    visit(state, previewAccess, "Equipe");
    expect(visit(state, previewAccess, "Grade")).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Horários<\/button>/);
  });

  it("mounts one usable TXT catalog in Empresa without any saved plans or an open workspace", () => {
    const state = { ...model(), workspace: null, input: null, validation: null, workspaces: [], canCreate: true };
    expect(markup(state, administrator)).not.toContain('aria-label="TXT da folha"');
    const company = visit(state, administrator, "Empresa");
    expectCatalog(company);
    expect(company).toContain("Turnos cadastrados");
    expect(company).toMatch(/<button(?![^>]*\sdisabled(?:=|\s|>))[^>]*>Consultar itens<\/button>/);
    expect(company).toContain("Escolher ou criar planejamento para editar definições");
  });

  it("passes the saved planning period to the same TXT entry without opening a workspace", () => {
    const state = { ...model(), workspace: null, input: null, validation: null };
    const company = visit(state, administrator, "Empresa");
    expectCatalog(company);
    const txt = company.slice(company.indexOf('aria-label="TXT da folha"'));
    expect(txt).toContain('value="2026-11"');
    expect(txt).not.toContain("Abrir definições deste planejamento");
    expect(state.open).not.toHaveBeenCalled();
  });

  it("does not let a detached save status block the TXT catalog with no open workspace", () => {
    const state = { ...model(), workspace: null, input: null, validation: null, workspaces: [], saveState: "pending" as const };
    const company = visit(state, administrator, "Empresa");
    expectCatalog(company);
    expect(company).toMatch(/<button(?![^>]*\sdisabled(?:=|\s|>))[^>]*>Consultar itens<\/button>/);
    expect(company).toContain("Escolher planejamento para editar definições");
  });

  it("opens the existing definition editor from Empresa without duplicating the catalog", () => {
    const state = model();
    const company = visit(state, administrator, "Empresa");
    expectCatalog(company);
    expect(company).toContain("O cadastro no catálogo exige confirmação explícita");
    const branch = visit(state, administrator, "Abrir definições deste planejamento");
    expect(branch).toMatch(/<section id="escala-area-adjustments"/);
    expect(branch).toContain("Turnos específicos");
    expectCatalog(branch);
  });

  it("disables TXT integration while an open workspace has edits awaiting confirmation", () => {
    const state = { ...model(), dirty: true, saveState: "pending" as const };
    const company = visit(state, administrator, "Empresa");
    expectCatalog(company);
    expect(company).toMatch(/<button[^>]*disabled=""[^>]*>Consultar itens<\/button>/);
  });

  it("opens the team vacation PDF directly under Files with branch PDF permission", () => {
    const state = model();
    if (!state.input || !state.workspace) throw new Error("Planning fixture missing");
    state.input.assignments = [{ employeeId: "synthetic-person", date: "2026-11-17", kind: "OFF" }];
    const access: EscalaClientAccess = { ...previewAccess, branches: previewAccess.branches.map(branch => ({
      ...branch, capabilities: [...branch.capabilities, "export.schedule.pdf"],
    })) };
    markup(state, access);
    ui.effects.forEach(effect => { effect(); });
    markup(state, access);
    click("Arquivos");
    markup(state, access);
    ui.effects.forEach(effect => { effect(); });
    expect(markup(state, access)).toContain("Possíveis datas para iniciar férias");
    expect(markup(state, access)).toContain("Baixar PDF da equipe");
    expect(markup(state, access)).not.toContain("Dias corridos de férias");
    expect(markup({ ...state, dirty: true }, access)).toContain("Seu acesso não permite salvar estas alterações.");
    const editor = { ...access, branches: access.branches.map(branch => ({
      ...branch, capabilities: [...branch.capabilities, "workspace.save" as const],
    })) };
    expect(markup({ ...state, workspace: { ...state.workspace, canEdit: true }, dirty: true }, editor))
      .toContain("Salve as alterações do rascunho antes de gerar o PDF.");
    expect(markup(state, previewAccess)).not.toContain("Possíveis datas para iniciar férias");
  });

  it("keeps the generate action on rest days at the loaded FPRE136 hours", () => {
    const state = model(), { input, workspace } = state;
    if (!input || !workspace) throw new Error("Planning fixture missing");
    const official = { ...input, employees: [{ ...input.employees[0], scheduleMode: "TIMED" as const, weeklyHoursMode: "BRANCH" as const,
      sourceSchedule: { report: "FPRE136" as const, code: "42", description: "Jornada sintética",
        weekday: "07:36-11:30 / 13:30-18:00", saturday: "00:00-00:00 / 00:00-00:00" } }] };
    const admin: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
    const scenario = (value: typeof input, officialFpre136EmployeeIds = ["synthetic-person"]) => markup({
      ...state, canEdit: true, input: value,
      workspace: { ...workspace, input: value, workforce: { needsSync: false, officialFpre136EmployeeIds } },
    }, admin);
    expect(scenario(official, [])).toContain("Gerar escala e horários");
    expect(scenario(official, [])).not.toContain("Horários da Base Global em uso");
    expect(scenario(official)).toContain("Horários da Base Global em uso");
    expect(scenario(changeGenerationMode(official, "HOURS_ONLY"))).not.toContain("Preparar horários da equipe");
    click("Selecionar geração de folgas");
    expect(state.update).toHaveBeenCalledWith(expect.objectContaining({ generationMode: "REST_ONLY" }));
    expect(state.generate).not.toHaveBeenCalled();

    const generateControl = { disabled: false, focus: vi.fn() };
    ui.nodes.set("escala-generate-action", generateControl);
    scenario(changeGenerationMode(official, "REST_ONLY"));
    ui.effects.forEach(effect => { effect(); });
    expect(generateControl.focus).toHaveBeenCalledOnce();
    click("Gerar folgas");
    expect(state.generate).toHaveBeenCalledOnce();
    expect(scenario(changeBranchWeeklyHours(official, 40))).toContain("Gerar escala e horários");
  });

  it("returns the administrator from company administration to the global team without opening a plan", () => {
    const state = { ...model(), workspaces: [], workspace: null, input: null, validation: null, canGenerate: false };
    const admin: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
    const summary = { focus: vi.fn() };
    ui.nodes.set("escala-workforce", { querySelector: vi.fn().mockReturnValue(summary) });
    expect(markup(state, admin)).toMatch(/<details id="escala-workforce" class=/);
    click("Empresa");
    markup(state, admin);
    ui.effects.forEach(effect => { effect(); });
    expect(markup(state, admin)).toMatch(/<details id="escala-workforce" hidden=""/);
    click("Voltar para equipe e horários por filial");
    expect(markup(state, admin)).toMatch(/<details id="escala-workforce" class=/);
    ui.effects.forEach(effect => { effect(); });
    expect(summary.focus).toHaveBeenCalledOnce();
    expect(state.open).not.toHaveBeenCalled();
    expect(markup(state)).not.toContain("Voltar para equipe e horários por filial");
  });

  it("opens and focuses the company import after mounting on the first click", () => {
    const state = model();
    const admin: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
    const select = { focus: vi.fn() };
    const imports = { open: false, querySelector: vi.fn().mockReturnValue(select) };
    ui.nodes.set("escala-area-company", { querySelector: vi.fn().mockReturnValue(imports) });
    expect(markup(state, admin)).not.toContain('id="escala-area-company"');
    ui.effects.forEach(effect => { effect(); });
    markup(state, admin);
    click("Equipe");
    markup(state, admin);
    expect(markup(state, admin)).toContain("Substituir arquivos apenas deste rascunho");
    click("Importar colaboradores · Todas as filiais do arquivo");
    expect(markup(state, admin)).not.toContain('id="escala-area-company"');
    ui.effects.forEach(effect => { effect(); });
    expect(select.focus).not.toHaveBeenCalled();
    expect(markup(state, admin)).toContain('id="escala-area-company"');
    ui.effects.forEach(effect => { effect(); });
    expect(imports.open).toBe(true);
    expect(select.focus).toHaveBeenCalledOnce();
    expect(markup(state)).not.toContain("Importar colaboradores · Todas as filiais do arquivo");
  });

  it.each(["dirty", "switched", "unchanged"] as const)("uses current draft state when a delayed workforce mutation finishes (%s)", async stateWhenFinished => {
    const state = model();
    const administrator: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
    const source = { ...(state.workspace as EscalaWorkspace), canEdit: true };
    markup({ ...state, workspace: source, canEdit: true }, administrator);
    if (!ui.toggleWorkforce) throw new Error("Workforce disclosure unavailable");
    ui.toggleWorkforce({ currentTarget: { open: true } });
    markup({ ...state, workspace: source, canEdit: true }, administrator);
    const completed = ui.workforceChanged;
    if (!completed) throw new Error("Workforce completion callback unavailable");
    let finishPost = () => {};
    const response = new Promise<void>(resolve => { finishPost = resolve; }).then(completed);
    const current = {
      ...state,
      workspace: stateWhenFinished === "switched" ? { ...source, id: "synthetic-other-plan" } : source,
      dirty: stateWhenFinished === "dirty",
      open: vi.fn(),
    };
    markup(current, administrator);
    finishPost();
    await response;
    expect(state.open).not.toHaveBeenCalled();
    if (stateWhenFinished === "unchanged") expect(current.open).toHaveBeenCalledExactlyOnceWith(source.id);
    else expect(current.open).not.toHaveBeenCalled();
  });

  it("identifies the only granted branch when there is no saved planning", () => {
    const state = { ...model(), workspaces: [], workspace: null, input: null, validation: null, canGenerate: false };
    const html = markup(state);
    expect(html).toContain("Filial 08 · Filial sintética");
    expect(html).toContain("Nenhum planejamento disponível nesta filial.");
    expect(html).not.toContain("Carregando planejamentos…");
    expect(html).not.toContain("Não foi possível carregar os planejamentos");
    expect(html).not.toContain("Gerar escala e horários");
    expect(state.open).not.toHaveBeenCalled();
    expect(state.generate).not.toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
  });

  it("keeps loading and failed retrieval distinct for the branch without saved planning", () => {
    const state = { ...model(), workspaces: [], workspace: null, input: null, validation: null, canGenerate: false };
    const loading = markup({ ...state, busy: "Carregando planejamentos…" });
    expect(loading).toContain("Filial 08 · Filial sintética");
    expect(loading).toContain("Carregando planejamentos…");
    expect(loading).not.toContain("Nenhum planejamento disponível nesta filial.");
    const failed = markup({ ...state, error: "Falha sintética de listagem." });
    expect(failed).toContain("Não foi possível carregar os planejamentos.");
    expect(failed).not.toContain("Nenhum planejamento disponível nesta filial.");
    expect(state.open).not.toHaveBeenCalled();
  });

  it("enables preview without SAVE while keeping editing and administrative configuration unavailable", () => {
    const state = model();
    const html = markup(state);
    expect(generationButton(html)).not.toContain('disabled=""');
    expect(html).toContain("Modo definido pela administração");
    expect(html).not.toContain("O que gerar?");
    expect(html).toContain("Você pode gerar uma proposta para conferir");
    expect(html).not.toContain("Alternar dias de 8h e 9h");
    expect(html).not.toContain("Turnos específicos");
    expect(html).not.toContain("Salvar agora");
    expect(state.update).not.toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
    expect(state.applyGenerated).not.toHaveBeenCalled();
    expect(state.publish).not.toHaveBeenCalled();
  });

  it("requires generation permission in the selected branch even when the model is ready", () => {
    const access: EscalaClientAccess = { ...previewAccess, branches: [{ ...previewAccess.branches[0], capabilities: ["workspace.read"] }] };
    expect(generationButton(markup(model(), access))).toContain('disabled=""');
    const otherBranch: EscalaClientAccess = { ...previewAccess, branches: [{ ...previewAccess.branches[0], code: "07" }] };
    expect(markup(model(), otherBranch)).not.toContain("Gerar escala e horários");
  });

  it("keeps the real action disabled when the hook reports an unavailable preview", () => {
    const state = model();
    state.canGenerate = false;
    expect(generationButton(markup(state))).toContain('disabled=""');
    expect(state.generate).not.toHaveBeenCalled();
  });

  it("retains 8h/9h configuration and administrative navigation for the administrator", () => {
    const state = model();
    state.canEdit = true;
    if (!state.workspace) throw new Error("Synthetic workspace missing");
    state.workspace.canEdit = true;
    const admin: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
    const html = markup(state, admin);
    expect(html).toContain("Alternar dias de 8h e 9h");
    expect(html).toContain("05:00");
    expect(html).toContain("Simular jornada de mais de 4h até 6h sem pausa de 15 min");
    expect(html).toMatch(/<button[^>]*>Filial e planejamento<\/button>/);
  });

  it("offers confirmed discard in the current plan after SAVE is lost, with only one plan", () => {
    const state = model(); state.dirty = true; state.canGenerate = false;
    state.discard = vi.fn();
    state.save = vi.fn();
    state.saveAndOpen = vi.fn();
    state.update = vi.fn();
    state.generate = vi.fn();
    state.applyGenerated = vi.fn();
    state.publish = vi.fn();
    if (!state.workspace) throw new Error("Workspace missing");
    state.workspace.canEdit = true; state.canEdit = true;
    let html = markup(state);
    expect(state.workspaces).toHaveLength(1);
    click("#escala-area-generate"); html = markup(state);
    expect(html).toMatch(/<section id="escala-area-generate"/);
    expect(html).toContain("A prévia está bloqueada porque há alterações locais");
    expect(html).not.toContain("Você pode gerar uma proposta para conferir");
    expect(generationButton(html)).toContain('disabled=""');
    expect(html).toContain("Descartar alterações locais");
    expect(html).not.toContain("Confirmar descarte e carregar revisão salva");
    click("#escala-confirm-discard"); html = markup(state);
    expect(state.discard).not.toHaveBeenCalled();
    expect(html).toMatch(/<fieldset id="escala-confirm-discard"[^>]*>\s*<legend[^>]*>Confirmar descarte das alterações locais<\/legend>/);
    expect(html).toContain('aria-expanded="true" aria-controls="escala-confirm-discard"');
    expect(html).toContain("O descarte não salva o rascunho");
    click("Manter alterações locais"); html = markup(state);
    expect(state.discard).not.toHaveBeenCalled();
    expect(html).not.toContain("Confirmar descarte e carregar revisão salva");
    click("#escala-confirm-discard"); markup(state);
    click("Confirmar descarte e carregar revisão salva");
    expect(state.discard).toHaveBeenCalledTimes(1);
    expect(state.save).not.toHaveBeenCalled(); expect(state.saveAndOpen).not.toHaveBeenCalled();
    expect(state.update).not.toHaveBeenCalled(); expect(state.generate).not.toHaveBeenCalled();
    expect(state.applyGenerated).not.toHaveBeenCalled(); expect(state.publish).not.toHaveBeenCalled();
  });

  it.each((["preview", "apply"] as const).flatMap(authority => [
    { label: "simple", detail: "" },
    { label: "retained", detail: "A proposta anterior foi mantida para preservar a cobertura." },
    { label: "expired", detail: "A comparação anterior expirou. Uma nova proposta foi calculada." },
  ].map(item => ({ ...item, authority }))))("shows the $authority completion notice with warnings and $label context", ({ authority, detail }) => {
    const state = model();
    const instruction = authority === "preview"
      ? "Confira a proposta. Para aplicar ou salvar alterações, peça ajuda a uma pessoa autorizada nesta filial."
      : detail ? "Confira antes de aplicar." : "Confira e aplique à escala.";
    state.notice = ["Proposta concluída com avisos.", detail, instruction].filter(Boolean).join(" ");
    const access: EscalaClientAccess = authority === "preview" ? previewAccess
      : { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
    if (authority === "apply") {
      state.canEdit = true;
      if (!state.workspace) throw new Error("Workspace missing");
      state.workspace.canEdit = true;
    }
    const html = markup(state, access);
    const notice = html.match(/<section[^>]*role="status"[^>]*>\s*<p[^>]*>(Proposta concluída com avisos\.[^<]*)<\/p>/)?.[1];
    expect(notice).toBeDefined();
    if (detail) expect(notice).toContain(detail);
    expect(notice).toContain(instruction);
    if (authority === "preview") {
      expect(notice).not.toMatch(/Confira e aplique|antes de aplicar/);
      expect(html).not.toContain(">Aplicar proposta à grade<");
    }
    expect(state.applyGenerated).not.toHaveBeenCalled(); expect(state.save).not.toHaveBeenCalled();
  });

  it("does not reuse discard confirmation after the selected saved revision changes", () => {
    const state = model(); state.dirty = true; state.canGenerate = false;
    markup(state); click("Descartar alterações locais"); markup(state);
    const previousConfirmation = ui.buttons.get("Confirmar descarte e carregar revisão salva")?.onClick;
    if (!state.workspace || !previousConfirmation) throw new Error("Confirmation missing");
    state.workspace = { ...state.workspace, revision: state.workspace.revision + 1 };
    const html = markup(state); previousConfirmation();
    expect(html).not.toContain("Confirmar descarte e carregar revisão salva");
    expect(state.discard).not.toHaveBeenCalled();
  });

  it("does not offer Save and open without effective SAVE permission", () => {
    const state = model(); state.dirty = true; state.canGenerate = false; state.pendingOpen = "synthetic-other-plan";
    if (!state.workspace) throw new Error("Workspace missing");
    state.workspace.canEdit = true; state.canEdit = true;
    state.workspaces.push({ ...state.workspace, id: state.pendingOpen, input: newInput("08", "Filial sintética", "2026-12", 42) });
    const html = markup(state);
    expect(html).not.toContain("Salvar e abrir");
    expect(html).toContain("Descartar alterações e abrir");
    expect(state.saveAndOpen).not.toHaveBeenCalled();
  });

  it("keeps Save and open for an authorized editable plan", () => {
    const state = model(); state.dirty = true; state.canEdit = true; state.pendingOpen = "synthetic-other-plan";
    if (!state.workspace) throw new Error("Workspace missing");
    state.workspace.canEdit = true;
    state.workspaces.push({ ...state.workspace, id: state.pendingOpen, input: newInput("08", "Filial sintética", "2026-12", 42) });
    const admin: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
    const html = markup(state, admin);
    expect(html).toContain("Salvar e abrir"); click("Salvar e abrir");
    expect(state.saveAndOpen).toHaveBeenCalledWith("synthetic-other-plan");
    expect(html).not.toContain("A prévia está bloqueada porque há alterações locais");
  });

  it("moves from the duplicate-period error to opening an existing planning period", () => {
    const state = model();
    state.canCreate = true;
    const focus = vi.fn();
    const scrollIntoView = vi.fn();
    const frame = vi.fn();
    ui.nodes.set("escala-plan-picker", { querySelector: () => ({ focus }), scrollIntoView });
    vi.stubGlobal("requestAnimationFrame", frame);
    try {
      markup(state, administrator);
      ui.effects.forEach(effect => { effect(); });
      click("Trocar planejamento");
      markup(state, administrator);
      click("Criar planejamento");
      state.problem = { message: "Esse período já existe.", explanation: "Abra a versão salva.", tone: "error",
        action: "select-plan", actionLabel: "Selecionar planejamento existente" };
      expect(markup(state, administrator)).toContain("Iniciar planejamento");
      click("Selecionar planejamento existente");
      const recovered = markup(state, administrator);
      expect(recovered).not.toContain("Iniciar planejamento");
      expect(recovered).toContain("Selecionar planejamento por filial, ano e mês");
      frame.mock.calls[0]?.[0]();
      expect(scrollIntoView).toHaveBeenCalled();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps the short-pause simulation shortcut administrative and distinct from the block limit", () => {
    const html = markup(model());
    expect(html).not.toContain("Simular jornada de mais de 4h até 6h sem pausa de 15 min");
    expect(ui.buttons.has("Simular jornada de mais de 4h até 6h sem pausa de 15 min")).toBe(false);
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => { vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1"); });
