import { describe, expect, it } from "vitest";
import { newEmployee } from "@/components/escalas/workspace/workspace-model";
import { newLegacyInput as newInput } from "../calendar/legacy-calendar-test-fixture";
import { matchesRestOnlyReferences, prepareGeneration } from "./generation";
import { escalaInputSchema } from "../schema";
import type { EscalaInput } from "../types";
import { preservePublishedDays, publishedPlanningContext } from "../calendar/continuity";
import { usesMixed42Week } from "../validation/labor-rules";
import { dateRange } from "../dates";

function fixture(): EscalaInput {
  const input = newInput("08", "Loja", "2026-11", 42);
  input.employees = [
    {
      ...newEmployee(42, "late"),
      id: "p1",
      registration: "01",
      name: "Pessoa",
      sector: "Caixa",
      role: "Operador",
      scheduleMode: "TIMED",
      shiftIds: ["late", "early"],
    },
  ];
  input.shifts = [
    {
      id: "late",
      name: "Manual tarde",
      segments: [
        { start: 540, end: 780, kind: "WORK" },
        { start: 780, end: 840, kind: "BREAK" },
        { start: 840, end: 1104, kind: "WORK" },
      ],
    },
    {
      id: "early",
      name: "Manual manhã",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1044, kind: "WORK" },
      ],
    },
  ];
  input.assignments = [];
  input.demands = [];
  return input;
}

function decemberWorkbook(generationMode: EscalaInput["generationMode"]): EscalaInput {
  const input = fixture();
  input.startDate = "2026-12-01";
  input.endDate = "2026-12-31";
  input.visibleMonth = "2026-12";
  input.planningWeekStartsOn = "SUNDAY";
  input.scheduleWorkbookDates = dateRange("2026-12-17", input.endDate);
  input.scheduleWorkbookLegacyPrefixOmitted = true;
  input.generationMode = generationMode;
  const former = { ...input.employees[0], activeFrom: input.startDate, activeUntil: "2026-12-12", shiftIds: ["historic"] };
  input.employees = [former, { ...input.employees[0], id: "p2", registration: "02", activeFrom: input.startDate }];
  input.shifts.push({
    id: "historic",
    name: "Horário histórico de 8h",
    segments: [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 780, kind: "BREAK" },
      { start: 780, end: 1020, kind: "WORK" },
    ],
  });
  input.assignments = [
    { employeeId: former.id, date: "2026-12-08", kind: "WORK", shiftId: "historic", locked: true },
    { employeeId: former.id, date: "2026-12-09", kind: "ABSENCE", locked: true },
  ];
  return input;
}

describe("December workbook generation", () => {
  it.each(["REST_ONLY", "HOURS_ONLY", "DAYS_AND_HOURS"] as const)("preserves prior-only employment in %s", mode => {
    const input = decemberWorkbook(mode);
    const result = prepareGeneration(input);
    expect(result.input.employees.find(person => person.id === "p1")).toEqual(input.employees[0]);
    expect(result.input.shifts.find(shift => shift.id === "historic")).toEqual(input.shifts.at(-1));
    expect(result.input.assignments.filter(day => day.employeeId === "p1")).toEqual(input.assignments);
    expect(result.preparation.includedEmployees).toBe(1);
  });

  it("keeps checking clocks without the marker and for employment within the new period", () => {
    const input = decemberWorkbook("REST_ONLY");
    const withoutMarker = { ...input, scheduleWorkbookLegacyPrefixOmitted: undefined };
    expect(() => prepareGeneration(withoutMarker)).toThrow(/Não há horário cadastrado compatível/);
    input.employees[0].activeUntil = "2026-12-13";
    expect(() => prepareGeneration(input)).toThrow(/Não há horário cadastrado compatível/);
  });
});

