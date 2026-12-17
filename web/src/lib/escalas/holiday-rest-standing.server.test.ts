import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaInput, EscalaWorkspace } from "./types";

const mocks = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), change: vi.fn(), capability: vi.fn() }));
vi.mock("./service", () => ({ getEscala: mocks.get, saveEscala: mocks.save }));
vi.mock("./holiday-rest-approval.server", () => ({ changeClosedHolidayRest: mocks.change }));
vi.mock("./access", async () => ({ ...await vi.importActual<typeof import("./access")>("./access"), requireEscalaCapability: mocks.capability }));
import { setStandingHolidayRest } from "./holiday-rest-standing.server";

const admin = { tenantId: "t", userId: "a", admin: true };
const dates = ["2026-12-08", "2026-12-25"];
function workspace(extra: Partial<EscalaInput["employees"][number]> = {}, approved: string[] = []): EscalaWorkspace {
  const input = newInput("07", "Loja sintética", "2026-12", 42);
  input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: dates, closedDates: dates, paidHolidayDates: dates };
  input.employees = [{ ...newEmployee(42), id: "p", registration: "1", name: "Pessoa", sector: "Loja", role: "Operador", activeFrom: "2026-01-01", scheduleMode: "UNTIMED", ...extra }];
  input.assignments = dates.map(date => ({ employeeId: "p", date, kind: "HOLIDAY" as const, ...(approved.includes(date) ? { holidayRestApproved: true as const } : {}) }));
  return { id: "w", revision: 4, status: "DRAFT", input, canEdit: true, canPublish: false, updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null } };
}

beforeEach(() => {
  vi.resetAllMocks();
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
      current = { ...current, revision: revision + 1, input: { ...current.input, assignments: current.input.assignments.map(day =>
        day.date === command.date ? { ...day, holidayRestApproved: true as const } : day) } };
      return current;
    });
    const result = await setStandingHolidayRest(admin, "w", 4, { employeeId: "p", enabled: true });
    expect(mocks.save).toHaveBeenCalledWith(admin, "w", 4, expect.objectContaining({ employees: [expect.objectContaining({ holidayRestStanding: true })] }));
    expect(mocks.change.mock.calls.map(([, , revision, command]) => [revision, command.date])).toEqual([[5, "2026-12-08"], [6, "2026-12-25"]]);
    expect(result).toMatchObject({ skippedDates: [], workspace: { revision: 7 } });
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
    const { EscalaError } = await import("./errors");
    mocks.change.mockRejectedValueOnce(new EscalaError(409, "ESCALA_HOLIDAY_REST_HAS_WORK", "tem trabalho")).mockImplementation(async (_a, _i, revision: number) => (current = { ...current, revision: revision + 1 }));
    expect(await setStandingHolidayRest(admin, "w", 4, { employeeId: "p", enabled: true })).toMatchObject({ skippedDates: ["2026-12-08"] });
  });

  it("recusa quem não é administrador, a chave pausada e revisão desatualizada, sem gravar", async () => {
    mocks.get.mockResolvedValue(workspace());
    await expect(setStandingHolidayRest({ ...admin, admin: false }, "w", 4, { employeeId: "p", enabled: true })).rejects.toMatchObject({ code: "ESCALA_HOLIDAY_REST_ADMIN_ONLY" });
    vi.stubEnv("ESCALAS_HOLIDAY_REST_WRITES", "0");
    await expect(setStandingHolidayRest(admin, "w", 4, { employeeId: "p", enabled: true })).rejects.toMatchObject({ code: "ESCALA_HOLIDAY_REST_WRITES_PAUSED" });
    vi.stubEnv("ESCALAS_HOLIDAY_REST_WRITES", undefined);
    await expect(setStandingHolidayRest(admin, "w", 3, { employeeId: "p", enabled: true })).rejects.toMatchObject({ code: "ESCALA_STALE_REVISION" });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.change).not.toHaveBeenCalled();
  });
});
