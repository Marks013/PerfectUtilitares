import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "../../../components/escalas/workspace/workspace-model";
import { inheritedMonthlyClocks } from "./monthly-carry-clock";
import type { EscalaAssignment } from "../types";

function fixture() {
  const input = newInput("07", "Filial sintética", "2027-01", 42);
  const [base] = input.shifts;
  const alternate = { ...base, id: "alternativo", segments: base.segments.map(s => ({ ...s, start: s.start + 30, end: s.end + 30 })) };
  input.shifts.push(alternate);
  input.employees = [{ ...newEmployee(42, base.id), id: "e", activeFrom: "2026-12-01", shiftIds: [base.id, alternate.id] }];
  const work = (date: string, shiftId = base.id): EscalaAssignment => ({ employeeId: "e", date, kind: "WORK", shiftId });
  input.assignments = [{ ...work("2027-01-11"), monthlyCarry: true }];
  return { input, work, base, alternate };
}

describe("single inherited ordinary clock for the solver", () => {
  it("uses the approved inherited clock only in the worker payload and rejects rotation", () => {
    const { input, work, base, alternate } = fixture();
    const person = input.employees[0];
    const reference = inheritedMonthlyClocks(input);
    expect(reference.forWorker(person).fixedImportedShiftId).toBe(base.id);
    expect(person.fixedImportedShiftId).toBeUndefined();
    expect(reference.accepts([work("2027-01-12"), work("2027-01-13")])).toBe(true);
    expect(reference.accepts([work("2027-01-12", alternate.id)])).toBe(false);
    expect(reference.accepts([{ ...work("2027-01-12", alternate.id), locked: true }])).toBe(false);
  });

  it("preserves a dated manual override and an original lock without widening ordinary days", () => {
    const { input, work, base, alternate } = fixture();
    input.employees[0].manualShiftByDate = { "2027-01-12": alternate.id };
    input.employees[0].manualShiftBaseIds = [base.id];
    input.assignments.push({ ...work("2027-01-13", alternate.id), locked: true });
    const reference = inheritedMonthlyClocks(input);
    expect(reference.forWorker(input.employees[0]).fixedImportedShiftId).toBe(base.id);
    expect(reference.accepts([work("2027-01-12", alternate.id), work("2027-01-13", alternate.id)])).toBe(true);
    expect(reference.accepts([work("2027-01-12")])).toBe(false);
    expect(reference.accepts([work("2027-01-14", alternate.id)])).toBe(false);
  });

  it("does not use an unapproved ordinary clock or replace an administrator's existing clock", () => {
    const { input, base, alternate } = fixture();
    const person = input.employees[0];
    person.manualShiftBaseIds = [alternate.id];
    expect(inheritedMonthlyClocks(input).forWorker(person)).toBe(person);
    person.manualShiftBaseIds = [base.id, alternate.id];
    person.fixedImportedShiftId = alternate.id;
    expect(inheritedMonthlyClocks(input).forWorker(person)).toBe(person);
  });

  it("ignores evidence outside January, removed carry flags, and ambiguous clocks", () => {
    const { input, work, alternate } = fixture();
    const original = structuredClone(input);
    input.assignments = [work("2027-01-11"), { ...work("2026-12-30"), monthlyCarry: true }];
    const person = input.employees[0];
    expect(inheritedMonthlyClocks(input, original).forWorker(person)).toBe(person);
    expect(inheritedMonthlyClocks(input).forWorker(person)).toBe(person);
    input.assignments = [
      { ...work("2027-01-11"), monthlyCarry: true },
      { ...work("2027-01-12", alternate.id), monthlyCarry: true },
    ];
    expect(inheritedMonthlyClocks(input).forWorker(person)).toBe(person);
  });
});
