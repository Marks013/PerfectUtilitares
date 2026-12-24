import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  administrator,
  bucketFor,
  commandRequest,
  draftInput,
  errorOf,
  expectCommonRefusals,
  nominalActor,
  rate,
  readOnlyOperator,
  resetCommandTest,
} from "@/test/escalas-command.mock";
import { reopenEscalaPublication } from "@/lib/escalas/workspace/reopen-publication";
import { getEscala, saveEscala } from "@/lib/escalas/workspace/service";
import { POST } from "./route";

vi.mock("@/lib/escalas/workspace/service", { spy: true });
vi.mock("@/lib/escalas/workspace/reopen-publication", { spy: true });

const path = "/api/escalas/publicacao";
const post = (body: unknown) => POST(commandRequest(path, body));
const target = { id: "w1", expectedRevision: 1 };
const commands = {
  PUBLISH: { action: "PUBLISH", ...target },
  REOPEN_PUBLICATION: { action: "REOPEN_PUBLICATION", ...target },
};

beforeEach(() => {
  vi.clearAllMocks();
  resetCommandTest();
});

describe("publicação da escala", () => {
  it.each(Object.entries(commands))("%s: recusas comuns e limite de escrita", async (_, body) => {
    await expectCommonRefusals(POST, path, body, "escalas-write");
  });

  it.each([
    ["PUBLISH", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["REOPEN_PUBLICATION", 403, "ESCALA_ACTION_FORBIDDEN"],
  ] as const)("%s: recusa quem só consulta a filial", async (action, status, code) => {
    readOnlyOperator();
    expect(await errorOf(await post(commands[action]))).toEqual({ status, code });
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write", nominalActor));
  });

  it("PUBLISH publica a revisão salva, sem aceitar dados do navegador", async () => {
    const input = draftInput();
    vi.mocked(getEscala).mockResolvedValueOnce({ id: "w1", input } as never);
    vi.mocked(saveEscala).mockResolvedValueOnce({ id: "w1", revision: 2, status: "PUBLISHED" } as never);
    const response = await post(commands.PUBLISH);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "PUBLISHED" });
    expect(getEscala).toHaveBeenCalledExactlyOnceWith(administrator, "w1");
    expect(saveEscala).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, input, true);
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write"));
    expect((await post({ ...commands.PUBLISH, input })).status).toBe(400);
  });

  it("REOPEN_PUBLICATION reabre a publicação como rascunho", async () => {
    vi.mocked(reopenEscalaPublication).mockResolvedValueOnce({ id: "w1", revision: 2, status: "DRAFT" } as never);
    const response = await post(commands.REOPEN_PUBLICATION);
    expect(response.status).toBe(200);
    expect(reopenEscalaPublication).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1);
  });
});