describe("REST_ONLY generation references", () => {
  it("keeps ordinary search as the default and accepts exactly the three supported modes", () => {
    const input = fixture(),
      before = structuredClone(input);
    expect(prepareGeneration(input).input.employees[0].shiftIds).toEqual(["late", "early"]);
    expect(escalaInputSchema.safeParse({ ...input, generationMode: "HOURS_ONLY" }).success).toBe(true);
    expect(escalaInputSchema.safeParse({ ...input, generationMode: "REST_ONLY" }).success).toBe(true);
    expect(escalaInputSchema.safeParse({ ...input, generationMode: "DAYS_AND_HOURS" }).success).toBe(true);
    expect(escalaInputSchema.safeParse({ ...input, generationMode: "UNKNOWN_MODE" }).success).toBe(false);
    expect(input).toEqual(before);
  });

  it("prioritizes imported clock references without deleting manual options when the mode changes", () => {
    const input = fixture();
    input.generationMode = "REST_ONLY";
    input.employees[0].sourceSchedule = {
      report: "FPRE136",
      code: "1",
      description: "Referência",
      weekday: "08:00-12:00 / 13:00-17:24",
      saturday: "08:00-12:00",
    };
    const before = structuredClone(input);
    const rest = prepareGeneration(input).input;
    expect(rest.employees[0].shiftIds).toEqual(["early", "late"]);
    expect(rest.shifts).toEqual(input.shifts);
    expect(rest.employees[0].fixedImportedShiftId).toBe("early");
    expect(matchesRestOnlyReferences(rest, [{ employeeId: "p1", date: "2026-11-02", kind: "WORK", shiftId: "early" }])).toBe(true);
    expect(matchesRestOnlyReferences(rest, [{ employeeId: "p1", date: "2026-11-02", kind: "WORK", shiftId: "late" }])).toBe(false);
    const saved = escalaInputSchema.parse(JSON.parse(JSON.stringify(rest)));
    const complete = prepareGeneration({ ...saved, generationMode: "DAYS_AND_HOURS" }).input;
    expect(new Set(complete.employees[0].shiftIds)).toEqual(new Set(input.employees[0].shiftIds));
    expect(complete.shifts).toEqual(input.shifts);
    expect(complete.employees[0].fixedImportedShiftId).toBe("early");
    expect(matchesRestOnlyReferences(complete, [{ employeeId: "p1", date: "2026-11-02", kind: "WORK", shiftId: "late" }])).toBe(false);
    expect(input).toEqual(before);
  });

  it("uses explicit option order without an imported reference, allowing other clocks only on their locked dates", () => {
    const input = fixture();
    input.generationMode = "REST_ONLY";
    input.assignments = [
      { employeeId: "p1", date: "2026-11-02", kind: "WORK", shiftId: "early", locked: true },
      { employeeId: "p1", date: "2026-11-03", kind: "WORK", shiftId: "late", locked: true },
      { employeeId: "p1", date: "2026-11-04", kind: "ABSENCE", locked: true },
    ];
    const prepared = prepareGeneration(input).input;
    expect(prepared.assignments).toEqual(input.assignments);
    expect(prepared.employees[0].shiftIds).toEqual(["late", "early"]);
    expect(matchesRestOnlyReferences(prepared, [...prepared.assignments, { employeeId: "p1", date: "2026-11-05", kind: "WORK", shiftId: "late" }])).toBe(true);
    expect(matchesRestOnlyReferences(prepared, [...prepared.assignments, { employeeId: "p1", date: "2026-11-05", kind: "WORK", shiftId: "early" }])).toBe(
      false,
    );
    expect(
      matchesRestOnlyReferences({ ...prepared, generationMode: "DAYS_AND_HOURS" }, [{ employeeId: "p1", date: "2026-11-05", kind: "WORK", shiftId: "early" }]),
    ).toBe(true);
  });

  it("keeps the already used ordinary clock instead of switching to the imported clock in REST_ONLY", () => {
    const input = fixture();
    input.generationMode = "REST_ONLY";
    input.employees[0].sourceSchedule = {
      report: "FPRE136",
      code: "1",
      description: "Referência",
      weekday: "08:00-12:00 / 13:00-17:24",
      saturday: "08:00-12:00",
    };
    input.assignments = [{ employeeId: "p1", date: "2026-11-02", kind: "WORK", shiftId: "late", locked: false }];
    const prepared = prepareGeneration(input).input;
    expect(prepared.shifts).toEqual(input.shifts);
    expect(prepared.assignments).toEqual(input.assignments);
    expect(prepared.employees[0].fixedImportedShiftId).toBe("late");
    expect(matchesRestOnlyReferences(prepared, [{ employeeId: "p1", date: "2026-11-03", kind: "WORK", shiftId: "late" }])).toBe(true);
    expect(matchesRestOnlyReferences(prepared, [{ employeeId: "p1", date: "2026-11-03", kind: "WORK", shiftId: "early" }])).toBe(false);
  });

  it("não exige horário compatível de quem passa o mês afastado, mesmo com feriado fechado no meio", () => {
    const input = fixture();
    input.generationMode = "REST_ONLY";
    input.mixed42Sectors = ["Caixa"];
    input.employees[0].sourceSchedule = {
      report: "FPRE136",
      code: "1",
      description: "Referência",
      weekday: "08:00-12:00 / 13:00-17:24",
      saturday: "08:00-12:00",
    };
    expect(() => prepareGeneration(input)).toThrow(expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" }));
    const days = dateRange(input.startDate, input.endDate);
    input.assignments = days.map((date, index) =>
      index === 7 ? { employeeId: "p1", date, kind: "HOLIDAY" as const, locked: true } : { employeeId: "p1", date, kind: "ABSENCE" as const, locked: true },
    );
    expect(() => prepareGeneration(input)).not.toThrow();
    // Um dia de trabalho possível volta a exigir o horário.
    input.assignments = input.assignments.filter((_, index) => index !== 10);
    expect(() => prepareGeneration(input)).toThrow(expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" }));
  });

  it("retains separate 8h and 9h references for the 42h mixed weekly distribution", () => {
    const input = fixture();
    input.generationMode = "REST_ONLY";
    input.mixed42Sectors = ["Caixa"];
    input.employees[0].sourceSchedule = {
      report: "FPRE136",
      code: "1",
      description: "Referência",
      weekday: "08:00-12:00 / 13:00-17:24",
      saturday: "08:00-12:00",
    };
    expect(() => prepareGeneration(input)).toThrow(expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" }));
    const configured = prepareGeneration({ ...input, generationMode: "DAYS_AND_HOURS" }).input;
    const prepared = prepareGeneration({ ...configured, generationMode: "REST_ONLY" }).input;
    expect(prepared.shifts).toEqual(configured.shifts);
    const minutes = (id: string) =>
      prepared.shifts.find(shift => shift.id === id)?.segments.reduce((total, part) => total + (part.kind === "BREAK" ? 0 : part.end - part.start), 0);
    expect(prepared.defaultWeeklyHours).toBe(42);
    expect(prepared.employees[0].weeklyHours).toBe(42);
    expect(prepared.employees[0].shiftIds.slice(0, 2).map(minutes).sort()).toEqual([480, 540]);
    expect(escalaInputSchema.safeParse(prepared).success).toBe(true);
  });

  it("keeps adjacent published clocks out of free-day references and shared published days as locked exceptions", () => {
    const input = fixture();
    input.generationMode = "REST_ONLY";
    const prepared = prepareGeneration(input).input;
    const peer = structuredClone(prepared);
    peer.shifts = [
      { ...peer.shifts[0], id: "published", segments: peer.shifts[0].segments.map(part => ({ ...part, start: part.start + 15, end: part.end + 15 })) },
    ];
    peer.employees[0].shiftIds = ["published"];
    peer.assignments = [{ employeeId: "p1", date: "2026-10-25", kind: "WORK", shiftId: "published" }];
    const adjacent = publishedPlanningContext(prepared, [peer]);
    expect(adjacent.employees[0].shiftIds).toEqual(prepared.employees[0].shiftIds);
    expect(adjacent.employees[0].planningHistory?.[0].shiftId).toMatch(/^plan-/);
    peer.assignments[0].date = prepared.startDate;
    const shared = preservePublishedDays(prepared, [peer]);
    const lock = shared.assignments[0];
    expect(lock.locked).toBe(true);
    expect(shared.employees[0].shiftIds.slice(0, 2)).toEqual(prepared.employees[0].shiftIds);
    expect(matchesRestOnlyReferences(shared, [lock])).toBe(true);
    expect(matchesRestOnlyReferences(shared, [{ ...lock, date: "2026-11-02", locked: false }])).toBe(false);
  });

  it("keeps 480/540 references across the 42h to 40h transition without extending mixed eligibility", () => {
    const input = fixture();
    input.generationMode = "REST_ONLY";
    input.mixed42Sectors = ["Caixa"];
    input.startDate = "2027-12-06";
    input.endDate = "2027-12-19";
    delete input.visibleMonth;
    input.employees[0].sourceSchedule = {
      report: "FPRE136",
      code: "1",
      description: "Referência",
      weekday: "08:00-12:00 / 13:00-17:24",
      saturday: "08:00-12:00",
    };
    const configured = prepareGeneration({ ...input, generationMode: "DAYS_AND_HOURS" }).input;
    const prepared = prepareGeneration({ ...configured, generationMode: "REST_ONLY" }).input;
    expect(usesMixed42Week(prepared, prepared.employees[0], "2027-12-06")).toBe(true);
    expect(usesMixed42Week(prepared, prepared.employees[0], "2027-12-13")).toBe(false);
    const durations = prepared.employees[0].shiftIds
      .slice(0, 2)
      .map(id => prepared.shifts.find(s => s.id === id)?.segments.reduce((sum, part) => sum + (part.kind === "BREAK" ? 0 : part.end - part.start), 0));
    expect(durations.sort()).toEqual([480, 540]);
    expect(escalaInputSchema.safeParse(prepared).success).toBe(true);
  });
});
