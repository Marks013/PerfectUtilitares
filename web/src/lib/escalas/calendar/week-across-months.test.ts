import { describe, expect, it } from "vitest";
import { publishedPlanningContext } from "./continuity";
import { dateRange } from "../dates";
import type { EscalaEmployee, EscalaInput } from "../types";
import { validateSavedEscala } from "../validation/validation";

// The week of 27/12/2026 to 02/01/2027 closes on 01/01. Both months must count the same days and hours.
const first = "2026-12-27",
  last = "2027-01-02",
  newYear = "2027-01-01";

const person: EscalaEmployee = {
  id: "p1",
  registration: "001",
  name: "Pessoa 001",
  sector: "Reposição",
  role: "Repositor",
  activeFrom: "2026-12-01",
  weeklyHours: 42,
  shiftIds: ["day", "short"],
  scheduleMode: "TIMED",
  offMode: "VARIABLE",
  fixedOffDays: [],
  offPattern: "ANY",
  maxConsecutiveSundays: 1,
  sundayRestRule: "PROTECTIVE",
  preferredOffDays: [],
  historyKnown: false,
  history: [],
};

function months(offs: string[], shortDays: string[] = []): [EscalaInput, EscalaInput] {
  const grade: EscalaInput = {
    schemaVersion: 1,
    branchCode: "18",
    branchName: "Filial sintética",
    timeZone: "America/Sao_Paulo",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    visibleMonth: "2026-12",
    planningWeekStartsOn: "SUNDAY",
    defaultWeeklyHours: 42,
    policy: {
      source: "Política de teste",
      validFrom: "2026-01-01",
      validUntil: "2027-12-31",
      reviewed: true,
      reviewedBy: "Responsável de teste",
      weeklyLimit: 44,
      dailyLimitMinutes: 600,
      compensationAuthorized: true,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      calendarMode: "MANUAL",
      closedDates: [newYear],
      holidayDates: [newYear],
      paidHolidayDates: [newYear],
      authorizedHolidayDates: [],
      holidayRestAllowed: false,
      nightWorkReviewed: false,
    },
    employees: [person],
    shifts: [
      {
        id: "day",
        name: "Jornada de 8h24",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1044, kind: "WORK" },
        ],
      },
      { id: "short", name: "Jornada de 6h", segments: [{ start: 480, end: 840, kind: "WORK" }] },
    ],
    demands: [],
    assignments: dateRange(first, last).map(date =>
      date === newYear
        ? { employeeId: "p1", date, kind: "HOLIDAY" as const, locked: true }
        : offs.includes(date)
          ? { employeeId: "p1", date, kind: "OFF" as const }
          : { employeeId: "p1", date, kind: "WORK" as const, shiftId: shortDays.includes(date) ? "short" : "day" },
    ),
  };
  const december: EscalaInput = {
    ...grade,
    policy: { ...grade.policy, holidayDates: [], closedDates: [], paidHolidayDates: [] },
    assignments: grade.assignments.filter(day => day.date < newYear),
  };
  const january: EscalaInput = {
    ...grade,
    startDate: newYear,
    endDate: "2027-01-31",
    visibleMonth: "2027-01",
    assignments: grade.assignments.filter(day => day.date >= newYear),
  };
  return [december, january];
}

const verdict = (offs: string[], shortDays: string[] = []) => {
  const [december, january] = months(offs, shortDays);
  const views = [publishedPlanningContext(december, [january], [january]), publishedPlanningContext(january, [december], [december])];
  return views.map(view =>
    validateSavedEscala(view)
      .issues.filter(issue => (issue.code === "FIVE_BY_TWO" || issue.code === "WEEKLY_MINUTES" || issue.code === "WEEKLY_LIMIT") && issue.severity === "ERROR")
      .map(issue => issue.code)
      .sort(),
  );
};

const days = dateRange(first, last).filter(day => day !== newYear);
const pairs = days.flatMap((a, index) => days.slice(index + 1).map(b => [a, b]));

describe("semana entre dezembro e janeiro com feriado fechado em 01/01", () => {
  it.each(pairs)("duas folgas (%s e %s): os dois meses contam igual e aceitam", (a, b) => {
    const [december, january] = verdict([a, b]);
    expect(december).toEqual(january);
    expect(december).not.toContain("FIVE_BY_TWO");
  });

  it.each(days.map(day => [day]))("uma só folga (%s): os dois meses recusam igual", day => {
    const [december, january] = verdict([day]);
    expect(december).toEqual(january);
    expect(december).toContain("FIVE_BY_TWO");
  });

  it.each(days.map(day => [day]))("horário mais curto em %s não passa despercebido na soma das horas", day => {
    const [december, january] = verdict([days[0] === day ? days[1] : days[0], days[5] === day ? days[4] : days[5]].filter(rest => rest !== day).slice(0, 2), [
      day,
    ]);
    expect(december).toEqual(january);
  });
});
