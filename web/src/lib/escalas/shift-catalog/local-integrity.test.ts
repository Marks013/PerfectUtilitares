import { describe, expect, it } from "vitest";
import type { EscalaInput, EscalaShift } from "../types";
import { assertLocalShiftCatalogIntegrity } from "./local-integrity";

const baseShift: EscalaShift = {
  id: "one",
  name: "Primeiro",
  segments: [
    { kind: "WORK", start: 480, end: 720 },
    { kind: "BREAK", start: 720, end: 840 },
    { kind: "WORK", start: 840, end: 1104 },
  ],
};
const alias = { ...baseShift, id: "two", name: "Segundo" };
const input = (shifts: EscalaShift[], assignments: EscalaInput["assignments"] = []) => ({ shifts, assignments, employees: [] });

describe("local shift catalog integrity", () => {
  it("rejects a new copy regardless of name or explicit unpaid break", () => {
    const next = { ...alias, segments: alias.segments.filter(segment => segment.kind !== "BREAK") };
    expect(() => assertLocalShiftCatalogIntegrity(input([baseShift]), input([baseShift, next]))).toThrow(/Já existe um turno/);
  });

  it("allows legacy aliases to remain or be removed without rewriting the old revision", () => {
    const previous = input([baseShift, alias]);
    expect(() => assertLocalShiftCatalogIntegrity(previous, input([baseShift, { ...alias, name: "Nome alterado" }]))).not.toThrow();
    expect(() => assertLocalShiftCatalogIntegrity(previous, input([baseShift]))).not.toThrow();
    expect(previous.shifts).toHaveLength(2);
  });

  it("rejects deleting a shift that is still assigned", () => {
    const assignment = { employeeId: "person", date: "2026-12-01", kind: "WORK" as const, shiftId: alias.id };
    expect(() => assertLocalShiftCatalogIntegrity(input([alias], [assignment]), input([], [assignment]))).toThrow(/ainda está vinculado/);
  });

  it("rejects a new overlong or continuous block but leaves existing work and history unchanged", () => {
    const legacy: EscalaShift = { id: "legacy", name: "Legado", segments: [{ kind: "WORK", start: 480, end: 781 }] };
    const adjacent: EscalaShift = {
      ...baseShift,
      segments: [
        { kind: "WORK", start: 480, end: 720 },
        { kind: "WORK", start: 720, end: 960 },
      ],
    };
    expect(() => assertLocalShiftCatalogIntegrity(input([]), input([legacy]))).toThrow(/05:00/);
    expect(() => assertLocalShiftCatalogIntegrity(input([]), input([adjacent]))).toThrow(/05:00/);
    expect(() => assertLocalShiftCatalogIntegrity(input([legacy]), input([{ ...legacy, name: "Legado existente" }, baseShift]))).not.toThrow();
  });

  it("uses the real meal interval for reduced shifts instead of a one-hour blanket rule", () => {
    const reduced: EscalaShift = {
      ...baseShift,
      segments: [
        { kind: "WORK", start: 480, end: 660 },
        { kind: "WORK", start: 675, end: 845 },
      ],
    };
    const largerGap = { ...reduced, segments: [reduced.segments[0], { kind: "WORK" as const, start: 676, end: 846 }] };
    expect(() => assertLocalShiftCatalogIntegrity(input([]), input([reduced]))).not.toThrow();
    expect(() => assertLocalShiftCatalogIntegrity(input([]), input([largerGap]))).toThrow(/00:15/);
    const continuous: EscalaShift = { ...baseShift, segments: [{ kind: "WORK", start: 480, end: 720 }] };
    expect(() => assertLocalShiftCatalogIntegrity(input([]), input([continuous]))).not.toThrow();
    expect(() => assertLocalShiftCatalogIntegrity(input([]), input([{ ...continuous, segments: [{ kind: "WORK", start: 480, end: 730 }] }]))).toThrow(/00:15/);
  });
});
