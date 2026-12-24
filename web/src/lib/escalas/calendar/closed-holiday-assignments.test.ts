import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { closedHolidayCompletionBaseline, completeClosedHolidaysForNewEmployees, missingClosedHolidayAssignments } from "./closed-holiday-assignments";
import type { EscalaAssignment } from "../types";

const christmas = "2026-12-25";
const eve = "2026-12-24";
const mark = { employeeId: "fill", date: christmas, kind: "HOLIDAY" } satisfies EscalaAssignment;

function fixture() {
  const input = newInput("07", "Filial sintética", "2026-12", 42);
  input.policy = { ...input.policy, holidayDates: [eve, christmas], closedDates: [christmas], paidHolidayDates: [christmas] };
  const employee = (id: string) => ({ ...newEmployee(42), id, registration: id, sector: "Caixa", activeFrom: "2026-12-01" });
  input.employees = [
    employee("fill"),
    employee("rest"),
    employee("absence"),
    employee("night"),
    { ...employee("late"), activeFrom: "2026-12-26" },
    { ...employee("ended"), activeUntil: "2026-12-23" },
    { ...employee("excluded"), planningEnabled: false },
    { ...employee("outsourced"), sector: "Afastados" },
  ];
  input.shifts.push({ id: "night", name: "Noturno", segments: [{ start: 1320, end: 1470, kind: "WORK" }] });
  input.assignments = [
    { employeeId: "rest", date: christmas, kind: "OFF", locked: true },
    { employeeId: "absence", date: christmas, kind: "ABSENCE", absenceSource: "MANUAL" },
    { employeeId: "night", date: eve, kind: "WORK", shiftId: "night", locked: false },
  ];
  return input;
}

describe("closed holiday completion on the saved calendar", () => {
  it("only fills missing dates within eligible employment and preserves existing decisions", () => {
    const input = fixture(),
      before = structuredClone(input);
    const missing = missingClosedHolidayAssignments(input);
    expect(missing).toEqual([mark]);
    expect(input).toEqual(before);
    expect(missingClosedHolidayAssignments({ ...input, assignments: [...input.assignments, ...missing] })).toEqual([]);
    expect(missingClosedHolidayAssignments({ ...input, scheduleWorkbookDates: [eve] })).toEqual([]);
    expect(missingClosedHolidayAssignments({ ...input, policy: { ...input.policy, paidHolidayDates: [] } })).toEqual([]);
    expect(missingClosedHolidayAssignments({ ...input, policy: { ...input.policy, paidHolidayDates: [], closedDates: [] } })).toEqual([]);
  });

  it("fills a closed additional holiday without requiring official holiday credit", () => {
    const input = fixture();
    const date = "2026-12-27";
    input.policy = { ...input.policy, holidayDates: [date], closedDates: [date], paidHolidayDates: [] };
    const selected = new Set(["fill"]);
    expect(missingClosedHolidayAssignments(input, selected)).toEqual([{ employeeId: "fill", date, kind: "HOLIDAY" }]);
    expect(missingClosedHolidayAssignments({ ...input, policy: { ...input.policy, holidayDates: [] } }, selected)).toEqual([]);
  });

  it("adds a closed holiday only for people newly enrolled by the normal registration flow", () => {
    const next = fixture();
    const previous = { ...next, employees: next.employees.filter(person => person.id !== "fill") };
    expect(completeClosedHolidaysForNewEmployees(previous, next).assignments).toEqual([...next.assignments, mark]);
    expect(completeClosedHolidaysForNewEmployees(next, next)).toBe(next);
  });

  it("only accepts canonical holidays and keeps the prior-day journey protection even in the same save", () => {
    const saved = fixture();
    const submit = (...entries: EscalaAssignment[]) => ({ ...saved, assignments: [...saved.assignments, ...entries] });
    expect(closedHolidayCompletionBaseline(saved, submit(mark)).assignments).toEqual([...saved.assignments, mark]);
    expect(closedHolidayCompletionBaseline(saved, submit({ ...mark, locked: true }))).toBe(saved);
    expect(closedHolidayCompletionBaseline(saved, submit({ ...mark, date: eve }))).toBe(saved);
    expect(closedHolidayCompletionBaseline(saved, submit(mark, { employeeId: "fill", date: eve, kind: "WORK", shiftId: "night" }))).toBe(saved);
  });
});
