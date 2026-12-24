import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  administrator,
  bucketFor,
  commandRequest,
  errorOf,
  expectCommonRefusals,
  nominalActor,
  rate,
  readOnlyOperator,
  resetCommandTest,
} from "@/test/escalas-command.mock";
import { keepEscalaWorkforceDraft } from "@/lib/escalas/workforce/global-workforce-keep";
import { previewEscalaWorkforceDraft, syncEscalaWorkforceDraft } from "@/lib/escalas/workforce/global-workforce-sync";
import { POST } from "./route";

vi.mock("@/lib/escalas/workforce/global-workforce-keep", { spy: true });
vi.mock("@/lib/escalas/workforce/global-workforce-sync", { spy: true });

const path = "/api/escalas/sincronizacao";
const post = (body: unknown) => POST(commandRequest(path, body));
const target = { id: "w1", expectedRevision: 1 };
const commands = {
  PREVIEW_WORKFORCE_SYNC: { action: "PREVIEW_WORKFORCE_SYNC", ...target },
  KEEP_WORKFORCE_DRAFT: { action: "KEEP_WORKFORCE_DRAFT", ...target },
  SYNC_WORKFORCE: { action: "SYNC_WORKFORCE", ...target, previewProof: "prova" },
};

beforeEach(() => {
  vi.clearAllMocks();
  resetCommandTest();
});

describe("atualização da equipe no rascunho", () => {
  it.each(Object.entries(commands))("%s: recusas comuns e limite de escrita", async (_, body) => {
    await expectCommonRefusals(POST, path, body, "escalas-write");
  });

  it.each([
    ["PREVIEW_WORKFORCE_SYNC", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["KEEP_WORKFORCE_DRAFT", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["SYNC_WORKFORCE", 403, "ESCALA_ACTION_FORBIDDEN"],
  ] as const)("%s: recusa quem só consulta a filial", async (action, status, code) => {
    readOnlyOperator();
    expect(await errorOf(await post(commands[action]))).toEqual({ status, code });
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write", nominalActor));
  });

  it("PREVIEW_WORKFORCE_SYNC devolve a prévia sem gravar", async () => {
    vi.mocked(previewEscalaWorkforceDraft).mockResolvedValueOnce({ proof: "prova" } as never);
    const response = await post({ ...commands.PREVIEW_WORKFORCE_SYNC, scope: "ABSENCES" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ preview: { proof: "prova" } });
    expect(previewEscalaWorkforceDraft).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, "ABSENCES");
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write"));
  });

  it("KEEP_WORKFORCE_DRAFT mantém o rascunho como está", async () => {
    vi.mocked(keepEscalaWorkforceDraft).mockResolvedValueOnce({ id: "w1", revision: 2 } as never);
    const response = await post(commands.KEEP_WORKFORCE_DRAFT);
    expect(response.status).toBe(200);
    expect(keepEscalaWorkforceDraft).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1);
  });

  it("SYNC_WORKFORCE aplica a atualização conferida", async () => {
    vi.mocked(syncEscalaWorkforceDraft).mockResolvedValueOnce({ id: "w1", revision: 2 } as never);
    const response = await post(commands.SYNC_WORKFORCE);
    expect(response.status).toBe(200);
    expect(syncEscalaWorkforceDraft).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, "prova", undefined);
  });
});
