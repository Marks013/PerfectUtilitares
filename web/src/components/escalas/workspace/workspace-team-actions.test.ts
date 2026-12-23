import { describe, expect, it, vi } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { operationalCommand } from "./operational-client";
import { workspaceTeamActions } from "./workspace-team-actions";

vi.mock("./operational-client", () => ({ operationalCommand: vi.fn() }));

const target = { id: "plan", revision: 4 };
const result = { ...target, revision: 5 } as EscalaWorkspace;
const range = { employeeId: "person", startDate: "2026-12-01", endDate: "2026-12-03" };

function setup(canChangeTeam = false, canCreate = false) {
  const signal = new AbortController().signal;
  let current: typeof target | null = target;
  const flushDraft = vi.fn();
  const acceptWorkspace = vi.fn();
  const acceptOpenedWorkspace = vi.fn(async () => false);
  const setNotice = vi.fn();
  const shiftTarget = vi.fn<() => EscalaWorkspace | null>(() => null);
  const run = vi.fn<Parameters<typeof workspaceTeamActions>[0]["run"]>(async (_label, operation) => {
    await operation(signal, () => true);
  });
  const actions = workspaceTeamActions({
    workspaceId: target.id,
    canCreate,
    canChangeTeam,
    absenceTarget: () => current,
    shiftTarget,
    flushDraft,
    acceptWorkspace,
    acceptOpenedWorkspace,
    setNotice,
    run,
  });
  return {
    ...actions,
    signal,
    flushDraft,
    acceptWorkspace,
    acceptOpenedWorkspace,
    setNotice,
    run,
    shiftTarget,
    setCurrent: (value: typeof target | null) => {
      current = value;
    },
  };
}

it("adota a revisão da troca da Matriz imediatamente e recusa uma resposta após mudar de planejamento", () => {
  const state = setup();
  const input = { branchCode: "01" } as EscalaWorkspace["input"];
  const before = { ...result, ...target, input };
  const saved = { ...result, input, status: "DRAFT" as const };
  state.shiftTarget.mockReturnValue({ ...before, id: "other" });
  expect(state.acceptShiftSwap(before, saved)).toBe(false);
  expect(state.acceptWorkspace).not.toHaveBeenCalled();

  state.shiftTarget.mockReturnValue(before);
  expect(state.acceptShiftSwap(before, saved)).toBe(true);
  expect(state.acceptWorkspace).toHaveBeenCalledExactlyOnceWith(saved);
  expect(state.run).not.toHaveBeenCalled();
});

it("adota a revisão do XLSX já recebida sem repetir GET nem sobrescrever outra seleção", () => {
  const state = setup();
  const input = { branchCode: "02", startDate: "2026-12-01", endDate: "2026-12-31" } as EscalaWorkspace["input"];
  const before = { ...result, ...target, input, status: "DRAFT" as const };
  const saved = { ...before, revision: 5 };
  state.shiftTarget.mockReturnValue(before);
  expect(state.acceptWorkbookImport(before, { ...saved, input: { ...input, endDate: "2027-01-31" } })).toBe(false);
  expect(state.acceptWorkbookImport(before, saved)).toBe(true);
  expect(state.acceptWorkspace).toHaveBeenCalledExactlyOnceWith(saved);
  expect(state.acceptOpenedWorkspace).not.toHaveBeenCalled();
  expect(state.run).not.toHaveBeenCalled();
  state.shiftTarget.mockReturnValue(saved);
  expect(state.acceptWorkbookImport(before, saved)).toBe(false);
});

it("adota apenas a nova revisão do mesmo rascunho após atualizar feriados", () => {
  const state = setup();
  const input = { branchCode: "02", startDate: "2027-01-01", endDate: "2027-01-31" } as EscalaWorkspace["input"];
  const before = { ...target, input, status: "DRAFT" as const } as EscalaWorkspace;
  const saved = { ...before, revision: before.revision + 1 };
  expect(state.acceptHolidayUpdate(before, saved)).toBe(false);
  state.shiftTarget.mockReturnValue(before);
  expect(state.acceptHolidayUpdate(before, { ...saved, status: "PUBLISHED" })).toBe(false);
  expect(state.acceptHolidayUpdate(before, { ...saved, input: { ...input, branchCode: "01" } })).toBe(false);
  expect(state.acceptHolidayUpdate(before, saved)).toBe(true);
  expect(state.acceptWorkspace).toHaveBeenCalledExactlyOnceWith(saved);
  expect(state.setNotice).toHaveBeenCalledExactlyOnceWith("Feriados atualizados na revisão 5. As outras datas foram preservadas.");
  expect(state.acceptOpenedWorkspace).not.toHaveBeenCalled();
});

