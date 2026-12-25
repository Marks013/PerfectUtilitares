import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  administrator,
  bucketFor,
  commandRequest,
  errorOf,
  draftInput,
  expectCommonRefusals,
  nominalActor,
  rate,
  readOnlyOperator,
  resetCommandTest,
} from "@/test/escalas-command.mock";
import { changeClosedHolidayRest } from "@/lib/escalas/holidays/holiday-rest-approval.server";
import { setStandingHolidayRest, setStandingHolidayRestAll } from "@/lib/escalas/holidays/holiday-rest-standing.server";
import { getEscala, saveEscala } from "@/lib/escalas/workspace/service";
import { dbFake } from "@/test/db-fake";
import { POST } from "./route";

vi.mock("@/lib/escalas/holidays/holiday-rest-approval.server", { spy: true });
vi.mock("@/lib/escalas/holidays/holiday-rest-standing.server", { spy: true });
vi.mock("@/lib/escalas/workspace/service", { spy: true });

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

  /** Rascunho de maio de 2027 no fim de semana fixo, com o 1º de maio (sábado) e outro fechamento na sexta. */
  function fixedWeekendDraft(date: string) {
    const input = draftInput();
    Object.assign(input, { startDate: "2027-04-25", endDate: "2027-05-01", visibleMonth: undefined });
    input.policy = {
      ...input.policy,
      planningProfile: "FIXED_WEEKEND_ENTRY_ONLY",
      calendarMode: "MANUAL",
      holidayDates: [date],
      closedDates: [date],
      paidHolidayDates: ["2027-05-01"].filter(day => day === date),
    };
    dbFake.models.User.first.mockResolvedValue({ id: "u1", tenantId: "t1", status: "ACTIVE", role: "ADMIN", securityVersion: 1 });
    input.employees[0].activeFrom = "2027-01-01";
    input.assignments = [{ employeeId: "e1", date, kind: "HOLIDAY" }];
    vi.mocked(getEscala).mockResolvedValueOnce({ id: "w1", revision: 1, status: "DRAFT", input } as never);
    vi.mocked(saveEscala).mockImplementationOnce(async (_actor, id, revision, next) => ({ id, revision: revision + 1, input: next }) as never);
  }

  it("no fim de semana fixo aceita a folga do feriado de sábado", async () => {
    fixedWeekendDraft("2027-05-01");
    const response = await post({ ...commands.SET_CLOSED_HOLIDAY_REST, date: "2027-05-01" });
    expect(response.status).toBe(200);
    expect((await response.json()).input.assignments).toEqual([{ employeeId: "e1", date: "2027-05-01", kind: "HOLIDAY", holidayRestApproved: true }]);
  });

  it("no fim de semana fixo recusa o feriado de dia útil explicando o motivo", async () => {
    fixedWeekendDraft("2027-04-30");
    const response = await post({ ...commands.SET_CLOSED_HOLIDAY_REST, date: "2027-04-30" });
    expect(response.status).toBe(422);
    expect((await response.json()).error).toMatchObject({
      code: "ESCALA_HOLIDAY_REST_FIXED_WEEKEND",
      message: expect.stringContaining("fim de semana fixo"),
    });
    expect(saveEscala).not.toHaveBeenCalled();
  });
});
