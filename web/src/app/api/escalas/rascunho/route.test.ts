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
import { parseEscalaInput, rebaseEscalaApproval, saveEscala, validateEscalaOperational } from "@/lib/escalas/workspace/service";
import { POST } from "./route";

vi.mock("@/lib/escalas/workspace/service", { spy: true });

const path = "/api/escalas/rascunho";
const post = (body: unknown) => POST(commandRequest(path, body));
const input = draftInput();
const workspace = { id: "w1", revision: 2, status: "DRAFT" };
const target = { id: "w1", expectedRevision: 1 };
const commands = {
  SAVE: { action: "SAVE", ...target, input },
  APPLY_PROPOSAL: { action: "APPLY_PROPOSAL", ...target, input, proposalProof: "prova" },
  VALIDATE: { action: "VALIDATE", ...target, input },
  ADMIN_REBASE: { action: "ADMIN_REBASE", ...target, approvedPolicyVersionId: "approval" },
};

beforeEach(() => {
  vi.clearAllMocks();
  resetCommandTest();
});

describe("rascunho do planejamento", () => {
  it.each(Object.entries(commands))("%s: recusas comuns e limite de escrita", async (_, body) => {
    await expectCommonRefusals(POST, path, body, "escalas-write");
  });

  it.each([
    ["SAVE", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["APPLY_PROPOSAL", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["VALIDATE", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["ADMIN_REBASE", 403, "ESCALA_ACTION_FORBIDDEN"],
  ] as const)("%s: recusa quem só consulta a filial", async (action, status, code) => {
    readOnlyOperator();
    expect(await errorOf(await post(commands[action]))).toEqual({ status, code });
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write", nominalActor));
  });

  it("SAVE grava a revisão do rascunho", async () => {
    vi.mocked(parseEscalaInput).mockImplementationOnce(value => value as never);
    vi.mocked(saveEscala).mockResolvedValueOnce(workspace as never);
    const response = await post(commands.SAVE);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(workspace);
    expect(saveEscala).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, input);
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write"));
  });

  it("APPLY_PROPOSAL grava a proposta com a prova, sem publicar", async () => {
    vi.mocked(parseEscalaInput).mockImplementationOnce(value => value as never);
    vi.mocked(saveEscala).mockResolvedValueOnce(workspace as never);
    const response = await post(commands.APPLY_PROPOSAL);
    expect(response.status).toBe(200);
    expect(saveEscala).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, input, false, { proposalProof: "prova" });
  });

  it("VALIDATE confere o rascunho salvo e também um rascunho ainda sem id", async () => {
    vi.mocked(parseEscalaInput).mockImplementation(value => value as never);
    try {
      vi.mocked(validateEscalaOperational).mockResolvedValueOnce({ valid: true } as never);
      const saved = await post(commands.VALIDATE);
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({ valid: true });
      expect(validateEscalaOperational).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, input);
      const { dbFake } = await import("@/test/db-fake");
      dbFake.models.User.first.mockResolvedValue({ id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE", securityVersion: 1 });
      const local = await post({ action: "VALIDATE", input });
      expect(local.status, await local.clone().text()).toBe(200);
      expect(await local.json()).toMatchObject({ valid: expect.any(Boolean), issues: expect.any(Array) });
      expect(validateEscalaOperational).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(parseEscalaInput).mockRestore();
    }
  });

  it("ADMIN_REBASE troca a configuração aprovada", async () => {
    vi.mocked(rebaseEscalaApproval).mockResolvedValueOnce(workspace as never);
    const response = await post(commands.ADMIN_REBASE);
    expect(response.status).toBe(200);
    expect(rebaseEscalaApproval).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, "approval");
  });
});