describe("monthly draft creation feedback", () => {
  const inheritance = { clocks: 93, fixedRest: 25, restPreferences: 57, sourceMonth: "2026-12", sourceStatus: "PUBLISHED" } as const;
  const ready = { ...inheritance, status: "READY" } as const;

  it("sends the selected payroll period and its approval to monthly creation", async () => {
    const state = setup(false, true);
    vi.mocked(operationalCommand).mockResolvedValueOnce(result);
    state.createMonth("06", "2027-02", { periodMode: "PAYROLL_21_20", approvedPolicyVersionId: "policy-payroll" });
    await state.run.mock.results[0].value;
    expect(operationalCommand).toHaveBeenLastCalledWith(
      { action: "CREATE_MONTH", branchCode: "06", month: "2027-02", periodMode: "PAYROLL_21_20", approvedPolicyVersionId: "policy-payroll" },
      state.signal,
    );
  });

  it.each([
    ["complete inherited grade", true, ready, "Grade criada com as referências do mês anterior. Confira os horários e as folgas no rascunho."],
    [
      "inheritance that needs review",
      true,
      { ...inheritance, status: "REVIEW" } as const,
      "As referências disponíveis do mês anterior foram incluídas. Confira o rascunho e gere a grade para completar o planejamento.",
    ],
    [
      "inherited from an unpublished draft",
      true,
      { ...inheritance, sourceStatus: "DRAFT", status: "REVIEW" } as const,
      "As referências disponíveis do mês anterior foram incluídas. Confira o rascunho e gere a grade para completar o planejamento.",
    ],
    [
      "inheritance with no generation status",
      true,
      inheritance,
      "As referências disponíveis do mês anterior foram incluídas. Confira o rascunho e gere a grade para completar o planejamento.",
    ],
    ["creation without inheritance", true, undefined, "Planejamento criado. Confira a equipe antes de gerar a escala."],
    ["read-only creation", false, ready, "Planejamento aberto para consulta. Ainda não há configuração válida para gerar ou publicar."],
  ] as const)("shows the correct notice for %s", async (_label, canEdit, monthlyInheritance, notice) => {
    const state = setup(false, true);
    const saved = { ...result, canEdit, monthlyInheritance };
    vi.mocked(operationalCommand).mockResolvedValueOnce(saved);
    state.createMonth("06", "2027-01");
    await state.run.mock.results[0].value;
    expect(operationalCommand).toHaveBeenLastCalledWith({ action: "CREATE_MONTH", branchCode: "06", month: "2027-01" }, state.signal);
    expect(state.acceptOpenedWorkspace).toHaveBeenCalledWith(saved, state.signal, expect.any(Function), true);
    expect(state.setNotice).toHaveBeenCalledWith(notice);
  });

  it("opens the latest revision of an existing workspace through its usual flow", async () => {
    const state = setup(false, true);
    const saved = { ...result, openedExisting: true };
    vi.mocked(operationalCommand).mockResolvedValueOnce(saved);
    state.createMonth("06", "2027-01");
    await state.run.mock.results[0].value;
    expect(state.acceptOpenedWorkspace).toHaveBeenCalledWith(saved, state.signal, expect.any(Function), false);
    expect(state.acceptWorkspace).not.toHaveBeenCalled();
    expect(state.setNotice).toHaveBeenCalledWith("Planejamento existente aberto na última revisão salva.");
  });

  it("keeps the feedback from automatic preparation instead of replacing it with an opening notice", async () => {
    const state = setup(false, true);
    state.acceptOpenedWorkspace.mockResolvedValue(true);
    const saved = { ...result, openedExisting: true };
    vi.mocked(operationalCommand).mockResolvedValueOnce(saved);
    state.createMonth("06", "2027-01");
    await state.run.mock.results[0].value;
    expect(state.acceptOpenedWorkspace).toHaveBeenCalledOnce();
    expect(state.setNotice).not.toHaveBeenCalled();
  });
});

it("posts registered sex and admission with the current saved revision when enrolling", async () => {
  const state = setup(true);
  const enrollment = { regimeModelId: "model", name: "Pessoa sintética", registration: "0012", sex: "M" as const, activeFrom: "2026-11-02" };
  state.flushDraft.mockResolvedValueOnce(target);
  vi.mocked(operationalCommand).mockResolvedValueOnce(result);
  expect(await state.addEmployee(enrollment)).toBe(true);
  expect(operationalCommand).toHaveBeenLastCalledWith(
    {
      action: "ADD_EMPLOYEE",
      ...enrollment,
      id: target.id,
      expectedRevision: target.revision,
    },
    state.signal,
  );
  expect(state.acceptWorkspace).toHaveBeenCalledWith(result);
});

describe("revisioned manual absence actions", () => {
  it("uses the saved revision, never autosaves edits and accepts a confirmed response", async () => {
    const state = setup();
    vi.mocked(operationalCommand).mockResolvedValueOnce(result);
    expect(await state.changeAbsence({ action: "ADD_ABSENCE", ...range })).toBe(true);
    expect(operationalCommand).toHaveBeenLastCalledWith({ action: "ADD_ABSENCE", ...range, id: target.id, expectedRevision: target.revision }, state.signal);
    expect(state.acceptWorkspace).toHaveBeenCalledWith(result);
    expect(state.flushDraft).not.toHaveBeenCalled();
    expect(state.setNotice).toHaveBeenCalledWith(expect.stringContaining("próxima geração"));
  });

  it("does not start without the editable revision and ignores a response after a context change", async () => {
    const state = setup();
    const command = { action: "REMOVE_ABSENCE" as const, ...range };
    vi.mocked(operationalCommand).mockClear();
    state.setCurrent(null);
    expect(await state.changeAbsence(command)).toBe(false);
    expect(operationalCommand).not.toHaveBeenCalled();
    state.setCurrent(target);
    vi.mocked(operationalCommand).mockImplementationOnce(async () => {
      state.setCurrent({ ...target, revision: 6 });
      return result;
    });
    expect(await state.changeAbsence(command)).toBe(false);
    expect(state.acceptWorkspace).not.toHaveBeenCalled();
    expect(state.setNotice).not.toHaveBeenCalled();
  });
});
