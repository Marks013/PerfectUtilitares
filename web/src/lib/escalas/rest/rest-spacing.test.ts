import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "../../../components/escalas/workspace/workspace-model";
import { regularRestQuality } from "./rest-spacing";
import { validateEscala } from "../validation/validation";

function fixture() {
  const input = newInput("11", "Teste", "2026-11", 42);
  input.restRulesVersion = 1;
  const person = {
    ...newEmployee(42),
    id: "one",
    registration: "one",
    name: "Pessoa",
    sector: "Loja",
    role: "Encarregado",
    scheduleMode: "UNTIMED" as const,
    activeFrom: "2020-01-01",
  };
  input.employees = [person];
  input.assignments = ["2026-11-08", "2026-11-09", "2026-11-10"].map(date => ({ employeeId: person.id, date, kind: "OFF" as const }));
  return { input, person };
}

describe("regular variable rest spacing", () => {
  it("blocks Sunday/Monday/Tuesday within a Sunday-start week", () => {
    const { input, person } = fixture();
    expect(regularRestQuality(input, person)).toEqual({ adjacentPairs: 2, longWindows: ["2026-11-08"], boundaryTriples: [] });
    expect(validateEscala(input).issues.some(issue => issue.code === "CONSECUTIVE_REST_LIMIT" && issue.severity === "ERROR")).toBe(true);
  });
  it.each(["ABSENCE", "HOLIDAY", "DUTY"] as const)("does not turn %s into an ordinary rest", kind => {
    const { input, person } = fixture();
    input.assignments = input.assignments.map(record => (record.date === "2026-11-09" ? { ...record, kind } : record));
    expect(regularRestQuality(input, person)).toEqual({ adjacentPairs: 0, longWindows: [], boundaryTriples: [] });
  });
  it("counts an approved holiday in a rest run while keeping that day protected", () => {
    const { input, person } = fixture();
    input.assignments = input.assignments.map(record =>
      record.date === "2026-11-09" ? { ...record, kind: "HOLIDAY", holidayRestApproved: true, locked: true } : { ...record, locked: false },
    );
    expect(regularRestQuality(input, person)).toEqual({ adjacentPairs: 2, longWindows: ["2026-11-08"], boundaryTriples: [] });
    expect(input.assignments.find(day => day.date === "2026-11-09")).toMatchObject({ kind: "HOLIDAY", locked: true, holidayRestApproved: true });
  });
  it("preserves an entirely locked window but rejects an avoidable unlocked third day", () => {
    const { input, person } = fixture();
    input.assignments = input.assignments.map(record => ({ ...record, locked: true }));
    expect(regularRestQuality(input, person).longWindows).toEqual([]);
    input.assignments[2].locked = false;
    expect(regularRestQuality(input, person).longWindows).toEqual(["2026-11-08"]);
  });
  it("counts known published boundary rests, without rejecting pure historical runs", () => {
    const { input, person } = fixture();
    input.startDate = "2026-11-09";
    input.assignments = input.assignments.filter(record => record.date >= input.startDate);
    person.history = [{ employeeId: person.id, date: "2026-11-08", kind: "OFF" }];
    expect(regularRestQuality(input, person).longWindows).toEqual(["2026-11-08"]);
    input.startDate = "2026-11-11";
    person.history = ["2026-11-08", "2026-11-09", "2026-11-10"].map(date => ({ employeeId: person.id, date, kind: "OFF" }));
    input.assignments = [];
    expect(regularRestQuality(input, person).longWindows).toEqual([]);
  });
  it("does not rewrite an explicitly fixed rest arrangement", () => {
    const { input, person } = fixture();
    person.offMode = "MIXED";
    person.fixedOffDays = [0];
    expect(regularRestQuality(input, person)).toEqual({ adjacentPairs: 0, longWindows: [], boundaryTriples: [] });
  });
  it("does not accept holiday approval from attendance history", () => {
    const { input, person } = fixture();
    input.startDate = "2026-11-09";
    input.assignments = input.assignments.filter(day => day.date >= input.startDate);
    person.history = [{ employeeId: person.id, date: "2026-11-08", kind: "HOLIDAY", holidayRestApproved: true }];
    expect(regularRestQuality(input, person).longWindows).toEqual([]);
    person.planningHistory = [...person.history];
    expect(regularRestQuality(input, person).longWindows).toEqual(["2026-11-08"]);
  });
  it("allows a requested pair but not three automatic rests", () => {
    const { input, person } = fixture();
    person.offPattern = "CONSECUTIVE";
    expect(regularRestQuality(input, person).adjacentPairs).toBe(0);
    expect(regularRestQuality(input, person).longWindows).toEqual(["2026-11-08"]);
  });
  it("does not apply a new planning criterion to a published snapshot", () => {
    const { input } = fixture();
    expect(validateEscala(input, { publishedSnapshot: true }).issues.some(issue => issue.code === "CONSECUTIVE_REST_LIMIT")).toBe(false);
  });

  it.each([
    ["2026-12-25", "2026-12-26", "2026-12-27"],
    ["2026-12-26", "2026-12-27", "2026-12-28"],
  ])("warns without blocking exactly three OFF across the Sunday boundary (%s to %s and %s)", (first, second, third) => {
    const { person } = fixture(),
      input = newInput("02", "Teste", "2026-12", 42);
    input.restRulesVersion = 3;
    input.employees = [person];
    input.assignments = [first, second, third].map(date => ({ employeeId: person.id, date, kind: "OFF" }));
    input.scheduleWorkbookDates = [third];
    expect(regularRestQuality(input, person)).toMatchObject({ longWindows: [], boundaryTriples: [first] });
    const result = validateEscala(input, { workbookReview: true });
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: "CONSECUTIVE_REST_WEEK_BOUNDARY", severity: "WARNING", date: first, periodEnd: third }),
    );
    expect(result.issues.some(issue => issue.code === "CONSECUTIVE_REST_LIMIT")).toBe(false);
    expect(validateEscala(input, { publishedSnapshot: true }).issues.some(issue => issue.code === "CONSECUTIVE_REST_WEEK_BOUNDARY")).toBe(false);
  });

  it("does not use a locked triple to admit a fourth day across the boundary", () => {
    const { input, person } = fixture();
    input.assignments = ["2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09"].map((date, i) => ({
      employeeId: person.id,
      date,
      kind: "OFF",
      locked: i !== 3,
    }));
    const quality = regularRestQuality(input, person);
    expect(quality.boundaryTriples).toEqual([]);
    expect(quality.longWindows).not.toHaveLength(0);
    expect(validateEscala(input).issues).toContainEqual(expect.objectContaining({ code: "CONSECUTIVE_REST_LIMIT", severity: "ERROR" }));
  });

  it("prefers current workbook workdays over stale overlapping future OFF records", () => {
    const { input, person: basePerson } = fixture();
    const shiftId = input.shifts[0]?.id;
    if (!shiftId) throw new Error("Horário de teste ausente.");
    const person = { ...basePerson, scheduleMode: "TIMED" as const, shiftIds: [shiftId] };
    input.employees = [person];
    input.assignments = [
      { employeeId: person.id, date: "2026-11-08", kind: "OFF" },
      { employeeId: person.id, date: "2026-11-09", kind: "OFF" },
      { employeeId: person.id, date: "2026-11-10", kind: "WORK", shiftId },
      { employeeId: person.id, date: "2026-11-11", kind: "WORK", shiftId },
    ];
    person.planningFuture = [
      { employeeId: person.id, date: "2026-11-10", kind: "OFF" },
      { employeeId: person.id, date: "2026-11-11", kind: "OFF" },
    ];
    expect(regularRestQuality(input, person)).toMatchObject({ longWindows: [], boundaryTriples: [] });
    expect(validateEscala(input).issues.some(issue => ["CONSECUTIVE_REST_LIMIT", "OFF_OCCUPIED"].includes(issue.code))).toBe(false);
  });

  it("counts the current 5x2 grid instead of overlapping future OFF records", () => {
    const { input, person } = fixture();
    person.scheduleMode = "UNTIMED";
    person.shiftIds = [];
    input.startDate = "2026-11-08";
    input.endDate = "2026-11-14";
    input.assignments = [
      ...["2026-11-08", "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12"].map(date => ({ employeeId: person.id, date, kind: "DUTY" as const })),
      ...["2026-11-13", "2026-11-14"].map(date => ({ employeeId: person.id, date, kind: "OFF" as const })),
    ];
    person.planningFuture = ["2026-11-08", "2026-11-09"].map(date => ({ employeeId: person.id, date, kind: "OFF" as const }));
    expect(validateEscala(input).issues.some(issue => issue.code === "FIVE_BY_TWO")).toBe(false);
  });

  it("keeps a current closed-holiday mark when future continuity overlaps that date", () => {
    const { input, person: basePerson } = fixture();
    const shiftId = input.shifts[0]?.id;
    if (!shiftId) throw new Error("Horário de teste ausente.");
    const person = { ...basePerson, scheduleMode: "TIMED" as const, shiftIds: [shiftId] };
    input.employees = [person];
    input.startDate = "2026-12-20";
    input.endDate = "2026-12-26";
    input.policy = {
      ...input.policy,
      calendarMode: "MANUAL",
      holidayDates: ["2026-12-25"],
      closedDates: ["2026-12-25"],
      authorizedHolidayDates: [],
      paidHolidayDates: [],
    };
    input.assignments = [
      { employeeId: person.id, date: "2026-12-20", kind: "OFF" },
      ...["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"].map(date => ({ employeeId: person.id, date, kind: "WORK" as const, shiftId })),
      { employeeId: person.id, date: "2026-12-25", kind: "HOLIDAY" },
      { employeeId: person.id, date: "2026-12-26", kind: "OFF" },
    ];
    person.planningFuture = [{ employeeId: person.id, date: "2026-12-25", kind: "OFF" }];
    expect(validateEscala(input).issues.some(issue => ["FIVE_BY_TWO", "WEEKLY_MINUTES"].includes(issue.code))).toBe(false);
  });

  it("uses the actual week convention instead of treating every Sunday as a boundary", () => {
    const { input, person } = fixture();
    input.planningWeekStartsOn = "MONDAY";
    expect(regularRestQuality(input, person)).toMatchObject({ longWindows: [], boundaryTriples: ["2026-11-08"] });
  });
});
