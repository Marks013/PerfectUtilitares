import { describe, expect, it } from "vitest";
import { newLegacyInput as newInput } from "../calendar/legacy-calendar-test-fixture";
import { addDays, dateRange } from "../dates";
import { findFixedHolidayRestConflicts, findGenerationConflicts } from "./generation-conflicts";
import type { EscalaInput } from "../types";

function fixture(): EscalaInput {
  const input = newInput("01", "Loja", "2026-11", 40);
  input.employees = [
    {
      id: "p1",
      registration: "001",
      name: "Pessoa sintética",
      sector: "Loja",
      role: "Repositor",
      weeklyHours: 40,
      shiftIds: [input.shifts[0].id],
      activeFrom: "",
      offMode: "VARIABLE",
      fixedOffDays: [],
      offPattern: "ANY",
      maxConsecutiveSundays: 2,
      preferredOffDays: [],
      historyKnown: false,
      history: [],
    },
  ];
  input.demands = dateRange(input.startDate, addDays(input.startDate, 6)).flatMap(date =>
    input.shifts[0].segments
      .filter(segment => segment.kind === "WORK")
      .map((segment, index) => ({
        id: `${date}-${index}`,
        date,
        sector: "Loja",
        role: "Repositor",
        start: segment.start,
        end: segment.end,
        minimum: 1,
        estimated: false,
      })),
  );
  return input;
}

it.each(["absence", "closed", "inactive", "allowed", "excluded", "sunday"])("does not diagnose an open-holiday fixed rest conflict for %s", scenario => {
  const input = fixture();
  const day = scenario === "sunday" ? "2026-11-08" : "2026-11-04";
  input.policy.holidayDates = [day];
  input.policy.holidayRestAllowed = scenario === "allowed";
  input.policy.closedDates = scenario === "closed" ? [day] : [];
  input.employees[0] = {
    ...input.employees[0],
    activeFrom: scenario === "inactive" ? "2026-11-05" : input.startDate,
    planningEnabled: scenario !== "excluded",
    offMode: "FIXED",
    fixedOffDays: [scenario === "sunday" ? 6 : 2, 3],
  };
  if (scenario === "absence") input.assignments = [{ employeeId: "p1", date: day, kind: "ABSENCE", locked: true }];
  expect(findFixedHolidayRestConflicts(input)).toEqual([]);
});

it("diagnoses an open holiday conflict only inside the workbook selection", () => {
  const input = fixture();
  input.policy.holidayDates = ["2026-11-04", "2026-11-11"];
  input.policy.holidayRestAllowed = false;
  input.employees[0] = { ...input.employees[0], activeFrom: input.startDate, offMode: "MIXED", fixedOffDays: [2] };
  input.scheduleWorkbookDates = ["2026-11-11"];
  expect(findFixedHolidayRestConflicts(input).map(conflict => conflict.date)).toEqual(["2026-11-11"]);
});

it("does not block a required Saturday rest on an open holiday in the weekend profile", () => {
  const input = fixture();
  input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
  input.policy.holidayDates = ["2026-11-07"];
  input.policy.holidayRestAllowed = false;
  input.employees[0] = { ...input.employees[0], activeFrom: input.startDate, offMode: "FIXED", fixedOffDays: [5, 6] };
  expect(findFixedHolidayRestConflicts(input)).toEqual([]);
  delete input.policy.planningProfile;
  expect(findFixedHolidayRestConflicts(input).map(conflict => conflict.date)).toEqual(["2026-11-07"]);
});

function lockedLongTurn(month = "2027-01"): EscalaInput {
  const input = newInput("01", "Loja", month, 42);
  const person = { ...fixture().employees[0], weeklyHours: 42 as const, shiftIds: ["long"] };
  input.simulation = true;
  input.policy.dailyLimitMinutes = 528;
  input.employees = [person];
  input.shifts = [
    {
      id: "long",
      name: "9h",
      segments: [
        { start: 480, end: 750, kind: "WORK" },
        { start: 750, end: 930, kind: "BREAK" },
        { start: 930, end: 1200, kind: "WORK" },
      ],
    },
  ];
  input.assignments = [{ employeeId: person.id, date: `${month}-04`, kind: "WORK", shiftId: "long", locked: true }];
  return input;
}

