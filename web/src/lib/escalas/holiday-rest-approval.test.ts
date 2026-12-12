import { describe, expect, it } from "vitest";
import { preservePublishedDays, publishedPlanningContext } from "./continuity";
import { dateRange } from "./dates";
import { editClosedHolidayRest } from "./holiday-rest-approval";
import { escalaInputSchema } from "./schema";
import type { EscalaEmployee, EscalaInput } from "./types";
import { validateSavedEscala } from "./validation";

const sunday = "2026-12-20";
const holiday = "2026-12-25";
const saturday = "2026-12-26";
const approval = { employeeId: "p1", date: holiday, approved: true };

function worker(id: string, registration: string): EscalaEmployee {
  return {
    id, registration, name: `Pessoa ${registration}`, sector: "Reposição", role: "Repositor",
    activeFrom: sunday, weeklyHours: 42, shiftIds: ["day"], scheduleMode: "TIMED",
    offMode: "VARIABLE", fixedOffDays: [], offPattern: "ANY", maxConsecutiveSundays: 1,
    sundayRestRule: "PROTECTIVE", preferredOffDays: [], historyKnown: false, history: [],
  };
}

function scenario(employees = [worker("p1", "001")]): EscalaInput {
  return {
    schemaVersion: 1, branchCode: "18", branchName: "Filial sintética", timeZone: "America/Sao_Paulo",
    startDate: sunday, endDate: saturday, planningWeekStartsOn: "SUNDAY", defaultWeeklyHours: 42,
    policy: {
      source: "Política de teste", validFrom: "2026-01-01", validUntil: "2027-12-31", reviewed: true,
      reviewedBy: "Responsável de teste", weeklyLimit: 44, dailyLimitMinutes: 600, compensationAuthorized: true,
      minInterShiftMinutes: 660, minWeeklyRestMinutes: 2100, minMealMinutes: 60, maxConsecutiveWorkDays: 5,
      calendarMode: "MANUAL", closedDates: [holiday], holidayDates: [holiday], paidHolidayDates: [holiday],
      authorizedHolidayDates: [], holidayRestAllowed: false, nightWorkReviewed: false,
    },
    employees,
    shifts: [{ id: "day", name: "Jornada de 8h24", segments: [
      { start: 480, end: 720, kind: "WORK" }, { start: 720, end: 780, kind: "BREAK" }, { start: 780, end: 1044, kind: "WORK" },
    ] }],
    demands: [],
    assignments: employees.flatMap(({ id: employeeId }) =>
      dateRange(sunday, saturday).map(date => date === holiday ? { employeeId, date, kind: "HOLIDAY" as const, locked: true }
        : date === sunday ? { employeeId, date, kind: "OFF" as const }
        : { employeeId, date, kind: "WORK" as const, shiftId: "day" })),
  };
}

const distribution = (input: EscalaInput) => validateSavedEscala(input).issues
  .filter(issue => issue.code === "FIVE_BY_TWO").map(issue => issue.employeeId);

