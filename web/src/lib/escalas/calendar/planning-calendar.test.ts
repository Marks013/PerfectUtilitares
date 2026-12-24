import { describe, expect, it } from "vitest";
import {
  planningCompetence,
  planningMonthPeriod,
  planningPeriodForMonth,
  planningWeekEnd,
  planningWeeks,
  planningWeekStart,
  planningWeekStartsOn,
  type PlanningCalendar,
  type PlanningPeriod,
  type PlanningWeek,
  type PlanningWeekStartsOn,
} from "./planning-calendar";
import { visibleDates } from "../dates";

const sunday: PlanningCalendar = { planningWeekStartsOn: "SUNDAY" };

describe("planning calendar in the standard quality gate", () => {
  it("preserves absent metadata and gives Sunday to its own week only when selected", () => {
    expect(planningWeekStartsOn()).toBe("MONDAY");
    expect(planningWeekStart("2026-12-13")).toBe("2026-12-07");
    expect(planningWeekEnd("2026-12-13")).toBe("2026-12-13");
    expect(planningWeekStart("2026-12-13", sunday)).toBe("2026-12-13");
    expect(planningWeekEnd("2026-12-13", sunday)).toBe("2026-12-19");
    expect(planningWeeks({ startDate: "2026-12-07", endDate: "2026-12-13" })).toHaveLength(1);
    expect(planningMonthPeriod("2026-12")).toEqual({ startDate: "2026-11-30", endDate: "2027-01-03" });
    expect(planningWeeks({ startDate: "2026-11-29", endDate: "2027-01-02", ...sunday }).map(week => week.dates.length)).toEqual([7, 7, 7, 7, 7]);
    expect(planningWeekStartsOn(Object.create(null))).toBe("MONDAY");
  });

  it("rejects malformed metadata instead of selecting a different convention", () => {
    for (const value of [
      null,
      false,
      0,
      "",
      "SUNDAY",
      [],
      new Date(),
      new Map(),
      Object.create({ planningWeekStartsOn: "SUNDAY" }),
      { planningWeekStartsOn: "SATURDAY" },
    ]) {
      const invalid = value as unknown as PlanningCalendar;
      expect(() => planningWeekStartsOn(invalid)).toThrow();
      expect(() => planningMonthPeriod("2026-12", invalid)).toThrow();
    }
  });

  it.each([
    ["2027-01", "2026-12-27", "2027-02-06", 6],
    ["2026-02", "2026-02-01", "2026-02-28", 4],
  ] as const)("expands %s without shifting employee dates", (month, startDate, endDate, count) => {
    const period: PlanningPeriod = planningMonthPeriod(month, sunday);
    expect(period).toEqual({ startDate, endDate });
    const input = Object.freeze({ ...period, ...sunday });
    const weeks: PlanningWeek[] = planningWeeks(input);
    expect(weeks).toHaveLength(count);
    const days = weeks.flatMap(week => week.dates);
    expect(new Set(days).size).toBe(7 * count);
    expect(days[0]).toBe(startDate);
    expect(days.at(-1)).toBe(endDate);
  });

  it("keeps civil arithmetic valid at its boundaries without widening planning horizons", () => {
    expect(planningWeekStart("1900-01-01", sunday)).toBe("1899-12-31");
    expect(planningWeekEnd("1900-01-01", sunday)).toBe("1900-01-06");
    expect(planningWeekEnd("2099-12-31", sunday)).toBe("2100-01-02");
    for (const [startDate, endDate] of [
      ["1999-12-26", "2000-01-01"],
      ["2026-12-07", "2026-12-13"],
      ["2026-12-06", "2026-12-11"],
      ["2026-12-06", "2027-01-23"],
      ["2026-12-13", "2026-12-06"],
    ]) {
      expect(() => planningWeeks({ startDate, endDate, ...sunday })).toThrow();
    }
    const conventions: PlanningWeekStartsOn[] = ["MONDAY", "SUNDAY"];
    for (const planningWeekStartsOn of conventions)
      for (const month of ["2000-01", "2099-12"]) {
        expect(() => planningMonthPeriod(month, { planningWeekStartsOn })).toThrow();
      }
  });

  it("rejects impossible dates and noncanonical input strings", () => {
    for (const value of [null, 20261201, "2026-02-29", "2026-13-01", "2026-12-01\n", "2026-1-01"]) {
      expect(() => planningWeekStart(value as string, sunday)).toThrow();
    }
    for (const value of [null, 202612, "2026-2", "2026-13", "2026-12\n", "2100-01"]) {
      expect(() => planningMonthPeriod(value as string, sunday)).toThrow();
    }
  });
});

it("clips both edge weeks without importing neighbouring days, including leap years", () => {
  const sunday = { planningWeekStartsOn: "SUNDAY" as const };
  for (const [month, end, opening, closing] of [
    ["2027-01", 31, 2, 1],
    ["2028-02", 29, 5, 3],
  ] as const) {
    const period = { ...sunday, startDate: `${month}-01`, endDate: `${month}-${end}` };
    const weeks = planningWeeks(period);
    expect(weeks[0].dates).toHaveLength(opening);
    expect(weeks.at(-1)?.dates).toHaveLength(closing);
    expect(weeks.flatMap(week => week.dates)).toHaveLength(end);
    expect(planningWeekStart(period.startDate, period)).toBe(period.startDate);
    expect(planningWeekEnd(period.endDate, period)).toBe(period.endDate);
  }
});

it.each([
  ["2027-01", "2026-12-21", "2027-01-20", [6, 7, 7, 7, 4]],
  ["2027-02", "2027-01-21", "2027-02-20", [3, 7, 7, 7, 7]],
  ["2028-03", "2028-02-21", "2028-03-20", [6, 7, 7, 7, 2]],
] as const)("recognizes payroll competence %s while keeping its real dates", (month, startDate, endDate, lengths) => {
  const period = { ...planningPeriodForMonth(month, "PAYROLL_21_20"), ...sunday };
  expect(period).toEqual({ ...sunday, startDate, endDate, periodMode: "PAYROLL_21_20" });
  expect(planningCompetence(period)).toBe(month);
  expect(planningWeeks(period).map(week => week.dates.length)).toEqual(lengths);
  expect(visibleDates(period)).toEqual(planningWeeks(period).flatMap(week => week.dates));
  expect(planningWeekStart(startDate, period)).toBe(startDate);
  expect(planningWeekEnd(endDate, period)).toBe(endDate);
});

it("preserves civil and legacy competence and rejects a forged payroll horizon", () => {
  expect(planningPeriodForMonth("2028-02")).toEqual({ startDate: "2028-02-01", endDate: "2028-02-29" });
  expect(planningCompetence({ ...planningMonthPeriod("2027-01", sunday), ...sunday })).toBe("2027-01");
  expect(planningCompetence({ startDate: "2027-02-07", endDate: "2027-02-13", ...sunday })).toBeUndefined();
  expect(() => planningPeriodForMonth("2000-01", "PAYROLL_21_20")).toThrow();
  expect(() => planningWeeks({ startDate: "2027-01-21", endDate: "2027-02-21", periodMode: "PAYROLL_21_20", ...sunday })).toThrow();
});