describe("necessary generation conflicts", () => {
  it("points to the separate meal rule for a preserved FPRE136 partial clock", () => {
    const input = fixture();
    input.demands = [];
    input.generationMode = "REST_ONLY";
    input.simulation = true;
    input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    input.shifts = [{ id: "short", name: "6h", segments: [{ kind: "WORK", start: 420, end: 780 }] }];
    input.employees[0] = {
      ...input.employees[0],
      shiftIds: ["short"],
      fixedImportedShiftId: "short",
      simulationDailyMinutes: 360,
      sourceSchedule: { report: "FPRE136", code: "1", description: "Original", weekday: "00:00-00:00 / 07:00-13:00", saturday: "00:00-00:00" },
    };
    expect(findGenerationConflicts(input)).toEqual([
      expect.objectContaining({
        code: "IMPORTED_PARTIAL_MEAL_REQUIRED",
        target: "rules",
        employeeId: "p1",
        message: expect.stringContaining("Intervalos de jornadas curtas"),
      }),
    ]);
    input.policy.allowShortMealSimulation = true;
    expect(findGenerationConflicts(input)).toEqual([]);
  });

  it("proves required coverage above the available weekly hours without blaming locks", () => {
    const input = fixture(),
      before = JSON.stringify(input);
    expect(findGenerationConflicts(input)).toEqual([
      expect.objectContaining({
        code: "COVERAGE_WEEKLY_CAPACITY",
        target: "coverage",
        sector: "Loja",
        role: "Repositor",
        message: expect.stringContaining("56h00"),
      }),
    ]);
    expect(findGenerationConflicts(input)[0].message).toContain("40h00");
    expect(JSON.stringify(input)).toBe(before);
  });
  it("uses the maximum concurrent minimum, not the sum of overlapping rows", () => {
    const input = fixture();
    input.demands = input.demands.filter(demand => demand.date <= addDays(input.startDate, 4));
    input.demands.push(...input.demands.map(demand => ({ ...demand, id: `${demand.id}-duplicate` })));
    expect(findGenerationConflicts(input)).toEqual([]);
  });
  it("never promotes estimates, zeros or a global legacy confirmation into a hard requirement", () => {
    const input = fixture();
    input.policy.coverageReview = "CONFIRMED";
    input.demands = input.demands.map((demand, index) => (index % 2 ? { ...demand, minimum: 0 } : { ...demand, estimated: true }));
    expect(findGenerationConflicts(input)).toEqual([]);
  });
  it.each(["MISSING", "UNTIMED"] as const)("does not invent hourly coverage for %s", mode => {
    const input = fixture();
    input.employees[0].scheduleMode = mode;
    expect(findGenerationConflicts(input)[0].message).toContain("0h00");
  });
  it("does not count excluded workers or unavailable absence days", () => {
    const input = fixture();
    input.employees.push({ ...input.employees[0], id: "excluded", planningEnabled: false });
    input.assignments = dateRange(input.startDate, addDays(input.startDate, 6)).map(date => ({ employeeId: "p1", date, kind: "ABSENCE" }));
    expect(findGenerationConflicts(input)[0].message).toContain("0h00");
  });
  it("does not count paid breaks as service capacity", () => {
    const input = fixture();
    input.shifts[0].segments = [
      { start: 480, end: 900, kind: "WORK" },
      { start: 900, end: 960, kind: "PAID_BREAK" },
    ];
    expect(findGenerationConflicts(input)[0].message).toContain("35h00");
  });
  it("allows possible overnight coverage carried into the civil week", () => {
    const input = fixture();
    input.shifts[0].segments = [{ start: 1320, end: 1800, kind: "WORK" }];
    input.demands = dateRange(input.startDate, addDays(input.startDate, 4)).map(date => ({
      id: date,
      date,
      sector: "Loja",
      role: "Repositor",
      start: 0,
      end: 528,
      minimum: 1,
    }));
    expect(findGenerationConflicts(input)).toEqual([]);
  });
  it("consolidates repeating weeks and selects a visible-month date for recovery", () => {
    const input = fixture();
    input.demands = dateRange(input.startDate, input.endDate).flatMap(date =>
      input.shifts[0].segments
        .filter(segment => segment.kind === "WORK")
        .map((segment, index) => ({ id: `${date}-${index}`, date, sector: "Loja", role: "Repositor", start: segment.start, end: segment.end, minimum: 1 })),
    );
    const conflicts = findGenerationConflicts(input);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].date).toBe("2026-11-02");
    expect(conflicts[0].message).toContain("6 semanas");
  });
  it("identifies a locked workday that contradicts an approved fixed rest day, but ignores repairable unlocked work", () => {
    const input = fixture();
    input.demands = [];
    input.employees[0].offMode = "FIXED";
    input.employees[0].fixedOffDays = [5, 6];
    input.assignments = [{ employeeId: "p1", date: "2026-10-31", kind: "WORK", shiftId: input.shifts[0].id, locked: true }];
    expect(findGenerationConflicts(input)).toEqual([
      expect.objectContaining({ code: "LOCKED_WORK_ON_FIXED_REST", target: "team", employeeId: "p1", date: "2026-10-31" }),
    ]);
    input.assignments[0].locked = false;
    expect(findGenerationConflicts(input)).toEqual([]);
  });

  it("points out a locked 9h shift when the mixed regime is removed, without changing the draft", () => {
    const input = lockedLongTurn();
    const before = structuredClone(input);
    const conflicts = findGenerationConflicts(input);
    expect(conflicts).toEqual([
      expect.objectContaining({
        code: "LOCKED_9H_SHIFT_OVER_DAILY_LIMIT",
        target: "team",
        employeeId: "p1",
        date: "2027-01-04",
        message: expect.stringContaining("Pessoa sintética tem um horário de 9h bloqueado em 04/01/2027"),
      }),
    ]);
    expect(conflicts[0].message).toContain("reative a jornada mista no setor Loja");
    expect(conflicts[0].message).toContain("aprovador");
    expect(input).toEqual(before);
    expect(findGenerationConflicts({ ...input, mixed42Sectors: ["Loja"] })).toEqual([]);
  });

  it("does not blame a custom 9h shift within the ordinary daily cap", () => {
    const input = lockedLongTurn("2026-11");
    input.policy.dailyLimitMinutes = 600;
    expect(findGenerationConflicts(input)).toEqual([]);
  });

  it("does not suggest reactivating a mixed regime that is not eligible", () => {
    const input = lockedLongTurn();
    input.defaultWeeklyHours = 40;
    expect(findGenerationConflicts(input)[0].message).not.toContain("reative");
  });
});
