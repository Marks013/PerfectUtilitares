import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { describe, expect, it } from "vitest";
import { dayOfWeek, visibleDates } from "../dates";
import { newLegacyInput } from "../calendar/legacy-calendar-test-fixture";
import { inheritMonthlyPattern } from "./monthly-pattern";
import { monthlySolverHints } from "./monthly-solver-hints";
import type { EscalaAssignment, EscalaInput, EscalaShift } from "../types";

const clock: EscalaShift = {
  id: "previous-clock",
  name: "Anterior",
  segments: [
    { start: 480, end: 720, kind: "WORK" },
    { start: 720, end: 810, kind: "BREAK" },
    { start: 810, end: 1050, kind: "WORK" },
  ],
};

function setup(rest: (date: string, offset: number) => boolean = date => [4, 6].includes(dayOfWeek(date))) {
  const source = newLegacyInput("07", "Loja", "2026-11", 40);
  const target = newLegacyInput("07", "Loja", "2026-12", 40);
  source.policy = { ...source.policy, holidayDates: [], closedDates: [], authorizedHolidayDates: [], paidHolidayDates: [] };
  target.policy = { ...target.policy, holidayDates: [], closedDates: [], authorizedHolidayDates: [], paidHolidayDates: [] };
  source.shifts = [clock];
  target.shifts = [{ ...clock, id: "approved-clock", name: "Atual" }];
  source.employees = [{ ...newEmployee(40, clock.id), id: "previous", registration: "0007", sector: "Caixa", offMode: "FIXED", fixedOffDays: [4, 6] }];
  target.employees = [{ ...newEmployee(40, "approved-clock"), id: "current", registration: "0007", sector: "Caixa", offMode: "FIXED", fixedOffDays: [4, 6] }];
  source.assignments = visibleDates(source).map((date, offset) =>
    rest(date, offset)
      ? { employeeId: "previous", date, kind: "OFF", locked: true }
      : { employeeId: "previous", date, kind: "WORK", shiftId: clock.id, locked: true },
  );
  target.assignments = [];
  return { source, target };
}

function on(input: EscalaInput, date: string) {
  return input.assignments.find(item => item.date === date);
}

