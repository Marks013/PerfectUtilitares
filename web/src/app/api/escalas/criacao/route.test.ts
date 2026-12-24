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
import { createEscala, createEscalaApproved, createEscalaMonth, parseEscalaInput, upgradeEscalaCalendar } from "@/lib/escalas/workspace/service";
import { POST } from "./route";

vi.mock("@/lib/escalas/workspace/service", { spy: true });

const path = "/api/escalas/criacao";
const post = (body: unknown) => POST(commandRequest(path, body));
const workspace = { id: "w1", revision: 1, status: "DRAFT" };
const commands = {
  CREATE: { action: "CREATE", input: draftInput() },
  CREATE_MONTH: { action: "CREATE_MONTH", branchCode: "02", month: "2027-01" },
  CREATE_APPROVED: { action: "CREATE_APPROVED", approvedPolicyVersionId: "approval" },
  UPGRADE_CALENDAR: { action: "UPGRADE_CALENDAR", id: "w1", expectedRevision: 1 },
};

beforeEach(() => {
  vi.clearAllMocks();
  resetCommandTest();
});

describe("criação de planejamento", () => {
  it.each(Object.entries(commands))("%s: recusas comuns e limite de escrita", async (_, body) => {
    await expectCommonRefusals(POST, path, body, "escalas-write");
  });

  it.each([
    ["CREATE", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["CREATE_MONTH", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["CREATE_APPROVED", 409, "ESCALA_CONFIG_APPROVAL_REQUIRED"],
    ["UPGRADE_CALENDAR", 403, "ESCALA_ACTION_FORBIDDEN"],
  ] as const)("%s: recusa quem só consulta a filial", async (action, status, code) => {
    readOnlyOperator();
    expect(await errorOf(await post(commands[action]))).toEqual({ status, code });
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write", nominalActor));
  });

  it("CREATE grava o rascunho informado e responde 201", async () => {
    vi.mocked(parseEscalaInput).mockImplementationOnce(value => value as never);
    vi.mocked(createEscala).mockResolvedValueOnce(workspace as never);
    const response = await post(commands.CREATE);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(workspace);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(createEscala).toHaveBeenCalledExactlyOnceWith(administrator, expect.objectContaining({ branchCode: "02" }));
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write"));
  });

  it("CREATE_MONTH responde 201 na criação e 200 quando o mês já existia", async () => {
    vi.mocked(createEscalaMonth).mockResolvedValueOnce(workspace as never);
    const created = await post(commands.CREATE_MONTH);
    expect(created.status).toBe(201);
    expect(createEscalaMonth).toHaveBeenCalledExactlyOnceWith(administrator, "02", "2027-01", {
      periodMode: undefined,
      branchName: undefined,
      approvedPolicyVersionId: undefined,
      clockOrigin: undefined,
    });
    vi.mocked(createEscalaMonth).mockResolvedValueOnce({ ...workspace, openedExisting: true } as never);
    expect((await post(commands.CREATE_MONTH)).status).toBe(200);
  });

  it("CREATE_APPROVED cria a partir da configuração aprovada", async () => {
    vi.mocked(createEscalaApproved).mockResolvedValueOnce(workspace as never);
    const response = await post(commands.CREATE_APPROVED);
    expect(response.status).toBe(201);
    expect(createEscalaApproved).toHaveBeenCalledExactlyOnceWith(administrator, "approval");
  });

  it("UPGRADE_CALENDAR converte o calendário em um novo rascunho", async () => {
    vi.mocked(upgradeEscalaCalendar).mockResolvedValueOnce(workspace as never);
    const response = await post(commands.UPGRADE_CALENDAR);
    expect(response.status).toBe(201);
    expect(upgradeEscalaCalendar).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1);
  });
});