describe("aprovação individual da folga em feriado fechado", () => {
  it("libera a publicação do cenário aprovado e volta a bloquear depois de retirar a aprovação", () => {
    const input = escalaInputSchema.parse(scenario());
    expect(distribution(input)).toEqual(["p1"]);
    const approved = escalaInputSchema.parse(editClosedHolidayRest(input, approval));
    expect(approved.assignments.find(day => day.date === holiday)).toEqual({
      employeeId: "p1", date: holiday, kind: "HOLIDAY", locked: true, holidayRestApproved: true,
    });
    expect(approved.assignments.filter(day => day.date !== holiday)).toEqual(input.assignments.filter(day => day.date !== holiday));
    expect(approved.shifts).toEqual(input.shifts);
    expect(approved.policy).toEqual(input.policy);
    const review = validateSavedEscala(approved);
    expect(distribution(approved)).toEqual([]);
    expect(review.readyToPublish, JSON.stringify(review.issues)).toBe(true);
    expect(review.summaries[0]).toMatchObject({ workedMinutes: 2520, workDays: 5, offDays: 2, holidayOffDays: 1 });
    expect(validateSavedEscala(input).summaries[0]).toMatchObject({ offDays: 1 });
    expect(validateSavedEscala(input).summaries[0].holidayOffDays).toBeUndefined();
    expect(distribution(editClosedHolidayRest(approved, { ...approval, approved: false }))).toEqual(["p1"]);
  });

  it("não autoriza outro colaborador nem elimina um bloqueio real de cobertura", () => {
    const input = scenario([worker("p1", "001"), worker("p2", "002")]);
    input.demands = [{ id: "coverage", date: saturday, sector: "Reposição", start: 480, end: 540, minimum: 3 }];
    const approved = editClosedHolidayRest(input, approval);
    expect(distribution(approved)).toEqual(["p2"]);
    expect(approved.assignments.filter(day => day.employeeId === "p2")).toEqual(input.assignments.filter(day => day.employeeId === "p2"));
    expect(validateSavedEscala(approved).issues).toContainEqual(expect.objectContaining({ code: "COVERAGE_DEFICIT", severity: "ERROR" }));
    expect(validateSavedEscala(approved).readyToPublish).toBe(false);
  });

  it("não trata duas folgas comuns separadas pelo feriado como consecutivas", () => {
    const input = scenario();
    input.employees[0].offPattern = "CONSECUTIVE";
    input.assignments = input.assignments.map(day => day.date === sunday ? { ...day, kind: "WORK", shiftId: "day" }
      : day.date === "2026-12-24" || day.date === saturday ? { employeeId: day.employeeId, date: day.date, kind: "OFF" } : day);
    const nonConsecutive = (draft: EscalaInput) => validateSavedEscala(draft).issues.some(issue => issue.code === "CONSECUTIVE_OFF");
    expect(nonConsecutive(input)).toBe(true);
    expect(nonConsecutive(editClosedHolidayRest(input, approval))).toBe(true);
  });

  it("reconhece a mesma data na semana que cruza o mês só se a origem for publicada", () => {
    const first = "2026-12-27", last = "2027-01-02", newYear = "2027-01-01";
    const grade = scenario();
    grade.policy = { ...grade.policy, holidayDates: [newYear], closedDates: [newYear], paidHolidayDates: [newYear] };
    grade.assignments = dateRange(first, last).map(date => ({
      employeeId: "p1", date, kind: date === first ? "OFF" : date === newYear ? "HOLIDAY" : "WORK",
      ...(date === newYear ? { holidayRestApproved: true } : date === first ? {} : { shiftId: "day" }),
    }));
    const december: EscalaInput = { ...grade, startDate: "2026-12-01", endDate: "2026-12-31", visibleMonth: "2026-12",
      policy: { ...grade.policy, holidayDates: [], closedDates: [], paidHolidayDates: [] },
      assignments: grade.assignments.filter(day => day.date < newYear) };
    const january: EscalaInput = { ...grade, startDate: newYear, endDate: "2027-01-31", visibleMonth: "2027-01",
      assignments: grade.assignments.filter(day => day.date >= newYear) };
    const untrusted = publishedPlanningContext(december, [january]);
    expect(untrusted.employees[0].planningFuture?.find(day => day.date === newYear)).not.toHaveProperty("holidayRestApproved");
    const contextual = publishedPlanningContext(december, [january], [january]);
    expect(contextual.employees[0].planningFuture?.find(day => day.date === newYear)).toMatchObject({ holidayRestApproved: true });
    expect(distribution(untrusted)).toContain("p1");
    expect(distribution(contextual)).not.toContain("p1");
    expect(distribution(publishedPlanningContext(january, [december], [december]))).not.toContain("p1");
  });

  it("protege a decisão da mesma pessoa e data já publicada em períodos sobrepostos", () => {
    const initial = scenario(), published = editClosedHolidayRest(initial, approval);
    expect(() => preservePublishedDays(initial, [published])).toThrow(/diverge/);
    const incomplete = { ...initial, assignments: initial.assignments.filter(day => day.date !== holiday) };
    expect(preservePublishedDays(incomplete, [published]).assignments.find(day => day.date === holiday))
      .toMatchObject({ date: holiday, kind: "HOLIDAY", holidayRestApproved: true });
    expect(preservePublishedDays(incomplete, [published], []).assignments.find(day => day.date === holiday))
      .not.toHaveProperty("holidayRestApproved");
  });

  it("não aumenta o teto semanal nem transforma o feriado em trabalho", () => {
    const input = scenario();
    input.shifts[0].segments[2].end += 1;
    const approved = editClosedHolidayRest(input, approval);
    const review = validateSavedEscala(approved);
    expect(review.issues).toContainEqual(expect.objectContaining({
      code: "WEEKLY_LIMIT", severity: "ERROR", actualMinutes: 2525, referenceMinutes: 2520,
    }));
    expect(review.readyToPublish).toBe(false);
    expect(approved.assignments.find(day => day.date === holiday)).toMatchObject({ kind: "HOLIDAY" });
  });

  it("rejeita afastamento, feriado aberto, marcação inexistente, pessoa fora da escala ou realocada", () => {
    const input = scenario();
    const ordinary = { ...approval, date: saturday };
    const missing = { ...input, assignments: input.assignments.filter(day => day.date !== holiday) };
    const absent: EscalaInput = { ...input, assignments: input.assignments.map(day => day.date === holiday
      ? { ...day, kind: "ABSENCE", absenceSource: "MANUAL" } : day) };
    const open = { ...input, policy: { ...input.policy, closedDates: [], paidHolidayDates: [] } };
    const disabled = { ...input, employees: input.employees.map(person => ({ ...person, planningEnabled: false })) };
    const training: EscalaInput = { ...input, trainingTransfers: [{
      id: "train", direction: "OUTBOUND", peerWorkspaceId: "peer", peerBranchCode: "07",
      employeeId: "p1", registration: "001", employeeName: "Pessoa 001",
      startDate: holiday, endDate: holiday, days: [{ date: holiday, kind: "HOLIDAY" }],
    }] };
    expect(() => editClosedHolidayRest(input, ordinary)).toThrow();
    for (const draft of [missing, absent, open, disabled, training]) expect(() => editClosedHolidayRest(draft, approval)).toThrow();
    expect(absent.assignments.find(day => day.date === holiday)).toMatchObject({ kind: "ABSENCE", absenceSource: "MANUAL" });
  });
});
