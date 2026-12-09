import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { dateRange } from "./dates";
import { retainRestOnClosedHoliday } from "./schedule-workbook-planning-rules";

describe("dedicated rest preservation at closed holidays", () => {
  it.each([
    { from: "2027-08-09", holiday: "2027-08-15", official: false },
    { from: "2027-12-20", holiday: "2027-12-26", official: false },
    { from: "2022-12-19", holiday: "2022-12-25", official: true },
  ])("preserves an identifiable saved rest only when $holiday does not replace Sunday rest", ({ from, holiday, official }) => {
    const calendar = newInput("02", "Filial sintética", holiday.slice(0, 7), 42);
    calendar.policy.holidayDates = [holiday];
    calendar.policy.closedDates = [holiday];
    calendar.policy.paidHolidayDates = official ? [holiday] : [];
    const dates = dateRange(from, holiday);
    const person = { ...newEmployee(42, calendar.shifts[0].id), activeFrom: from };
    const rest = dates[1];
    const saved = retainRestOnClosedHoliday({
      calendar, person, fullWeeks: [{ dates }], importedDates: dates,
      requestedRests: new Set([holiday, dates[3]]), closedHolidays: new Set([holiday]), fixed: [],
      plannedKind: date => date === holiday ? "HOLIDAY" : date === dates[3] ? "OFF" : "WORK",
      savedDay: date => date === rest ? { date, employeeId: person.id, kind: "OFF" } : undefined,
    });
    expect([...saved]).toEqual(official ? [] : [[rest, holiday]]);
  });
});
