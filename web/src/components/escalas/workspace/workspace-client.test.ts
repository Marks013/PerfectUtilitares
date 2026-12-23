import { afterEach, describe, expect, it, vi } from "vitest";
import { loadWorkspaceSnapshot, postWorkspaceCommand } from "./workspace-client";

const workspace = { id: "icaraima", revision: 42, input: { branchCode: "02", visibleMonth: "2026-12" } };
const partial = () =>
  new Response('{"id":"icaraima","revision":42,"input":{', {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

afterEach(() => vi.unstubAllGlobals());

describe("leitura de um rascunho de Escalas", () => {
  it("repete uma resposta HTTP 200 cortada e recebe exatamente o mesmo planejamento", async () => {
    const request = vi.fn().mockResolvedValueOnce(partial()).mockResolvedValueOnce(Response.json(workspace));
    vi.stubGlobal("fetch", request);
    const { signal } = new AbortController();
    await expect(loadWorkspaceSnapshot(workspace.id, signal)).resolves.toEqual(workspace);
    expect(request.mock.calls).toEqual(Array.from({ length: 2 }, () => ["/api/escalas?id=icaraima", { cache: "no-store", signal }]));
  });

  it("encerra após duas tentativas sem transformar erro em uma grade vazia", async () => {
    const request = vi.fn(async () => partial());
    vi.stubGlobal("fetch", request);
    await expect(loadWorkspaceSnapshot(workspace.id, new AbortController().signal)).rejects.toMatchObject({ code: "INVALID_RESPONSE", status: 200 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("não reaproveita um carregamento cancelado nem aceita outro planejamento", async () => {
    const controller = new AbortController();
    const request = vi
      .fn()
      .mockImplementationOnce(async () => ({
        status: 200,
        ok: true,
        json: async () => {
          controller.abort();
          throw new SyntaxError();
        },
      }))
      .mockResolvedValueOnce(Response.json({ ...workspace, id: "outra-filial" }));
    vi.stubGlobal("fetch", request);
    await expect(loadWorkspaceSnapshot(workspace.id, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(1);
    await expect(loadWorkspaceSnapshot(workspace.id, new AbortController().signal)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("não repete acesso negado nem um comando SAVE com confirmação incompleta", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: { code: "ESCALA_BRANCH_FORBIDDEN" } }, { status: 403 }))
      .mockResolvedValueOnce(partial());
    vi.stubGlobal("fetch", request);
    await expect(loadWorkspaceSnapshot(workspace.id, new AbortController().signal)).rejects.toMatchObject({ code: "ESCALA_BRANCH_FORBIDDEN", status: 403 });
    expect(request).toHaveBeenCalledTimes(1);
    const { signal } = new AbortController();
    await expect(postWorkspaceCommand({ action: "SAVE" }, signal, signal)).rejects.toMatchObject({ code: "INVALID_RESPONSE", status: 200 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][1]?.method).toBe("POST");
  });
});
