import { renderAsAdministrator as renderToStaticMarkup, renderWithQueries as renderMarkup } from "../access-test-support";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access/access-contracts";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { EscalaAccessProvider } from "../access-context";
import { EscalasWorkspace } from "../escalas-workspace";
import { useEscalasWorkspace } from "./use-escalas-workspace";
import { newEmployee, newInput } from "./workspace-model";

vi.mock("./use-escalas-workspace", () => ({ useEscalasWorkspace: vi.fn() }));

function state(workspace: EscalaWorkspace | null = null) {
  const action = vi.fn();
  return {
    workforcePreview: null,
    previewWorkforceUpdate: action,
    previewAbsencesUpdate: action,
    keepWorkforceDraft: action,
    applyWorkforceUpdate: action,
    dismissWorkforceUpdate: action,
    workforcePending: null,
    dismissWorkforcePending: action,
    saveState: "saved" as const,
    conflict: null,
    compareLatest: action,
    acceptServerRevision: action,
    rebaseDraft: action,
    closeConflict: action,
    localBackup: true,
    saveAndOpen: action,
    indexFailed: false,
    retryIndex: action,
    deferredRecovery: false,
    isCurrentRevision: () => true,
    recovery: null,
    recoverDraft: action,
    ignoreRecovery: action,
    flushDraft: vi.fn(async () => workspace),
    workspaces: workspace ? [workspace] : [],
    canCreate: true,
    workspace,
    input: workspace?.input ?? null,
    validation: workspace?.validation ?? null,
    dirty: false,
    outdated: false,
    busy: "",
    error: "",
    problem: null,
    notice: "",
    generated: null,
    pendingOpen: null,
    setPendingOpen: action,
    update: action,
    open: action,
    create: action,
    createApproved: action,
    createMonth: action,
    addEmployee: vi.fn(async () => false),
    removeEmployee: vi.fn(async () => false),
    changeAbsence: vi.fn(async () => false),
    acceptShiftSwap: vi.fn(() => false),
    acceptWorkbookImport: vi.fn(() => false),
    acceptHolidayUpdate: vi.fn(() => false),
    replaceImport: vi.fn(async () => null),
    rebaseApproved: action,
    restoreRevision: action,
    changeClosedHolidayRest: action,
    changeStandingHolidayRest: action,
    changeStandingHolidayRestAll: action,
    upgradeCalendar: action,
    save: action,
    validate: action,
    generate: action,
    canGenerate: Boolean(workspace?.canEdit),
    generationBlockedReason: null,
    readOnlyDraft: false,
    applyGenerated: action,
    undoRoster: vi.fn(async () => false),
    publish: action,
    discard: action,
    deleteWorkspace: action,
    resetKey: 0,
    cancellable: false,
    cancelLabel: "Cancelar análise",
    cancelAnalysis: action,
    dismissProposals: action,
    canEdit: Boolean(workspace?.canEdit),
  } satisfies ReturnType<typeof useEscalasWorkspace>;
}

function plan(): EscalaWorkspace {
  return {
    id: "guided",
    revision: 1,
    status: "DRAFT",
    input: newInput("07", "Hiper", "2026-11", 42),
    validation: { valid: true, readyToPublish: false, minimumCoverageMargin: 0, summaries: [], issues: [] },
    canEdit: true,
    canPublish: true,
    updatedAt: "2026-10-30T00:00:00Z",
  } satisfies EscalaWorkspace;
}

