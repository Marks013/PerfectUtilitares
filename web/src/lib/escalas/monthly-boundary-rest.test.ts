import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { addDays } from "./dates";
import { withRequiredMonthlyBoundaryRest } from "./monthly-boundary-rest";
import type { EscalaAssignment } from "./types";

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
