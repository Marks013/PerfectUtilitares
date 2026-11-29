import { expect, it } from "vitest";
import { newEmployee, newInput } from "../../components/escalas/workspace-model";
import { buildCoveragePresence, coverageAt } from "./coverage-presence";
import { dateRange } from "./dates";
import { refineInheritedMonthlyRest } from "./monthly-rest-refinement";
import type { EscalaAssignment, EscalaInput } from "./types";
import { validateEscala } from "./validation";

const sunday = "2026-12-06", wanted = "2026-12-08", donor = "2026-12-10", end = "2026-12-12";
const preferences = new Map([["a", [1]]]);
const record = (input: EscalaInput, person: string, date: string) => input.assignments.find(day =>
  day.employeeId === person && day.date === date);

function fixture() {
  const input = newInput("06", "Teste", "2026-12", 42);
  input.simulation = true;
  input.restRulesVersion = 1;
  input.shifts = [{ id: "clock", name: "Dia", segments: [
    { start: 480, end: 720, kind: "WORK" }, { start: 720, end: 780, kind: "BREAK" },
    { start: 780, end: 1044, kind: "WORK" },
  ] }];
  input.employees = ["a", "b"].map(id => ({ ...newEmployee(42, "clock"), id, name: id, registration: id,
    sector: "Loja", role: "Operador", activeFrom: sunday, activeUntil: end, offMode: "VARIABLE", offPattern: "ANY" }));
  input.assignments = input.employees.flatMap(person => dateRange(sunday, end).map((date): EscalaAssignment =>
    date === sunday || date === (person.id === "a" ? donor : wanted)
      ? { employeeId: person.id, date, kind: "OFF" }
      : { employeeId: person.id, date, kind: "WORK", shiftId: "clock" }));
  input.demands = [wanted, donor].map(date => ({ id: date, date, sector: "Loja", role: "Operador", start: 480, end: 720, minimum: 1 }));
  return input;
}

it("honors an inherited weekday with the same sector, role and hourly minimum", () => {
  const input = fixture(), original = structuredClone(input);
  expect(validateEscala(input).valid).toBe(true);
  const refined = refineInheritedMonthlyRest(input, preferences, () => false);
  expect(refined).not.toBe(input);
  expect(validateEscala(refined).valid).toBe(true);
  expect(record(refined, "a", wanted)?.kind).toBe("OFF");
  expect(record(refined, "b", donor)?.kind).toBe("OFF");
  const before = buildCoveragePresence(input), after = buildCoveragePresence(refined);
  for (const date of [wanted, donor]) for (const minute of [480, 719, 720, 779, 780, 1043, 1044]) {
    expect(coverageAt(after, date, "Loja", minute, "Operador")).toHaveLength(coverageAt(before, date, "Loja", minute, "Operador").length);
  }
  expect(input).toEqual(original);
});

it.each([
  ["a separate role", (input: EscalaInput) => { input.employees[1].role = "Fiscal"; }],
  ["a separate leadership scope", (input: EscalaInput) => {
    input.employees[1].leadership = { role: "BRANCH", source: "MANUAL", sectors: [] };
  }],
  ["a separate clock", (input: EscalaInput) => { Object.assign(record(input, "b", donor) ?? {}, { shiftId: "other" }); }],
  ["a carry pin", (input: EscalaInput) => { Object.assign(record(input, "b", wanted) ?? {}, { monthlyCarry: true }); }],
  ["a lock", (input: EscalaInput) => { Object.assign(record(input, "b", wanted) ?? {}, { locked: true }); }],
  ["an authorized holiday", (input: EscalaInput) => { input.policy.authorizedHolidayDates.push(wanted); }],
  ["an adjacent regular rest", (input: EscalaInput) => { Object.assign(record(input, "a", "2026-12-07") ?? {}, { kind: "OFF" }); }],
  ["a superior explicit preference", (input: EscalaInput) => { input.employees[0].preferredOffDays = [3]; }],
] as const)("keeps the original when the swap would touch %s", (_name, change) => {
  const input = fixture();
  change(input);
  expect(refineInheritedMonthlyRest(input, preferences, () => false)).toBe(input);
});

it("keeps the original when the caller protects any of the four days", () => {
  const input = fixture();
  expect(refineInheritedMonthlyRest(input, preferences, day => day.employeeId === "a" && day.date === donor)).toBe(input);
});