describe("guided scheduling workspace", () => {
  beforeEach(() => vi.mocked(useEscalasWorkspace).mockReturnValue(state()));

  it("confirms navigation inside the period picker and identifies the selected revision", () => {
    const workspace = plan();
    const destination = { ...workspace, id: "destination", revision: 3, input: newInput("06", "BIG", "2027-01", 42) };
    vi.mocked(useEscalasWorkspace).mockReturnValue({
      ...state(workspace),
      workspaces: [workspace, destination],
      dirty: true,
      pendingOpen: destination.id,
    });
    const html = renderToStaticMarkup(<EscalasWorkspace />);
    const picker = html.indexOf('id="escala-plan-picker"');
    const confirmation = html.indexOf("Confirme a troca de planejamento");
    expect(picker).toBeGreaterThan(-1);
    expect(confirmation).toBeGreaterThan(picker);
    expect(confirmation).toBeLessThan(html.indexOf('aria-label="Etapas do planejamento"'));
    expect(html).toContain("Filial 06 · BIG · Janeiro de 2027 · revisão 3");
    expect(html).toContain("Há alterações ainda não salvas.");
    expect(html).toContain("Salvar e abrir");
  });

  it("lets a scoped operator cancel a pending switch even if the destination is now outside their access", () => {
    const workspace = plan();
    const destination = { ...workspace, id: "destination", input: newInput("06", "Filial restrita", "2027-01", 42) };
    vi.mocked(useEscalasWorkspace).mockReturnValue({
      ...state(workspace),
      workspaces: [workspace, destination],
      dirty: true,
      pendingOpen: destination.id,
    });
    const access: EscalaClientAccess = {
      channel: "USERNAME",
      administrator: false,
      allBranches: false,
      roleLabel: "Operador",
      branches: [{ code: "07", label: "Hiper", capabilities: ["workspace.read", "workspace.save"] }],
    };
    const html = renderMarkup(
      <EscalaAccessProvider value={access}>
        <EscalasWorkspace />
      </EscalaAccessProvider>,
    );
    expect(html).toContain("O planejamento escolhido não está mais disponível para este acesso.");
    expect(html).toContain("Permanecer neste planejamento");
    expect(html).not.toMatch(/Filial restrita|Salvar e abrir|Descartar alterações e abrir/);
  });

  it("offers a direct personnel record from Team only inside an editable branch with both grants", () => {
    const workspace = plan();
    workspace.workforce = { needsSync: false };
    workspace.input.employees = [
      {
        ...newEmployee(42, workspace.input.shifts[0].id),
        id: "team-person",
        registration: "0007",
        name: "Pessoa da Equipe",
      },
    ];
    const access: EscalaClientAccess = {
      channel: "USERNAME",
      administrator: false,
      allBranches: false,
      roleLabel: "Operador",
      branches: [{ code: "07", label: "Hiper", capabilities: ["workspace.read", "workspace.save", "employee.manage"] }],
    };
    const render = (value: EscalaClientAccess) =>
      renderMarkup(
        <EscalaAccessProvider value={value}>
          <EscalasWorkspace />
        </EscalaAccessProvider>,
      );
    const button = /<button(?![^>]*disabled)[^>]*aria-haspopup="dialog"[^>]*>Editar<span[^>]*> cadastro de Pessoa da Equipe/;
    vi.mocked(useEscalasWorkspace).mockReturnValue(state(workspace));
    expect(renderToStaticMarkup(<EscalasWorkspace />)).toMatch(button);
    expect(render(access)).toMatch(button);
    const denied: EscalaClientAccess["branches"] = [
      { ...access.branches[0], capabilities: ["workspace.read", "workspace.save"] },
      { ...access.branches[0], capabilities: ["workspace.read", "employee.manage"] },
      { ...access.branches[0], code: "08" },
    ];
    for (const grant of denied) expect(render({ ...access, branches: [grant] })).not.toMatch(button);

    vi.mocked(useEscalasWorkspace).mockReturnValue(state({ ...workspace, status: "PUBLISHED", canEdit: false }));
    expect(render(access)).not.toMatch(button);
  });

  it("shows a workforce update confirmation only for a saved draft with an authorized preview", () => {
    const workspace = plan();
    workspace.workforce = { needsSync: true };
    const model = state(workspace);
    vi.mocked(useEscalasWorkspace).mockReturnValue(model);
    const before = renderToStaticMarkup(<EscalasWorkspace />);
    expect(before).toContain("Atualizar somente o necessário");
    expect(before).not.toContain("Atualizar equipe do rascunho");
    expect(before).not.toContain("Aplicar atualização");
    vi.mocked(useEscalasWorkspace).mockReturnValue({
      ...model,
      workforcePreview: {
        proof: "review-proof",
        target: { id: workspace.id, revision: workspace.revision },
        addedEmployees: 1,
        removedEmployees: 2,
        updatedEmployees: 3,
        addedAbsences: 2,
        removedAbsences: 1,
        changedDays: 5,
        pendingDays: 0,
      },
    });
    const review = renderToStaticMarkup(<EscalasWorkspace />);
    expect(review).toContain("Aplicar atualização");
    expect(review).toContain("5 mudanças e 0 novas pendências");
    expect(review).not.toContain("review-proof");
    const access: EscalaClientAccess = {
      channel: "USERNAME",
      roleLabel: "Consulta",
      administrator: false,
      allBranches: false,
      branches: [{ code: workspace.input.branchCode, label: "Filial", capabilities: ["workspace.read"] }],
    };
    const readOnly = renderMarkup(
      <EscalaAccessProvider value={access}>
        <EscalasWorkspace />
      </EscalaAccessProvider>,
    );
    expect(readOnly).not.toContain("Atualizar somente o necessário");
    expect(readOnly).not.toContain("Aplicar atualização");
  });

  it("explains the active convention and offers an explicit copy only for editable legacy plans", () => {
    const workspace = plan();
    vi.mocked(useEscalasWorkspace).mockReturnValue(state(workspace));
    let html = renderToStaticMarkup(<EscalasWorkspace />);
    expect(html).toContain("domingo a sábado. O domingo inicia uma nova semana.");
    expect(html).not.toContain("Usar semana de domingo a sábado");
    workspace.input.planningWeekStartsOn = "MONDAY";
    workspace.input.startDate = "2026-10-26";
    workspace.input.endDate = "2026-12-06";
    vi.mocked(useEscalasWorkspace).mockReturnValue(state(workspace));
    html = renderToStaticMarkup(<EscalasWorkspace />);
    expect(html).toContain("segunda a domingo (planejamento anterior).");
    expect(html).toContain("Criar rascunho só deste mês");
    expect(html).toContain("A escala original, os afastamentos e os bloqueios serão preservados.");
    workspace.canEdit = false;
    vi.mocked(useEscalasWorkspace).mockReturnValue(state(workspace));
    expect(renderToStaticMarkup(<EscalasWorkspace />)).not.toContain("Criar rascunho só deste mês");
  });

  it("directs an operator to approved employee registration and hides administrative actions", () => {
    const workspace = { ...plan(), approvedPolicyVersionId: "approved" } satisfies EscalaWorkspace & Partial<EscalaWorkspaceAccessMetadata>;
    workspace.input.planningWeekStartsOn = "MONDAY";
    vi.mocked(useEscalasWorkspace).mockReturnValue(state(workspace));
    const access: EscalaClientAccess = {
      channel: "USERNAME",
      roleLabel: "Operador",
      administrator: false,
      allBranches: false,
      branches: [{ code: "07", label: "Hiper", capabilities: ["workspace.read", "workspace.save", "workspace.create", "employee.manage"] }],
    };
    const html = renderMarkup(
      <EscalaAccessProvider value={access}>
        <EscalasWorkspace />
      </EscalaAccessProvider>,
    );
    expect(html).toContain("Cadastre os colaboradores usando um modelo aprovado.");
    expect(html).toContain(">Conferir equipe</button>");
    expect(html).not.toContain(">Abrir Base Global</a>");
    expect(html).not.toContain("Importar equipe");
    expect(html).not.toContain("Usar semana de domingo a sábado");
  });

  it("offers shift assignment independently of employee editing, for eligible people only", () => {
    const workspace = plan();
    const timed = newEmployee(42, workspace.input.shifts[0].id);
    workspace.input.employees = [
      { ...timed, id: "timed", name: "Pessoa com turno" },
      { ...timed, id: "untimed", name: "Pessoa sem turno", scheduleMode: "UNTIMED", shiftIds: [] },
    ];
    vi.mocked(useEscalasWorkspace).mockReturnValue(state(workspace));
    const access: EscalaClientAccess = {
      channel: "USERNAME",
      roleLabel: "Operador",
      administrator: false,
      allBranches: false,
      branches: [{ code: "07", label: "Hiper", capabilities: ["workspace.read", "workspace.save", "shift.manage"] }],
    };
    const html = renderMarkup(
      <EscalaAccessProvider value={access}>
        <EscalasWorkspace />
      </EscalaAccessProvider>,
    );
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*aria-label="Alterar horário de Pessoa com turno/);
    expect(html.match(/aria-label="Alterar horário de /g)).toHaveLength(1);
  });

  it("starts with an open creation form and does not ask for advanced rules", () => {
    const html = renderToStaticMarkup(<EscalasWorkspace />);
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Criar planejamento<\/button>/);
    expect(html).toContain("Código da filial");
    expect(html).toMatch(/<fieldset[^>]*><legend class="sr-only">Período do planejamento<\/legend>/);
    expect(html).not.toContain("Premissas da simulação");
    expect(html).not.toContain("Conteúdo do PDF e XLSX");
  });

  it("guides import first, keeps generation in its own step and leaves exports out of an empty plan", () => {
    vi.mocked(useEscalasWorkspace).mockReturnValue(state(plan()));
    const html = renderToStaticMarkup(<EscalasWorkspace />);
    const navigation = html.slice(html.indexOf('aria-label="Etapas do planejamento"'), html.indexOf("</nav>"));
    expect([...navigation.matchAll(/<button[^>]+>([^<]+)<\/button>/g)].map(match => match[1])).toEqual([
      "Equipe",
      "Montar escala",
      "Grade",
      "Conferência",
      "Arquivos",
      "Ajustes desta escala",
    ]);
    const controlledPanels = [...navigation.matchAll(/aria-controls="([^"]+)"/g)].map(match => match[1]);
    expect(controlledPanels).toEqual(["escala-area-team", "escala-area-generate"]);
    for (const panel of controlledPanels) expect(html).toContain(`id="${panel}"`);
    expect(navigation).toContain('aria-current="step"');
    expect(html).toMatch(/<section hidden="" inert="" id="escala-area-generate"/);
    expect(html).toMatch(/<a[^>]*href="\/admin\/escalas"[^>]*>Abrir Base Global<\/a>/);
    expect(html).not.toContain(">Conferir equipe</button>");
    expect(html).not.toContain('aria-label="Relatórios opcionais"');
    expect(html).not.toContain("Relatórios operacionais (opcional)");
    expect(html).not.toContain("Conteúdo do PDF e XLSX");
    expect(html).not.toMatch(/aria-label="Arquivo (?:PDF|XLSX)/);
    expect(html).toContain("Arquivo de equipe CSV ou XLSX");
    expect(html).toMatch(/<input(?=[^>]*type="file")(?=[^>]*accept="\.csv,\.xlsx")[^>]*>/);
  });

  it("offers the next guided action for an imported team without requiring manual rules", () => {
    const workspace = plan();
    workspace.input.employees = [{ ...newEmployee(42, workspace.input.shifts[0].id), id: "person", registration: "001", name: "Pessoa" }];
    const model = state(workspace);
    vi.mocked(useEscalasWorkspace).mockReturnValue(model);
    const html = renderToStaticMarkup(<EscalasWorkspace />);
    expect(html).not.toContain("Selecione a filial e o mês para planejar.");
    expect(html).toMatch(/1 colaborador(?:es)? incluído(?:s)?/);
    expect(html).toContain("Continuar para montar escala");
    expect(html).toContain("Confira os dados antes de montar a escala.");
    expect(html).toContain("08:24");
    expect(html).toContain("Fechamento da loja");
    expect(html).toMatch(/<input(?=[^>]*type="time")(?=[^>]*value="20:00")[^>]*>/);
    expect(html).toContain("Equilibrar os dois períodos de trabalho em até 05:00 cada");
    expect(html).toContain("Simular jornada de mais de 4h até 6h sem pausa de 15 min");
    expect(model.generate).not.toHaveBeenCalled();
    expect(model.update).not.toHaveBeenCalled();
  });
  it("offers branch generation settings and reports without exposing administrative rules or team imports", () => {
    const workspace = plan();
    workspace.input.employees = [{ ...newEmployee(42, workspace.input.shifts[0].id), id: "branch-person", registration: "002", name: "Pessoa da filial" }];
    const model = state(workspace);
    vi.mocked(useEscalasWorkspace).mockReturnValue(model);
    const access: EscalaClientAccess = {
      channel: "USERNAME",
      roleLabel: "Operador",
      administrator: false,
      allBranches: false,
      branches: [{ code: "07", label: "Hiper", capabilities: ["workspace.read", "workspace.save", "schedule.generate", "schedule.apply", "employee.manage"] }],
    };

    const html = renderMarkup(
      <EscalaAccessProvider value={access}>
        <EscalasWorkspace />
      </EscalaAccessProvider>,
    );

    expect(html).toContain("Continuar para montar escala");
    expect(html).toMatch(/<button(?![^>]*\sdisabled(?:=|\s|>))[^>]*>Gerar escala e horários<\/button>/);
    expect(html).not.toContain("Modo definido pela administração");
    expect(html).toContain("Jornada semanal");
    expect(html).toContain("O que gerar?");
    expect(html).toContain("Fechamento da loja");
    expect(html).toContain("Alternar dias de 8h e 9h");
    expect(html).toContain("Base de pessoal da filial 07");
    expect(html).not.toContain("Importar ou atualizar arquivos da equipe");
    expect(html).not.toContain("Equilibrar os dois períodos de trabalho em até 05:00 cada");
    expect(html).not.toContain("Simular jornada de mais de 4h até 6h sem pausa de 15 min");
    expect(html).not.toContain('aria-label="Relatórios opcionais"');
    expect(model.generate).not.toHaveBeenCalled();
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
