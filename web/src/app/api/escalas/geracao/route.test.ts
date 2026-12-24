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
  type Bucket,
} from "@/test/escalas-command.mock";
import { generateEscala } from "@/lib/escalas/workspace/service";
import {
  cancelGenerationOperation,
  generationOperationStatus,
  runGenerationOperation,
  solveOwner,
  startGenerationOperation,
} from "@/lib/escalas/solver/solve-operations";
import { POST } from "./route";

vi.mock("@/lib/escalas/workspace/service", { spy: true });
vi.mock("@/lib/escalas/solver/solve-operations", { spy: true });

const path = "/api/escalas/geracao";
const post = (body: unknown) => POST(commandRequest(path, body));
const operationId = "4ea6210f-fb9a-449f-b6f4-413b3c79ec05";
const target = { id: "w1", expectedRevision: 1 };
const commands = {
  GENERATE: { action: "GENERATE", ...target },
  START_GENERATION: { action: "START_GENERATION", ...target },
  CANCEL_GENERATION: { action: "CANCEL_GENERATION", operationId },
  GENERATION_STATUS: { action: "GENERATION_STATUS", operationId },
};
const buckets: Record<keyof typeof commands, Bucket> = {
  GENERATE: "escalas-solver",
  START_GENERATION: "escalas-write",
  CANCEL_GENERATION: "escalas-control",
  GENERATION_STATUS: "escalas-control",
};
const owner = "dono-da-sessao";

beforeEach(() => {
  vi.clearAllMocks();
  resetCommandTest();
});

describe("cálculo da escala", () => {
  it.each(Object.entries(commands))("%s: recusas comuns e balde próprio", async (action, body) => {
    await expectCommonRefusals(POST, path, body, buckets[action as keyof typeof commands]);
  });

  it.each([
    ["GENERATE", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["START_GENERATION", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["CANCEL_GENERATION", 404, "ESCALA_OPERATION_NOT_FOUND"],
    ["GENERATION_STATUS", 404, "ESCALA_OPERATION_NOT_FOUND"],
  ] as const)("%s: recusa quem só consulta a filial", async (action, status, code) => {
    readOnlyOperator();
    expect(await errorOf(await post(commands[action]))).toEqual({ status, code });
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor(buckets[action], nominalActor));
  });

  it("START_GENERATION abre a operação e responde 201", async () => {
    vi.mocked(solveOwner).mockReturnValueOnce(owner);
    vi.mocked(startGenerationOperation).mockResolvedValueOnce({ operationId, state: "CREATED" } as never);
    const response = await post(commands.START_GENERATION);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ operationId, state: "CREATED" });
    expect(startGenerationOperation).toHaveBeenCalledExactlyOnceWith(administrator, owner, "w1", 1);
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write"));
  });

  it("GENERATE calcula direto ou dentro da operação aberta", async () => {
    vi.mocked(generateEscala).mockResolvedValueOnce({ result: { status: "FEASIBLE" } } as never);
    const direct = await post(commands.GENERATE);
    expect(direct.status).toBe(200);
    expect(await direct.json()).toEqual({ result: { status: "FEASIBLE" } });
    expect(generateEscala).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, { signal: expect.any(AbortSignal) });
    vi.mocked(solveOwner).mockReturnValueOnce(owner);
    vi.mocked(runGenerationOperation).mockResolvedValueOnce({ result: { status: "OPTIMAL" } } as never);
    const tracked = await post({ ...commands.GENERATE, operationId });
    expect(tracked.status).toBe(200);
    expect(runGenerationOperation).toHaveBeenCalledExactlyOnceWith(administrator, owner, operationId, "w1", 1, expect.any(AbortSignal));
  });

  it("GENERATE repassa a referência de comparação", async () => {
    vi.mocked(generateEscala).mockResolvedValueOnce({} as never);
    expect((await post({ ...commands.GENERATE, comparisonReference: { a: 1 } })).status).toBe(200);
    expect(generateEscala).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, { signal: expect.any(AbortSignal), comparisonReference: { a: 1 } });
    vi.mocked(solveOwner).mockReturnValueOnce(owner);
    vi.mocked(runGenerationOperation).mockResolvedValueOnce({} as never);
    expect((await post({ ...commands.GENERATE, operationId, comparisonReference: { a: 1 } })).status).toBe(200);
    expect(runGenerationOperation).toHaveBeenCalledExactlyOnceWith(administrator, owner, operationId, "w1", 1, expect.any(AbortSignal), { a: 1 });
  });

  it.each([
    ["CANCEL_GENERATION", cancelGenerationOperation],
    ["GENERATION_STATUS", generationOperationStatus],
  ] as const)("%s responde o estado da operação", async (action, operation) => {
    vi.mocked(solveOwner).mockReturnValueOnce(owner);
    vi.mocked(operation).mockResolvedValueOnce({ operationId, state: "CANCELLED" } as never);
    const response = await post(commands[action]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ operationId, state: "CANCELLED" });
    expect(operation).toHaveBeenCalledExactlyOnceWith(administrator, owner, operationId);
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-control"));
  });
});
