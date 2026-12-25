import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaInput, EscalaWorkspace } from "../types";

const mocks = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), change: vi.fn(), capability: vi.fn(), holidays: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("./municipal-holiday-projection.server", () => ({ requireCurrentMunicipalHolidays: mocks.holidays }));
vi.mock("../workspace/service", () => ({ getEscala: mocks.get, saveEscala: mocks.save }));
vi.mock("./holiday-rest-approval.server", () => ({ changeClosedHolidayRest: mocks.change }));
vi.mock("../access/access", async () => ({
  ...(await vi.importActual<typeof import("../access/access")>("../access/access")),
  requireEscalaCapability: mocks.capability,
}));
import { setStandingHolidayRest, setStandingHolidayRestAll } from "./holiday-rest-standing.server";
import { dbFake } from "@/test/db-fake";

const work = dbFake.models.EscalaHolidayWorkHours.all;

const admin = { tenantId: "t", userId: "a", admin: true };
const dates = ["2026-12-08", "2026-12-25"];
function workspace(extra: Partial<EscalaInput["employees"][number]> = {}, approved: string[] = []): EscalaWorkspace {
  const input = newInput("07", "Loja sintética", "2026-12", 42);
  input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: dates, closedDates: dates, paidHolidayDates: dates };
  input.employees = [
    {
      ...newEmployee(42),
      id: "p",
      registration: "1",
      name: "Pessoa",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-01-01",
      scheduleMode: "UNTIMED",
      ...extra,
    },
  ];
  input.assignments = dates.map(date => ({
    employeeId: "p",
    date,
    kind: "HOLIDAY" as const,
    ...(approved.includes(date) ? { holidayRestApproved: true as const } : {}),
  }));
  return {
    id: "w",
    revision: 4,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  // Unset means on: only 0 pauses new approvals.
  vi.stubEnv("ESCALAS_HOLIDAY_REST_WRITES", undefined);
  mocks.capability.mockResolvedValue({});
});

