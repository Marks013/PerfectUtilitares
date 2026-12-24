import type { EscalaWorkspace } from "@/lib/escalas/types";
import { describe, expect, it, vi } from "vitest";
import { workspaceTeamActions } from "./workspace-team-actions";

const draft = {
  id: "planning",
  revision: 8,
  status: "DRAFT",
  input: { branchCode: "18", startDate: "2026-12-01", endDate: "2026-12-31" },
} as EscalaWorkspace;
const command = { employeeId: "p1", date: "2026-12-25", approved: true };

function setup() {
  const signal = new AbortController().signal;
  const post = vi.fn<NonNullable<Parameters<typeof workspaceTeamActions>[0]["post"]>>();
  const acceptWorkspace = vi.fn();
  const setNotice = vi.fn();
  const holidayRestTarget = vi.fn<() => EscalaWorkspace | null>(() => draft);
  const run = vi.fn<Parameters<typeof workspaceTeamActions>[0]["run"]>(async (_label, operation) => {
    await operation(signal, () => true);
  });
  const actions = workspaceTeamActions({
    canCreate: false,
    canChangeTeam: false,
    post,
    holidayRestTarget,
    run,
    acceptWorkspace,
    setNotice,
    flushDraft: vi.fn(),
    acceptOpenedWorkspace: vi.fn(),
  });
  return { ...actions, post, holidayRestTarget, acceptWorkspace, setNotice, run, signal };
}

describe("revisão da exceção de folga no feriado", () => {
  it("adota apenas a nova revisão de rascunho devolvida pela ação", async () => {
    const state = setup();
    const saved = { ...draft, revision: 9 };
    state.post.mockResolvedValueOnce(saved);
    state.changeClosedHolidayRest(command);
    await state.run.mock.results[0].value;
    expect(state.post).toHaveBeenCalledExactlyOnceWith({ ...command, id: draft.id, expectedRevision: 8, action: "SET_CLOSED_HOLIDAY_REST" }, state.signal);
    expect(state.acceptWorkspace).toHaveBeenCalledExactlyOnceWith(saved);
    expect(state.setNotice).toHaveBeenCalledExactlyOnceWith("Folga aceita neste feriado. O planejamento continua em rascunho.");
  });

  it("não aplica a resposta quando o rascunho mudou durante o pedido", async () => {
    const state = setup();
    state.post.mockImplementationOnce(async () => {
      state.holidayRestTarget.mockReturnValue(null);
      return { ...draft, revision: 9 };
    });
    state.changeClosedHolidayRest(command);
    await state.run.mock.results[0].value;
    expect(state.acceptWorkspace).not.toHaveBeenCalled();
    expect(state.setNotice).not.toHaveBeenCalled();
  });

  it("exibe falha se o servidor não confirmar a nova revisão", async () => {
    const state = setup();
    state.post.mockResolvedValueOnce(draft);
    state.changeClosedHolidayRest(command);
    await expect(state.run.mock.results[0].value).rejects.toThrow("O servidor não confirmou a nova revisão.");
    expect(state.acceptWorkspace).not.toHaveBeenCalled();
    expect(state.setNotice).not.toHaveBeenCalled();
  });
});

describe("folga permanente em feriado", () => {
  const standing = { employeeId: "p1", enabled: true };
  it("adota a revisão devolvida mesmo várias à frente e informa as datas não confirmadas", async () => {
    const state = setup();
    const saved = { ...draft, revision: 11 };
    state.post.mockResolvedValueOnce({ workspace: saved, skippedDates: ["2026-12-25"] } as unknown as EscalaWorkspace);
    state.changeStandingHolidayRest(standing);
    await state.run.mock.results[0].value;
    expect(state.post).toHaveBeenCalledExactlyOnceWith({ ...standing, id: draft.id, expectedRevision: 8, action: "SET_STANDING_HOLIDAY_REST" }, state.signal);
    expect(state.acceptWorkspace).toHaveBeenCalledExactlyOnceWith(saved);
    expect(state.setNotice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("25/12/2026"));
  });

  it("não aplica a resposta se o rascunho mudou e recusa uma resposta sem revisão nova", async () => {
    const changed = setup();
    changed.post.mockImplementationOnce(async () => {
      changed.holidayRestTarget.mockReturnValue(null);
      return { workspace: { ...draft, revision: 9 } } as unknown as EscalaWorkspace;
    });
    changed.changeStandingHolidayRest(standing);
    await expect(changed.run.mock.results[0].value).rejects.toThrow("O servidor não confirmou a nova revisão.");
    const same = setup();
    same.post.mockResolvedValueOnce({ workspace: draft } as unknown as EscalaWorkspace);
    same.changeStandingHolidayRest({ employeeId: "p1", enabled: false });
    await expect(same.run.mock.results[0].value).rejects.toThrow("O servidor não confirmou a nova revisão.");
    expect(same.acceptWorkspace).not.toHaveBeenCalled();
  });
});

describe("folga em feriado para toda a equipe", () => {
  it("envia uma só ação, adota a revisão devolvida e conta os dias confirmados e os de fora", async () => {
    const state = setup();
    const saved = { ...draft, revision: 10 };
    state.post.mockResolvedValueOnce({ workspace: saved, people: 12, confirmedDays: 24, skippedDays: 2 } as unknown as EscalaWorkspace);
    state.changeStandingHolidayRestAll(true);
    await state.run.mock.results[0].value;
    expect(state.post).toHaveBeenCalledExactlyOnceWith(
      { enabled: true, id: draft.id, expectedRevision: 8, action: "SET_STANDING_HOLIDAY_REST_ALL" },
      state.signal,
    );
    expect(state.acceptWorkspace).toHaveBeenCalledExactlyOnceWith(saved);
    expect(state.setNotice).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/24 dias confirmados.*2 dias ficaram de fora/));
  });

  it("envia só as pessoas selecionadas e fala delas no aviso", async () => {
    const state = setup();
    state.post.mockResolvedValueOnce({ workspace: { ...draft, revision: 9 }, people: 1, confirmedDays: 2, skippedDays: 0 } as unknown as EscalaWorkspace);
    state.changeStandingHolidayRestAll(false, ["p1"]);
    await state.run.mock.results[0].value;
    expect(state.post).toHaveBeenCalledExactlyOnceWith(
      { enabled: false, employeeIds: ["p1"], id: draft.id, expectedRevision: 8, action: "SET_STANDING_HOLIDAY_REST_ALL" },
      state.signal,
    );
    expect(state.setNotice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Liberação retirada das pessoas selecionadas: 2 dias."));
  });

  it("avisa a retirada em massa e recusa uma resposta de outro planejamento", async () => {
    const withdrawn = setup();
    withdrawn.post.mockResolvedValueOnce({ workspace: { ...draft, revision: 9 }, people: 3, confirmedDays: 1, skippedDays: 0 } as unknown as EscalaWorkspace);
    withdrawn.changeStandingHolidayRestAll(false);
    await withdrawn.run.mock.results[0].value;
    expect(withdrawn.setNotice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Liberação retirada de toda a equipe: 1 dia."));
    const other = setup();
    other.post.mockResolvedValueOnce({ workspace: { ...draft, id: "outro", revision: 9 } } as unknown as EscalaWorkspace);
    other.changeStandingHolidayRestAll(true);
    await expect(other.run.mock.results[0].value).rejects.toThrow("O servidor não confirmou a nova revisão");
    expect(other.acceptWorkspace).not.toHaveBeenCalled();
  });
});
