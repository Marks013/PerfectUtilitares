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
import { changeClosedHolidayRest } from "@/lib/escalas/holidays/holiday-rest-approval.server";
import { setStandingHolidayRest, setStandingHolidayRestAll } from "@/lib/escalas/holidays/holiday-rest-standing.server";
import { POST } from "./route";

vi.mock("@/lib/escalas/holidays/holiday-rest-approval.server", { spy: true });
vi.mock("@/lib/escalas/holidays/holiday-rest-standing.server", { spy: true });

const path = "/api/escalas/folgas-feriado";
const post = (body: unknown) => POST(commandRequest(path, body));
const result = { workspace: { id: "w1", revision: 2 } };
const target = { id: "w1", expectedRevision: 1 };
const commands = {
  SET_CLOSED_HOLIDAY_REST: { action: "SET_CLOSED_HOLIDAY_REST", ...target, employeeId: "e1", date: "2026-12-25", approved: true },
  SET_STANDING_HOLIDAY_REST: { action: "SET_STANDING_HOLIDAY_REST", ...target, employeeId: "e1", enabled: true },
  SET_STANDING_HOLIDAY_REST_ALL: { action: "SET_STANDING_HOLIDAY_REST_ALL", ...target, enabled: true, employeeIds: ["e1"] },
};

beforeEach(() => {
  vi.clearAllMocks();
  resetCommandTest();
});

describe("folga em feriado", () => {
  it.each(Object.entries(commands))("%s: recusas comuns e limite de escrita", async (_, body) => {
    await expectCommonRefusals(POST, path, body, "escalas-write");
  });

  it.each([
    ["SET_CLOSED_HOLIDAY_REST", 403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY"],
    ["SET_STANDING_HOLIDAY_REST", 403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY"],
    ["SET_STANDING_HOLIDAY_REST_ALL", 403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY"],
  ] as const)("%s: recusa quem só consulta a filial", async (action, status, code) => {
    readOnlyOperator();
    expect(await errorOf(await post(commands[action]))).toEqual({ status, code });
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write", nominalActor));
  });

  it("SET_CLOSED_HOLIDAY_REST confirma a folga de um feriado fechado", async () => {
    vi.mocked(changeClosedHolidayRest).mockResolvedValueOnce(result.workspace as never);
    const response = await post(commands.SET_CLOSED_HOLIDAY_REST);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result.workspace);
    expect(changeClosedHolidayRest).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, { employeeId: "e1", date: "2026-12-25", approved: true });
    expect(rate).toHaveBeenCalledExactlyOnceWith(expect.any(Request), bucketFor("escalas-write"));
  });

  it("SET_STANDING_HOLIDAY_REST libera a folga permanente de uma pessoa", async () => {
    vi.mocked(setStandingHolidayRest).mockResolvedValueOnce(result as never);
    const response = await post(commands.SET_STANDING_HOLIDAY_REST);
    expect(response.status).toBe(200);
    expect(setStandingHolidayRest).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, { employeeId: "e1", enabled: true });
  });

  it("SET_STANDING_HOLIDAY_REST_ALL libera a folga da equipe", async () => {
    vi.mocked(setStandingHolidayRestAll).mockResolvedValueOnce(result as never);
    const response = await post(commands.SET_STANDING_HOLIDAY_REST_ALL);
    expect(response.status).toBe(200);
    expect(setStandingHolidayRestAll).toHaveBeenCalledExactlyOnceWith(administrator, "w1", 1, true, ["e1"]);
  });
});