describe("folga permanente em feriado: liberar e retirar no rascunho", () => {
  it("liga a liberação da pessoa e confirma cada feriado fechado, uma revisão por passo", async () => {
    let current = workspace();
    mocks.get.mockResolvedValue(current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => (current = { ...current, revision: revision + 1, input }));
    mocks.change.mockImplementation(async (_actor, _id, revision: number, command: { date: string; approved: boolean }) => {
      current = {
        ...current,
        revision: revision + 1,
        input: {
          ...current.input,
          assignments: current.input.assignments.map(day => (day.date === command.date ? { ...day, holidayRestApproved: true as const } : day)),
        },
      };
      return current;
    });
    const result = await setStandingHolidayRest(admin, "w", 4, { employeeId: "p", enabled: true });
    expect(mocks.save).toHaveBeenCalledWith(admin, "w", 4, expect.objectContaining({ employees: [expect.objectContaining({ holidayRestStanding: true })] }));
    expect(mocks.change.mock.calls.map(([, , revision, command]) => [revision, command.date])).toEqual([
      [5, "2026-12-08"],
      [6, "2026-12-25"],
    ]);
    expect(result).toMatchObject({ skippedDates: [], workspace: { revision: 7 } });
  });

  it("no fim de semana fixo liga a liberação sem confirmar nem relatar os feriados de segunda a sexta", async () => {
    let current = workspace();
    current.input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    mocks.get.mockImplementation(async () => current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => (current = { ...current, revision: revision + 1, input }));

    await expect(setStandingHolidayRest(admin, "w", 4, { employeeId: "p", enabled: true })).resolves.toMatchObject({
      skippedDates: [],
      workspace: { revision: 5 },
    });
    await expect(setStandingHolidayRestAll(admin, "w", 5, true)).resolves.toMatchObject({ confirmedDays: 0, skippedDays: 0 });
    expect(mocks.change).not.toHaveBeenCalled();
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it("retira a liberação e só as confirmações já feitas, sem tocar em outras datas", async () => {
    let current = workspace({ holidayRestStanding: true }, ["2026-12-25"]);
    mocks.get.mockResolvedValue(current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => (current = { ...current, revision: revision + 1, input }));
    mocks.change.mockImplementation(async (_actor, _id, revision: number) => (current = { ...current, revision: revision + 1 }));
    await setStandingHolidayRest(admin, "w", 4, { employeeId: "p", enabled: false });
    expect(mocks.save.mock.calls[0][3].employees[0]).not.toHaveProperty("holidayRestStanding");
    expect(mocks.change).toHaveBeenCalledExactlyOnceWith(admin, "w", 5, { employeeId: "p", date: "2026-12-25", approved: false });
  });

  it("lista as datas que não puderam ser confirmadas e mantém as demais", async () => {
    let current = workspace();
    mocks.get.mockResolvedValue(current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => (current = { ...current, revision: revision + 1, input }));
    const { EscalaError } = await import("../errors");
    mocks.change
      .mockRejectedValueOnce(new EscalaError(409, "ESCALA_HOLIDAY_REST_HAS_WORK", "tem trabalho"))
      .mockImplementation(async (_a, _i, revision: number) => (current = { ...current, revision: revision + 1 }));
    expect(await setStandingHolidayRest(admin, "w", 4, { employeeId: "p", enabled: true })).toMatchObject({ skippedDates: ["2026-12-08"] });
  });

  it("recusa quem não é administrador, a chave pausada e revisão desatualizada, sem gravar", async () => {
    mocks.get.mockResolvedValue(workspace());
    await expect(setStandingHolidayRest({ ...admin, admin: false }, "w", 4, { employeeId: "p", enabled: true })).rejects.toMatchObject({
      code: "ESCALA_HOLIDAY_REST_ADMIN_ONLY",
    });
    vi.stubEnv("ESCALAS_HOLIDAY_REST_WRITES", "0");
    await expect(setStandingHolidayRest(admin, "w", 4, { employeeId: "p", enabled: true })).rejects.toMatchObject({
      code: "ESCALA_HOLIDAY_REST_WRITES_PAUSED",
    });
    vi.stubEnv("ESCALAS_HOLIDAY_REST_WRITES", undefined);
    await expect(setStandingHolidayRest(admin, "w", 3, { employeeId: "p", enabled: true })).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.change).not.toHaveBeenCalled();
  });
});

describe("folga permanente em feriado: toda a equipe de uma vez", () => {
  function team(): EscalaWorkspace {
    const base = workspace();
    const second = { ...base.input.employees[0], id: "q", registration: "2", name: "Segunda pessoa" };
    return {
      ...base,
      input: {
        ...base.input,
        employees: [...base.input.employees, second],
        assignments: [...base.input.assignments, ...dates.map(date => ({ employeeId: "q", date, kind: "HOLIDAY" as const }))],
      },
    };
  }
  it("liga todas as pessoas em uma gravação e confirma todos os feriados em outra", async () => {
    let current = team();
    mocks.get.mockResolvedValue(current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => (current = { ...current, revision: revision + 1, input }));
    const result = await setStandingHolidayRestAll(admin, "w", 4, true);
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save.mock.calls[0][3].employees.every((person: { holidayRestStanding?: boolean }) => person.holidayRestStanding === true)).toBe(true);
    expect(mocks.save.mock.calls[1][5].holidayRest).toHaveLength(4);
    expect(result).toMatchObject({ people: 2, confirmedDays: 4, skippedDays: 0, workspace: { revision: 6 } });
    expect(result.workspace.input.assignments.every(day => day.holidayRestApproved === true)).toBe(true);
  });

  it("com pessoas escolhidas, muda só elas e deixa o restante da equipe como está", async () => {
    let current = team();
    mocks.get.mockResolvedValue(current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => (current = { ...current, revision: revision + 1, input }));
    const result = await setStandingHolidayRestAll(admin, "w", 4, true, ["q"]);
    expect(result).toMatchObject({ people: 1, confirmedDays: 2, skippedDays: 0 });
    expect(result.workspace.input.employees.find(person => person.id === "p")).not.toHaveProperty("holidayRestStanding");
    expect(result.workspace.input.assignments.filter(day => day.holidayRestApproved).map(day => day.employeeId)).toEqual(["q", "q"]);
  });

  it("com o calendário municipal desatualizado recusa antes de gravar qualquer coisa", async () => {
    mocks.get.mockResolvedValue(team());
    const { EscalaError } = await import("../errors");
    mocks.holidays.mockRejectedValue(new EscalaError(409, "ESCALA_MUNICIPAL_CALENDAR_CHANGED", "O calendário mudou."));
    await expect(setStandingHolidayRestAll(admin, "w", 4, true)).rejects.toMatchObject({ code: "ESCALA_MUNICIPAL_CALENDAR_CHANGED" });
    expect(mocks.holidays).toHaveBeenCalledWith("t", expect.anything(), undefined, dates);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("não força um dia com trabalho lançado: conta e segue com os demais", async () => {
    const current = team();
    mocks.get.mockResolvedValue(current);
    work.mockResolvedValue([{ employeeId: "q", date: "2026-12-25", removed: false }]);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => ({ ...current, revision: revision + 1, input }));
    const result = await setStandingHolidayRestAll(admin, "w", 4, true);
    expect(mocks.save.mock.calls[1][5].holidayRest).toHaveLength(3);
    expect(result).toMatchObject({ confirmedDays: 3, skippedDays: 1 });
  });

  it("retira a liberação e as confirmações de todos", async () => {
    let current = team();
    current = {
      ...current,
      input: {
        ...current.input,
        employees: current.input.employees.map(person => ({ ...person, holidayRestStanding: true as const })),
        assignments: current.input.assignments.map(day => ({ ...day, holidayRestApproved: true as const })),
      },
    };
    mocks.get.mockResolvedValue(current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => (current = { ...current, revision: revision + 1, input }));
    const result = await setStandingHolidayRestAll(admin, "w", 4, false);
    expect(result).toMatchObject({ people: 2, confirmedDays: 4 });
    expect(result.workspace.input.assignments.some(day => day.holidayRestApproved)).toBe(false);
    expect(result.workspace.input.employees.some(person => person.holidayRestStanding)).toBe(false);
  });

  it("recusa quem não é administrador e rascunho desatualizado ou publicado", async () => {
    await expect(setStandingHolidayRestAll({ ...admin, admin: false }, "w", 4, true)).rejects.toMatchObject({ status: 403 });
    mocks.get.mockResolvedValue(team());
    await expect(setStandingHolidayRestAll(admin, "w", 3, true)).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    mocks.get.mockResolvedValue({ ...team(), status: "PUBLISHED" });
    await expect(setStandingHolidayRestAll(admin, "w", 4, true)).rejects.toMatchObject({ code: "ESCALA_REOPEN_REQUIRED" });
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
