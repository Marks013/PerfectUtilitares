import { renderWithQueries as renderToStaticMarkup } from "../access-test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { RevisionHistory } from "./revision-history";
import { workspaceTeamActions } from "../workspace/workspace-team-actions";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("histórico de revisões do administrador", () => {
  it("começa fechado, explica que nada é apagado e mostra por que a restauração está indisponível", () => {
    const html = renderToStaticMarkup(
      <RevisionHistory
        workspace={{ id: "w", revision: 4, status: "DRAFT" }}
        disabledReason="Conclua ou salve as alterações em andamento antes de restaurar uma revisão."
        onRestore={() => undefined}
      />,
    );
    expect(html).toContain("Histórico de revisões (administrador)");
    expect(html).toContain("Nada é apagado");
    expect(html).toContain("Conclua ou salve as alterações");
    const published = renderToStaticMarkup(<RevisionHistory workspace={{ id: "w", revision: 4, status: "PUBLISHED" }} onRestore={() => undefined} />);
    expect(published).toContain("Reabra a publicação como rascunho");
  });

  it("restaura pela rota do histórico com a revisão atual esperada e aceita o novo rascunho", async () => {
    const saved = { id: "w", revision: 5, status: "DRAFT" } as EscalaWorkspace;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(saved), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const acceptWorkspace = vi.fn(),
      setNotice = vi.fn();
    let pending: Promise<void> = Promise.resolve();
    const actions = workspaceTeamActions({
      workspaceId: "w",
      canCreate: false,
      canChangeTeam: false,
      rebaseTarget: () => ({ id: "w", revision: 4 }),
      run: (_label, operation) => {
        pending = operation(new AbortController().signal, () => true);
        return pending;
      },
      flushDraft: async () => null,
      acceptWorkspace,
      acceptOpenedWorkspace: async () => true,
      setNotice,
    });
    actions.restoreRevision(2);
    await pending;
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/escalas/revisoes",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "RESTORE", id: "w", expectedRevision: 4, revision: 2 }) }),
    );
    expect(acceptWorkspace).toHaveBeenCalledWith(saved);
    expect(setNotice).toHaveBeenCalledWith(expect.stringContaining("Revisão 2 restaurada como revisão 5"));
  });
});
