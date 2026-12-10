import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { addDays } from "./dates";
import { withRequiredMonthlyBoundaryRest } from "./monthly-boundary-rest";
import type { EscalaAssignment } from "./types";
import { validateEscala } from "./validation";

function fixture(branchCode = "11", month = "2027-01") {
  const input = newInput(branchCode, "Filial teste", month, 42);
  input.planningWeekStartsOn = "SUNDAY";
  input.restRulesVersion = 3;
  input.policy.validFrom = input.startDate;
  input.policy.validUntil = input.endDate;
  const employee = { ...newEmployee(42), id: "person", registration: "1" };
  const work = Array.from({ length: 5 }, (_, index): EscalaAssignment => ({
    employeeId: employee.id, kind: "DUTY", date: addDays(input.startDate, index - 5),
  }));
  input.employees = [{ ...employee, planningHistory: work }];
  input.assignments = [];
  return input;
}

describe("opening a month after five confirmed work days in its first week", () => {
  it.each([["11", "2027-01"], ["06", "2027-10"]])("preserves the work ceiling in branch %s without changing ordinary Saturdays", (branch, month) => {
    const input = fixture(branch, month);
    const requiredRest = { employeeId: "person", date: `${month}-02`, kind: "OFF", locked: false };
    const next = withRequiredMonthlyBoundaryRest(input);
    expect(next.assignments).toEqual([requiredRest]);
    expect(next.employees).toBe(input.employees);
    expect(next.policy).toBe(input.policy);
    expect(withRequiredMonthlyBoundaryRest(next)).toBe(next);
  });

  it.each(["confirmed-day-missing", "attendance-contradicts", "already-marked", "closed",
    "hours-only", "different-week", "unavailable", "overnight-work"] as const)("does not create a new rest with %s", scenario => {
    const input = fixture();
    const person = input.employees[0];
    switch (scenario) {
      case "confirmed-day-missing": person.planningHistory?.pop(); break;
      case "attendance-contradicts": person.history = [{ employeeId: person.id, date: "2026-12-31", kind: "OFF" }]; break;
      case "already-marked": input.assignments = [{ employeeId: person.id, date: "2027-01-02", kind: "ABSENCE" }]; break;
      case "closed": input.policy.closedDates = ["2027-01-02"]; break;
      case "hours-only": input.generationMode = "HOURS_ONLY"; break;
      case "different-week": input.planningWeekStartsOn = "MONDAY"; break;
      case "unavailable": person.activeUntil = "2027-01-01"; break;
      case "overnight-work": {
        input.endDate = "2027-05-31";
        input.startDate = "2027-05-01";
        input.policy.validFrom = input.startDate;
        input.policy.validUntil = input.endDate;
        input.shifts.push({ id: "overnight", name: "Noturno", segments: [{ start: 1320, end: 1560, kind: "WORK" }] });
        person.planningHistory = Array.from({ length: 5 }, (_, index): EscalaAssignment => ({
          employeeId: person.id, date: addDays(input.startDate, index - 5), kind: "WORK", shiftId: "overnight",
        }));
        break;
      }
    }
    expect(withRequiredMonthlyBoundaryRest(input)).toBe(input);
  });
});

describe("the same 5×2 week on either side of a monthly boundary", () => {
  it.each([
    { first: "2027-05-30", last: "2027-06-05", outside: ["2027-05-30", "2027-05-31"] },
    { first: "2027-06-27", last: "2027-07-03", outside: ["2027-07-01", "2027-07-02", "2027-07-03"] },
  ])("counts known adjacent days, but does not guess unavailable days ($first to $last)", ({ first, last, outside }) => {
    const input = fixture("11", "2027-06");
    input.policy.calendarMode = "MANUAL";
    input.policy.holidayDates = input.policy.closedDates = [];
    const person = input.employees[0];
    Object.assign(person, { activeFrom: "2020-01-01", name: "Pessoa teste", sector: "Loja", role: "Encarregado" });
    person.scheduleMode = "UNTIMED";
    person.shiftIds = [];
    const days = Array.from({ length: 7 }, (_, index): EscalaAssignment => ({
      employeeId: person.id, date: addDays(first, index),
      kind: [outside[0], addDays(first, 3)].includes(addDays(first, index)) ? "OFF" : "DUTY",
    }));
    const adjacent = days.filter(day => outside.includes(day.date));
    input.assignments = days.filter(day => !outside.includes(day.date));
    person.planningHistory = adjacent.filter(day => day.date < input.startDate);
    person.planningFuture = adjacent.filter(day => day.date > input.endDate);
    const issues = () => {
      const validation = validateEscala(input);
      expect(validation.issues.filter(issue => issue.code === "INPUT_INVALID")).toEqual([]);
      return validation.issues.filter(issue => issue.code === "FIVE_BY_TWO");
    };
    expect(issues()).toEqual([]);
    const editable = input.assignments.find(day => day.kind === "DUTY" && day.date !== last);
    expect(editable).toBeDefined();
    if (editable) editable.kind = "OFF"; // The current slice alone is under the ceiling, but both slices have three rests.
    expect(issues()).toEqual([expect.objectContaining({ periodStart: first, periodEnd: last,
      message: expect.stringContaining("4 dias de trabalho e 3 folgas") })]);
    adjacent[0].kind = "HOLIDAY"; // The now-closed holiday reduces the expected work, not the two ordinary rests.
    expect(issues()).toEqual([]);
    adjacent[0].kind = "ABSENCE";
    expect(issues()).toEqual([]);
    person.planningHistory = person.planningHistory.slice(1);
    person.planningFuture = person.planningFuture.slice(1);
    expect(issues()).toEqual([]);
  });
});