describe("monthly operational pattern", () => {
  it("does not let December's legacy 6×1 shifts veto learning the imported 5×2 pattern for January", () => {
    const source = newInput("07", "Loja", "2026-12", 40);
    const target = newInput("07", "Loja", "2027-01", 40);
    const legacyClock = {
      ...clock,
      id: "legacy-clock",
      segments: clock.segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 })),
    };
    source.shifts = [clock, legacyClock];
    target.shifts = [clock];
    const prior = {
      ...newEmployee(40, clock.id),
      id: "previous",
      registration: "0007",
      activeFrom: "2026-12-01",
      offMode: "FIXED" as const,
      fixedOffDays: [4, 6],
    };
    source.employees = [prior];
    target.employees = [{ ...prior, id: "current" }];
    const dates = visibleDates(source);
    source.scheduleWorkbookDates = dates.filter(date => date >= "2026-12-13");
    source.assignments = source.scheduleWorkbookDates.map(date =>
      [4, 6].includes(dayOfWeek(date)) ? { employeeId: prior.id, date, kind: "OFF" } : { employeeId: prior.id, date, kind: "WORK", shiftId: clock.id },
    );
    const historical: EscalaAssignment[] = dates
      .filter(date => date < "2026-12-13")
      .map(date =>
        dayOfWeek(date) === 6 ? { employeeId: prior.id, date, kind: "OFF" } : { employeeId: prior.id, date, kind: "WORK", shiftId: legacyClock.id },
      );
    const withHistory = { ...source, assignments: [...historical, ...source.assignments] };

    const expected = inheritMonthlyPattern(target, source);
    expect(on(expected, "2027-01-03")).toMatchObject({ kind: "OFF", monthlyCarry: true });
    expect(on(expected, "2027-01-05")).toMatchObject({ kind: "WORK", shiftId: clock.id, monthlyCarry: true });
    const variableTarget = { ...target, employees: [{ ...target.employees[0], offMode: "VARIABLE" as const, fixedOffDays: [] }] };
    const variableSource = { ...source, employees: [{ ...prior, offMode: "VARIABLE" as const, fixedOffDays: [] }] };
    const expectedHints = monthlySolverHints(variableTarget, variableSource);
    expect(expectedHints.clocks.get("current")).toBeDefined();
    expect(expectedHints.restDays.get("current")).toContain(6);

    expect(inheritMonthlyPattern(target, withHistory)).toEqual(expected);
    expect(monthlySolverHints(variableTarget, { ...variableSource, assignments: withHistory.assignments })).toEqual(expectedHints);
  });

  it("projects only visible blank days by unique registration and reuses exact approved geometry", () => {
    const { source, target } = setup();
    target.generationMode = "REST_ONLY";
    const existing: EscalaAssignment = { employeeId: "current", date: "2026-12-04", kind: "ABSENCE", absenceSource: "MANUAL", locked: true };
    target.assignments = [existing];
    const next = inheritMonthlyPattern(target, source);
    expect(next.assignments).toHaveLength(31);
    expect(on(next, "2026-12-01")).toEqual({
      employeeId: "current",
      date: "2026-12-01",
      kind: "WORK",
      shiftId: "approved-clock",
      locked: false,
      monthlyCarry: true,
    });
    expect(on(next, "2026-12-06")).toEqual({ employeeId: "current", date: "2026-12-06", kind: "OFF", locked: false, monthlyCarry: true });
    expect(on(next, existing.date)).toBe(existing);
    expect(next.assignments.every(day => day.date.startsWith("2026-12"))).toBe(true);
    expect(next.shifts).toBe(target.shifts);
    expect(next.employees).toBe(target.employees);
    expect(target.assignments).toEqual([existing]);
  });

  it("continues the 14-day phase and refuses inconsistent or under-observed alternation", () => {
    const { source, target } = setup((date, offset) => dayOfWeek(date) === 4 || offset % 14 === 0);
    target.employees[0].offMode = "VARIABLE";
    target.employees[0].fixedOffDays = [];
    const next = inheritMonthlyPattern(target, source);
    expect(on(next, "2026-12-06")?.kind).toBe("WORK");
    expect(on(next, "2026-12-13")?.kind).toBe("OFF");
    const underObserved = { ...source, assignments: source.assignments.filter(day => day.date !== "2026-11-08") };
    expect(inheritMonthlyPattern(target, underObserved)).toBe(target);
    const conflicting = {
      ...source,
      assignments: source.assignments.map(day => (day.date === "2026-11-22" ? { ...day, kind: "OFF" as const, shiftId: undefined } : day)),
    };
    expect(inheritMonthlyPattern(target, conflicting)).toBe(target);
  });

  it("records coinciding holiday and rest only where lawful and protects existing rows", () => {
    const { source, target } = setup();
    target.policy.holidayDates = ["2026-12-04", "2026-12-18", "2026-12-25"];
    target.policy.closedDates = target.policy.paidHolidayDates = ["2026-12-25"];
    target.policy.holidayRestAllowed = false;
    target.assignments = [{ employeeId: "current", date: "2026-12-25", kind: "HOLIDAY", locked: true }];
    const next = inheritMonthlyPattern(target, source);
    expect(on(next, "2026-12-04")).toBeUndefined();
    expect(on(next, "2026-12-25")).toEqual({ ...target.assignments[0], monthlyCarry: true, carriedHolidayRest: true });
    expect(target.assignments[0]).not.toHaveProperty("carriedHolidayRest");
    const allowsRest = inheritMonthlyPattern({ ...target, policy: { ...target.policy, holidayRestAllowed: true } }, source);
    expect(on(allowsRest, "2026-12-18")).toMatchObject({ kind: "OFF", monthlyCarry: true, carriedHolidayRest: true });
  });

  it("keeps changed breaks, current fixed days, closures and the employment interval protected", () => {
    const { source, target } = setup();
    target.employees[0] = { ...target.employees[0], activeFrom: "2026-12-09", activeUntil: "2026-12-22", offMode: "FIXED", fixedOffDays: [0, 1] };
    target.policy.closedDates = ["2026-12-10"];
    const next = inheritMonthlyPattern(target, source);
    expect(on(next, "2026-12-09")?.kind).toBe("WORK");
    for (const date of ["2026-12-03", "2026-12-10", "2026-12-14", "2026-12-23"]) expect(on(next, date)).toBeUndefined();
    target.shifts[0] = { ...target.shifts[0], segments: [clock.segments[0], { ...clock.segments[1], end: 800 }, { ...clock.segments[2], start: 800 }] };
    expect(inheritMonthlyPattern(target, source).assignments.every(day => day.kind !== "WORK")).toBe(true);
  });

  it("ignores another branch, another month, duplicate registrations and hours-only generation", () => {
    const { source, target } = setup();
    const wrongBranch = { ...source, branchCode: "08" };
    const skippedMonth = newLegacyInput("07", "Loja", "2026-10", 40);
    const ambiguous = { ...source, employees: [...source.employees, { ...source.employees[0], id: "duplicate" }] };
    for (const unsuitable of [wrongBranch, skippedMonth, ambiguous]) expect(inheritMonthlyPattern(target, unsuitable)).toBe(target);
    const hoursOnly: EscalaInput = { ...target, generationMode: "HOURS_ONLY" };
    expect(inheritMonthlyPattern(hoursOnly, source)).toBe(hoursOnly);
  });

  it("inherits a proven weekly pattern despite the exceptional partial weeks of December 2026", () => {
    const source = newInput("07", "Loja", "2026-12", 40);
    const target = newInput("07", "Loja", "2027-01", 40);
    source.shifts = [clock];
    target.shifts = [{ ...clock, id: "approved-clock" }];
    source.employees = [
      { ...newEmployee(40, clock.id), id: "previous", registration: "0007", activeFrom: "2026-12-01", offMode: "FIXED", fixedOffDays: [4, 6] },
    ];
    target.employees = [{ ...source.employees[0], id: "current", shiftIds: ["approved-clock"] }];
    const extraRests = new Set(["2026-12-01", "2026-12-31"]);
    source.assignments = visibleDates(source).map(
      (date): EscalaAssignment =>
        [4, 6].includes(dayOfWeek(date)) || extraRests.has(date)
          ? { employeeId: "previous", date, kind: "OFF" }
          : { employeeId: "previous", date, kind: "WORK", shiftId: clock.id },
    );
    target.policy.holidayDates = target.policy.closedDates = target.policy.paidHolidayDates = ["2027-01-01"];
    const inherited = inheritMonthlyPattern(target, source);
    expect(on(inherited, "2027-01-01")).toMatchObject({ kind: "HOLIDAY", monthlyCarry: true, carriedHolidayRest: true });
    expect(on(inherited, "2027-01-03")).toMatchObject({ kind: "OFF", monthlyCarry: true });
    expect(on(inherited, "2027-01-05")).toMatchObject({ kind: "WORK", shiftId: "approved-clock", monthlyCarry: true });
    const absence: EscalaAssignment = { employeeId: "current", date: "2027-01-20", kind: "ABSENCE", absenceSource: "MANUAL", locked: true };
    const variable = { ...target, employees: [{ ...target.employees[0], offMode: "VARIABLE" as const, fixedOffDays: [] }], assignments: [absence] };
    const rotated = inheritMonthlyPattern(variable, source);
    expect(on(rotated, "2027-01-01")).toBeUndefined(); // Calendar supplies FE; a variable cycle does not turn it into FE*.
    expect(on(rotated, "2027-01-05")).toBeUndefined();
    expect(on(rotated, "2027-01-12")).toBeUndefined();
    expect(on(rotated, "2027-01-20")).toBe(absence);
    expect(on(rotated, "2027-01-21")).toMatchObject({ kind: "WORK", shiftId: "approved-clock", monthlyCarry: true });
    expect(on(rotated, "2027-01-31")).toMatchObject({ kind: "OFF", monthlyCarry: true });
    const legacySunday = {
      ...source,
      branchCode: "02",
      assignments: visibleDates(source).map(
        (date): EscalaAssignment =>
          [1, 5].includes(dayOfWeek(date)) ? { employeeId: "previous", date, kind: "OFF" } : { employeeId: "previous", date, kind: "WORK", shiftId: clock.id },
      ),
    };
    const sundayClosed = { ...target, branchCode: "02", restRulesVersion: 1 as const, employees: [{ ...target.employees[0], fixedOffDays: [1, 5] }] };
    const branch = inheritMonthlyPattern(sundayClosed, legacySunday);
    expect(on(branch, "2027-01-02")).toBeUndefined();
    expect(on(branch, "2027-01-03")).toBeUndefined();
    expect(on(branch, "2027-01-04")).toMatchObject({ kind: "WORK", shiftId: "approved-clock" });
    const conflicting = {
      ...source,
      assignments: source.assignments.map(day => (day.date === "2026-12-08" ? { employeeId: "previous", date: day.date, kind: "OFF" as const } : day)),
    };
    const underObserved = { ...source, assignments: source.assignments.filter(day => !["2026-12-06", "2026-12-13"].includes(day.date)) };
    for (const inconclusiveCycle of [conflicting, underObserved]) {
      const next = inheritMonthlyPattern(target, inconclusiveCycle);
      expect(on(next, "2027-01-05")).toBeUndefined(); // No complete rotation was proven.
      expect(on(next, "2027-01-08")).toMatchObject({ kind: "OFF", monthlyCarry: true }); // Explicit, evidenced weekday survives.
    }
    const following = newInput("07", "Loja", "2027-02", 40);
    following.shifts = target.shifts;
    following.employees = target.employees;
    const JanuaryWithException = {
      ...target,
      assignments: visibleDates(target).map(
        (date): EscalaAssignment =>
          [4, 6].includes(dayOfWeek(date)) || date === "2027-01-02"
            ? { employeeId: "current", date, kind: "OFF" }
            : { employeeId: "current", date, kind: "WORK", shiftId: "approved-clock" },
      ),
    };
    const followingResult = inheritMonthlyPattern(following, JanuaryWithException);
    expect(on(followingResult, "2027-02-05")).toMatchObject({ kind: "OFF", monthlyCarry: true });
    expect(on(followingResult, "2027-02-06")).toBeUndefined();
  });

  it.each([true, false])("carries proven fixed weekends from the December cutover (workbook dates: %s)", hasWorkbookDates => {
    const source = newInput("01", "Matriz", "2026-12", 40);
    const target = newInput("01", "Matriz", "2027-01", 40);
    const prior = {
      ...newEmployee(40, clock.id),
      id: "previous",
      registration: "0001",
      activeFrom: "2026-12-01",
      offMode: "FIXED" as const,
      fixedOffDays: [5, 6],
    };
    source.employees = [prior];
    target.employees = [{ ...prior, id: "current" }];
    source.shifts = target.shifts = [clock];
    source.policy = {
      ...source.policy,
      planningProfile: "FIXED_WEEKEND_ENTRY_ONLY",
      holidayDates: ["2026-12-25"],
      paidHolidayDates: ["2026-12-25"],
      closedDates: ["2026-12-25"],
    };
    target.policy = { ...target.policy, holidayDates: ["2027-01-01"], paidHolidayDates: ["2027-01-01"], closedDates: ["2027-01-01"] };
    const newRegimeDays = visibleDates(source).filter(date => date >= "2026-12-13");
    if (hasWorkbookDates) source.scheduleWorkbookDates = newRegimeDays;
    source.assignments = newRegimeDays.map(
      (date): EscalaAssignment =>
        date === "2026-12-25"
          ? { employeeId: prior.id, date, kind: "HOLIDAY" }
          : dayOfWeek(date) >= 5
            ? { employeeId: prior.id, date, kind: "OFF" }
            : { employeeId: prior.id, date, kind: "WORK", shiftId: clock.id },
    );
    source.assignments.push(...["2026-12-05", "2026-12-12"].map((date): EscalaAssignment => ({ employeeId: prior.id, date, kind: "WORK", shiftId: clock.id })));
    const absence: EscalaAssignment = { employeeId: "current", date: "2027-01-09", kind: "ABSENCE", absenceSource: "MANUAL", locked: true };
    const holiday: EscalaAssignment = { employeeId: "current", date: "2027-01-01", kind: "HOLIDAY", locked: true };
    target.assignments = [absence, holiday];

    const next = inheritMonthlyPattern(target, source);
    expect(on(next, "2027-01-02")).toMatchObject({ kind: "OFF", monthlyCarry: true });
    expect(on(next, "2027-01-03")).toMatchObject({ kind: "OFF", monthlyCarry: true });
    expect(on(next, absence.date)).toBe(absence);
    expect(on(next, holiday.date)).toBe(holiday);
    expect(next.assignments.filter(day => day.monthlyCarry).every(day => day.kind === "OFF" && dayOfWeek(day.date) >= 5)).toBe(true);
    expect(target.assignments).toEqual([absence, holiday]);

    const conflicting = {
      ...source,
      assignments: source.assignments.map((day): EscalaAssignment => (day.date === "2026-12-19" ? { ...day, kind: "WORK", shiftId: clock.id } : day)),
    };
    const afterConflict = inheritMonthlyPattern(target, conflicting);
    expect(on(afterConflict, "2027-01-02")).toBeUndefined();
    expect(on(afterConflict, "2027-01-03")).toMatchObject({ kind: "OFF" });
  });

  it("does not extend a proven legacy weekday rest or weekend work into a fixed-weekend draft", () => {
    const { source, target } = setup();
    source.branchCode = target.branchCode = "01";
    source.policy.planningProfile = target.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    target.employees[0].fixedOffDays = [5, 6];

    const next = inheritMonthlyPattern(target, source);
    expect(on(next, "2026-12-04")).toBeUndefined();
    expect(on(next, "2026-12-05")).toBeUndefined();
    expect(on(next, "2026-12-06")).toMatchObject({ kind: "OFF", monthlyCarry: true });
    expect(on(next, "2026-12-07")).toMatchObject({ kind: "WORK", shiftId: "approved-clock", monthlyCarry: true });
  });
});
