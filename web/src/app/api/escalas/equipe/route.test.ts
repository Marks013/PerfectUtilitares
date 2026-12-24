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
import { addEscalaEmployee, changeEscalaAbsence, removeEscalaEmployee } from "@/lib/escalas/workspace/service";
import { POST } from "./route";

vi.mock("@/lib/escalas/workspace/service", { spy: true });

const path = "/api/escalas/equipe";
const post = (body: unknown) => POST(commandRequest(path, body));
const workspace = { id: "w1", revision: 2, status: "DRAFT" };
const target = { id: "w1", expectedRevision: 1 };
const period = { employeeId: "e1", startDate: "2026-12-07", endDate: "2026-12-08" };
const commands = {
  ADD_EMPLOYEE: { action: "ADD_EMPLOYEE", ...target, regimeModelId: "modelo", name: "Pessoa nova", registration: "0002" },
  REMOVE_EMPLOYEE: { action: "REMOVE_EMPLOYEE", ...target, employeeId: "e1" },
  ADD_ABSENCE: { action: "ADD_ABSENCE", ...target, ...period },
  REMOVE_ABSENCE: { action: "REMOVE_ABSENCE", ...target, ...period },
  UPDATE_ABSENCE: { action: "UPDATE_ABSENCE", ...target, ...period, previousStartDate: "2026-12-09", previousEndDate: "2026-12-10" },
};

beforeEach(() => {
  vi.clearAllMocks();
  resetCommandTest();
});

describe("equipe e afastamentos do planejamento", () => {
  it.each(Object.entries(commands))("%s: recusas comuns e limite de escrita", async (_, body) => {
    await expectCommonRefusals(POST, path, body, "escalas-write");
  });

  it.each([
    ["ADD_EMPLOYEE", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["REMOVE_EMPLOYEE", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["ADD_ABSENCE", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["REMOVE_ABSENCE", 403, "ESCALA_ACTION_FORBIDDEN"],
    ["UPDATE_ABSENCE", 403, "ESCALA_ACTION_FORBIDDEN"],
  ] as const)("%s: recusa quem só consulta a filial", async (action, status, code) => {
    readOnlyOperator();
    expect(await errorOf(await post(commands[action]))).toEqual({ status, code });
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write", nominalActor));
  });

  it("ADD_EMPLOYEE inclui a pessoa", async () => {
    vi.mocked(addEscalaEmployee).mockResolvedValueOnce(workspace as never);
    const response = await post(commands.ADD_EMPLOYEE);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(workspace);
    expect(addEscalaEmployee).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, commands.ADD_EMPLOYEE);
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write"));
    expect((await post({ ...commands.ADD_EMPLOYEE, sex: "F" })).status).toBe(400);
  });

  it("REMOVE_EMPLOYEE retira a pessoa", async () => {
    vi.mocked(removeEscalaEmployee).mockResolvedValueOnce(workspace as never);
    const response = await post(commands.REMOVE_EMPLOYEE);
    expect(response.status).toBe(200);
    expect(removeEscalaEmployee).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, "e1");
  });

  it.each(["ADD_ABSENCE", "REMOVE_ABSENCE", "UPDATE_ABSENCE"] as const)("%s altera o afastamento", async action => {
    vi.mocked(changeEscalaAbsence).mockResolvedValueOnce(workspace as never);
    const response = await post(commands[action]);
    expect(response.status).toBe(200);
    const { id: _id, expectedRevision: _revision, ...expected } = commands[action];
    expect(changeEscalaAbsence).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, expected);
  });
});
