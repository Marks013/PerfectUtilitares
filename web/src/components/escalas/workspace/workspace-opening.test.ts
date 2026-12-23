import type { EscalaAssignment, EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { describe, expect, it, vi } from "vitest";
import { GenerationOperation } from "./generation-operation";
import { newEmployee, newInput } from "./workspace-model";
import { EscalaRequestError } from "./workspace-feedback-model";
import { prepareOpenedPlanning, previewSavedPlanning } from "./workspace-opening";

const date = "2027-01-01";
const holiday = { employeeId: "missing", date, kind: "HOLIDAY" } satisfies EscalaAssignment;

function draft(): EscalaWorkspace {
  const input = newInput("16", "Multi Atacado", "2027-01", 42);
  const shiftId = input.shifts[0].id;
  const employee = (id: string, registration: string) => ({
    ...newEmployee(42, shiftId),
    id,
    registration,
    name: "Pessoa sintética",
    activeFrom: "2026-12-01",
    sector: "Caixa",
    role: "Operador",
  });
  input.employees = [employee("missing", "01"), employee("rest", "02"), employee("absent", "03"), employee("working", "04")];
  input.policy = { ...input.policy, holidayDates: [date, "2027-01-06"], closedDates: [date], paidHolidayDates: [date] };
  input.assignments = [
    { employeeId: "rest", date, kind: "OFF", locked: true },
    { employeeId: "absent", date, kind: "ABSENCE", absenceSource: "MANUAL" },
    { employeeId: "working", date, kind: "WORK", shiftId, locked: true },
  ];
  input.needsRegeneration = true;
  return {
    id: "plan-16",
    revision: 1,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-10T23:00:00.000Z",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

function confirmed(workspace: EscalaWorkspace): EscalaWorkspace {
  return { ...workspace, revision: workspace.revision + 1, input: { ...workspace.input, assignments: [...workspace.input.assignments, holiday] } };
}

function harness() {
  const controller = new AbortController();
  const post = vi.fn<(body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>>();
  const options = {
    signal: controller.signal,
    isCurrent: vi.fn(() => true),
    canFill: vi.fn<(_workspace: EscalaWorkspace) => boolean>(() => true),
    canGenerate: vi.fn<(_workspace: EscalaWorkspace) => boolean>(() => true),
    post: async <T>(body: Record<string, unknown>, signal: AbortSignal): Promise<T> => (await post(body, signal)) as T,
    onFilling: vi.fn(),
    onSaved: vi.fn<(saved: EscalaWorkspace) => void>(),
    onPreview: vi.fn<(_workspace: EscalaWorkspace) => Promise<void>>(async () => {}),
    setNotice: vi.fn(),
  };
  return { controller, post, options };
}

describe("preparação automática ao abrir o planejamento", () => {
  it("shows the saved creation conflict without running a second automatic proposal", async () => {
    const conflict = {
      code: "WEEKLY_CONTINUITY",
      employeeId: "missing",
      date: "2027-01-02",
      target: "roster" as const,
      message: "Pessoa de teste · Semana de 27/12/2026 a 02/01/2027.",
    };
    const saved = {
      ...confirmed(draft()),
      monthlyInheritance: {
        sourceMonth: "2026-12",
        sourceStatus: "PUBLISHED",
        clocks: 1,
        fixedRest: 0,
        restPreferences: 0,
        status: "REVIEW",
        continuityConflicts: [conflict],
      },
    };
    const { post, options } = harness();
    const onContinuityProblem = vi.fn();
    expect(await prepareOpenedPlanning(saved, { ...options, onContinuityProblem })).toBe(true);
    expect(onContinuityProblem).toHaveBeenCalledWith(expect.objectContaining({ tone: "warning", conflicts: [conflict] }));
    expect(post).not.toHaveBeenCalled();
    expect(options.onPreview).not.toHaveBeenCalled();
  });

  it("preenche apenas as lacunas em feriados fechados e aguarda confirmação antes da prévia", async () => {
    const workspace = draft(),
      original = structuredClone(workspace);
    const { post, options } = harness();
    let confirm!: (value: unknown) => void;
    post.mockReturnValueOnce(
      new Promise(resolve => {
        confirm = resolve;
      }),
    );

    const opening = prepareOpenedPlanning(workspace, options);
    expect(post).toHaveBeenCalledExactlyOnceWith(
      {
        action: "SAVE",
        id: workspace.id,
        expectedRevision: 1,
        input: { ...workspace.input, assignments: [...workspace.input.assignments, holiday] },
      },
      expect.any(AbortSignal),
    );
    expect(options.onFilling).toHaveBeenCalledOnce();
    expect(options.onSaved).not.toHaveBeenCalled();
    expect(options.onPreview).not.toHaveBeenCalled();

    const saved = confirmed(workspace);
    confirm(saved);
    expect(await opening).toBe(true);
    expect(options.onSaved).toHaveBeenCalledExactlyOnceWith(saved);
    expect(options.onPreview).toHaveBeenCalledExactlyOnceWith(saved);
    expect(options.onSaved.mock.invocationCallOrder[0]).toBeLessThan(options.onPreview.mock.invocationCallOrder[0]);
    expect(post).toHaveBeenCalledOnce(); // A proposta não é aplicada nesta sequência.
    expect(workspace).toEqual(original);
  });

  it("gera a prévia da revisão existente sem salvar quando os feriados já foram preenchidos", async () => {
    const saved = confirmed(draft());
    const { post, options } = harness();
    expect(await prepareOpenedPlanning(saved, options)).toBe(true);
    expect(post).not.toHaveBeenCalled();
    expect(options.onPreview).toHaveBeenCalledExactlyOnceWith(saved);
  });

  it("leva a revisão confirmada até START_GENERATION e GENERATE sem aplicar a proposta", async () => {
    const workspace = draft(),
      saved = confirmed(workspace);
    const { post, options } = harness();
    const accept = vi.fn();
    const proposal = {
      result: { status: "FEASIBLE", assignments: [], message: "Sintético", wallTimeSeconds: 0 },
      proposalInput: saved.input,
      validation: saved.validation,
    };
    post.mockResolvedValueOnce(saved).mockResolvedValueOnce({ operationId: "solve", state: "CREATED" }).mockResolvedValueOnce(proposal);
    options.onPreview.mockImplementation(async current =>
      previewSavedPlanning({
        saved: current,
        signal: options.signal,
        isCurrent: options.isCurrent,
        sameContext: value => value.workspaceId === saved.id && value.revision === saved.revision,
        post: options.post,
        operation: new GenerationOperation(options.post),
        onSolving: vi.fn(),
        onCandidate: accept,
        onProblem: vi.fn(),
      }),
    );
    expect(await prepareOpenedPlanning(workspace, options)).toBe(true);
    expect(post.mock.calls.map(([request]) => [request.action, request.expectedRevision])).toEqual([
      ["SAVE", 1],
      ["START_GENERATION", 2],
      ["GENERATE", 2],
    ]);
    expect(accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: 2, proposal }), false);
  });

  it("abre sem gravar quando não há prévia a gerar, mesmo com feriado fechado sem marcação", async () => {
    const workspace = draft();
    workspace.input.needsRegeneration = false;
    const { post, options } = harness();
    expect(await prepareOpenedPlanning(workspace, options)).toBe(true);
    expect(post).not.toHaveBeenCalled();
    expect(options.onSaved).not.toHaveBeenCalled();
    expect(options.setNotice).toHaveBeenCalledWith(expect.stringContaining("próxima alteração"));
  });

  it("não gera novamente se a revisão não precisa de nova proposta", async () => {
    const saved = confirmed(draft());
    saved.input.needsRegeneration = false;
    const { post, options } = harness();
    expect(await prepareOpenedPlanning(saved, options)).toBe(false);
    expect(post).not.toHaveBeenCalled();
    expect(options.onPreview).not.toHaveBeenCalled();
  });

  it.each(["revisão", "identidade", "feriado ausente", "folga modificada"] as const)("não usa confirmação divergente: %s", async kind => {
    const workspace = draft(),
      saved = confirmed(workspace);
    const { post, options } = harness();
    if (kind === "revisão") saved.revision = workspace.revision;
    else if (kind === "identidade") saved.id = "outro-planejamento";
    else if (kind === "feriado ausente") saved.input.assignments = workspace.input.assignments;
    else saved.input.assignments[0] = { ...saved.input.assignments[0], locked: false };
    post.mockResolvedValueOnce(saved);
    await expect(prepareOpenedPlanning(workspace, options)).rejects.toMatchObject({ code: "ESCALA_SAVE_UNCERTAIN" });
    expect(options.onSaved).not.toHaveBeenCalled();
    expect(options.onPreview).not.toHaveBeenCalled();
  });

  it("não gera prévia se o servidor rejeitar o salvamento da revisão", async () => {
    const { post, options } = harness();
    const conflict = new Error("A revisão mudou");
    post.mockRejectedValueOnce(conflict);
    await expect(prepareOpenedPlanning(draft(), options)).rejects.toBe(conflict);
    expect(options.onSaved).not.toHaveBeenCalled();
    expect(options.onPreview).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
  });

  it("não gera prévia se a resposta do salvamento não confirmar um rascunho válido", async () => {
    const { post, options } = harness();
    post.mockResolvedValueOnce({ revision: 2 });
    await expect(prepareOpenedPlanning(draft(), options)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(options.onSaved).not.toHaveBeenCalled();
    expect(options.onPreview).not.toHaveBeenCalled();
  });

  it.each(["publicada", "somente leitura", "equipe desatualizada", "abortada"] as const)("não inicia ações na abertura %s", async kind => {
    const workspace = draft();
    const { post, options, controller } = harness();
    if (kind === "publicada") workspace.status = "PUBLISHED";
    else if (kind === "somente leitura") workspace.canEdit = false;
    else if (kind === "equipe desatualizada") workspace.workforce = { needsSync: true };
    else controller.abort();
    expect(await prepareOpenedPlanning(workspace, options)).toBe(false);
    expect(post).not.toHaveBeenCalled();
    expect(options.onPreview).not.toHaveBeenCalled();
  });

  it("não abre a prévia se não puder primeiro completar os feriados", async () => {
    const { post, options } = harness();
    options.canFill.mockReturnValue(false);
    expect(await prepareOpenedPlanning(draft(), options)).toBe(true);
    expect(post).not.toHaveBeenCalled();
    expect(options.onPreview).not.toHaveBeenCalled();
    expect(options.setNotice).toHaveBeenCalledOnce();
  });

  it("reconfere permissão de gerar depois do salvamento e conserva a revisão confirmada", async () => {
    const workspace = draft();
    const { post, options } = harness();
    options.canGenerate.mockImplementation(saved => saved.revision === workspace.revision);
    post.mockResolvedValueOnce(confirmed(workspace));
    expect(await prepareOpenedPlanning(workspace, options)).toBe(true);
    expect(options.onSaved).toHaveBeenCalledOnce();
    expect(options.canGenerate).toHaveBeenCalledWith(expect.objectContaining({ revision: 2 }));
    expect(options.onPreview).not.toHaveBeenCalled();
  });

  it.each(["abortada", "substituída"] as const)("ignora a confirmação que chega após uma abertura %s", async kind => {
    const workspace = draft();
    const { post, options, controller } = harness();
    post.mockImplementationOnce(async ({ input }) => {
      if (kind === "abortada") controller.abort();
      else options.isCurrent.mockReturnValue(false);
      return { ...confirmed(workspace), input: input as EscalaInput };
    });
    expect(await prepareOpenedPlanning(workspace, options)).toBe(true);
    expect(options.onSaved).not.toHaveBeenCalled();
    expect(options.onPreview).not.toHaveBeenCalled();
  });
});

describe("prévia automática de folgas quando falta o horário de uma pessoa", () => {
  const clock = { employeeId: "working", registration: "2714", requiredMinutes: [504], availableMinutes: [480], fixedWeekend: false };
  function preview(automatic: boolean) {
    const saved = confirmed(draft());
    const { post, options } = harness();
    post.mockRejectedValue(new EscalaRequestError("ESCALA_REST_ONLY_CLOCK_REQUIRED", 422, "x", undefined, undefined, clock));
    const onProblem = vi.fn(),
      onCandidate = vi.fn();
    const run = previewSavedPlanning({
      saved,
      signal: options.signal,
      isCurrent: options.isCurrent,
      sameContext: value => value.workspaceId === saved.id && value.revision === saved.revision,
      post: options.post,
      operation: new GenerationOperation(options.post),
      onSolving: vi.fn(),
      onCandidate,
      onProblem,
      automatic,
    });
    return { run, onProblem, onCandidate };
  }

  it("na abertura automática vira aviso da matrícula e não derruba a abertura", async () => {
    const { run, onProblem, onCandidate } = preview(true);
    await expect(run).resolves.toBeUndefined();
    expect(onCandidate).not.toHaveBeenCalled();
    expect(onProblem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ diagnostic: expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED", restOnlyClock: clock }) }),
    );
  });

  it("ao gerar de propósito o erro continua sendo lançado", async () => {
    const { run, onProblem } = preview(false);
    await expect(run).rejects.toMatchObject({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" });
    expect(onProblem).not.toHaveBeenCalled();
  });
});
