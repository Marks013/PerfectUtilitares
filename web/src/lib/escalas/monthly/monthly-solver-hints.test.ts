import { describe, expect, it, beforeEach, vi } from "vitest";
import { newEmployee, newInput } from "../../../components/escalas/workspace/workspace-model";
import { inheritedMonthlyClocks } from "./monthly-carry-clock";
import { canUseMonthlySolverHints, monthlySolverHints } from "./monthly-solver-hints";
import { preparedShiftSignature } from "../generation/preparation";
import type { EscalaAssignment } from "../types";

function fixture() {
  const source = newInput("06", "BIG sintético", "2026-12", 42);
  const target = newInput("06", "BIG sintético", "2027-01", 42);
  const start = source.shifts[0];
  const carried = { ...start, id: "novo-id-mesmo-relogio" };
  const other = {
    ...carried,
    id: "outro",
    segments: start.segments.map(segment => ({
      ...segment,
      start: segment.start + 30,
      end: segment.end + 30,
    })),
  };
  target.shifts = [other, carried];
  const prior = { ...newEmployee(42, start.id), id: "pessoa-dez", registration: "0001", activeFrom: "2025-01-01" };
  const person = { ...prior, id: "pessoa-jan", shiftIds: [other.id, carried.id] };
  source.employees = [prior];
  target.employees = [person];
  source.assignments = [
    // Two full weeks with the same clock and one recurrent OFF, but different second days.
    ...["04", "07", "09", "11", "13", "15", "18", "19"].map(date => ({
      employeeId: prior.id,
      date: `2026-12-${date}`,
      kind: "WORK" as const,
      shiftId: start.id,
    })),
    ...["03", "10", "12", "16", "17", "26", "31"].map(date => ({
      employeeId: prior.id,
      date: `2026-12-${date}`,
      kind: "OFF" as const,
    })),
  ];
  const work = (date: string, shiftId = carried.id): EscalaAssignment => ({ employeeId: person.id, date, shiftId, kind: "WORK" });
  return { source, target, prior, person, carried, other, work };
}

describe("previous calendar month solver evidence", () => {
  it("learns a clock from an irregular roster and uses repeated weekday evidence only as a preference", () => {
    const { source, target, person, carried, other, work } = fixture();
    const original = structuredClone(target);
    expect(canUseMonthlySolverHints(target)).toBe(true);
    const hints = monthlySolverHints(target, source);
    expect(hints.clocks.get(person.id)).toBe(preparedShiftSignature(carried));
    expect(hints.restDays.get(person.id)).toEqual([3]);
    const domain = inheritedMonthlyClocks(target, target, hints.clocks);
    expect(domain.forWorker(person).fixedImportedShiftId).toBe(carried.id);
    expect(domain.accepts([work("2027-01-08")])).toBe(true);
    expect(domain.accepts([work("2027-01-08", other.id)])).toBe(false);
    expect(target).toEqual(original);
  });

  it("does not import a clock or change preferences after an explicit target edit", () => {
    const { source, target, person, other, work } = fixture();
    person.preferredOffDays = [1];
    expect(monthlySolverHints(target, source).restDays.size).toBe(0);
    target.assignments = [work("2027-01-08", other.id)];
    expect(canUseMonthlySolverHints(target)).toBe(false);
    expect(monthlySolverHints(target, source)).toEqual({ clocks: new Map(), restDays: new Map() });
  });

  it("excludes holiday evidence and stale or ambiguous identities and periods", () => {
    const { source, target, prior, person, carried } = fixture();
    source.assignments.push({ employeeId: prior.id, date: "2026-12-25", kind: "WORK", shiftId: "not-in-catalog" });
    source.policy.holidayDates = ["2026-12-25"];
    expect(monthlySolverHints(target, source).clocks.get(person.id)).toBe(preparedShiftSignature(carried));
    expect(monthlySolverHints(target, { ...source, needsRegeneration: true }).clocks.size).toBe(0);
    expect(monthlySolverHints(target, { ...source, branchCode: "08" }).clocks.size).toBe(0);
    expect(monthlySolverHints(target, { ...source, visibleMonth: "2026-11" }).clocks.size).toBe(0);
    source.employees.push({ ...prior, id: "ambíguo" });
    expect(monthlySolverHints(target, source)).toEqual({ clocks: new Map(), restDays: new Map() });
  });

  it("does not replace an approved imported clock or make an unavailable clock selectable", () => {
    const { source, target, person, other } = fixture();
    const { clocks } = monthlySolverHints(target, source);
    person.shiftIds = [other.id];
    expect(inheritedMonthlyClocks(target, target, clocks).forWorker(person)).toBe(person);
    person.fixedImportedShiftId = other.id;
    expect(inheritedMonthlyClocks(target, target, clocks).forWorker(person)).toBe(person);
  });

  it("keeps rest-only target clocks untouched and does not consult November for the December cutover", () => {
    const { source, target, person } = fixture();
    expect(canUseMonthlySolverHints(source)).toBe(false);
    target.generationMode = "REST_ONLY";
    expect(monthlySolverHints(target, source).clocks.size).toBe(0);
    expect(monthlySolverHints(target, source).restDays.get(person.id)).toEqual([3]);
    target.generationMode = "HOURS_ONLY";
    expect(canUseMonthlySolverHints(target)).toBe(false);
    expect(monthlySolverHints(target, source).restDays.size).toBe(0);
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
