import { afterEach, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "../../../components/escalas/workspace/workspace-model";
import { buildCoveragePresence, coverageAt } from "../staffing/coverage-presence";
import { dateRange } from "../dates";
import { withFixedRestSlots } from "../rest/fixed-rest";
import { refineInheritedMonthlyRest } from "./monthly-rest-refinement";
import type { EscalaAssignment, EscalaInput } from "../types";
import { validateEscala } from "../validation/validation";

const sunday = "2026-12-06",
  wanted = "2026-12-08",
  donor = "2026-12-10",
  end = "2026-12-12";
const preferences = new Map([["a", [1]]]);
const record = (input: EscalaInput, person: string, date: string) => input.assignments.find(day => day.employeeId === person && day.date === date);

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const input = newInput("06", "Teste", "2026-12", 42);
  input.simulation = true;
  input.restRulesVersion = 1;
  input.shifts = [
    {
      id: "clock",
      name: "Dia",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1044, kind: "WORK" },
      ],
    },
  ];
  input.employees = ["a", "b"].map(id => ({
    ...newEmployee(42, "clock"),
    id,
    name: id,
    registration: id,
    sector: "Loja",
    role: "Operador",
    activeFrom: sunday,
    activeUntil: end,
    offMode: "VARIABLE",
    offPattern: "ANY",
  }));
  input.assignments = input.employees.flatMap(person =>
    dateRange(sunday, end).map(
      (date): EscalaAssignment =>
        date === sunday || date === (person.id === "a" ? donor : wanted)
          ? { employeeId: person.id, date, kind: "OFF" }
          : { employeeId: person.id, date, kind: "WORK", shiftId: "clock" },
    ),
  );
  input.demands = [wanted, donor].map(date => ({ id: date, date, sector: "Loja", role: "Operador", start: 480, end: 720, minimum: 1 }));
  return input;
}

it("honors an inherited weekday with the same sector, role and hourly minimum", () => {
  const input = fixture(),
    original = structuredClone(input);
  expect(validateEscala(input).valid).toBe(true);
  const refined = refineInheritedMonthlyRest(input, preferences, () => false);
  expect(refined).not.toBe(input);
  expect(validateEscala(refined).valid).toBe(true);
  expect(record(refined, "a", wanted)?.kind).toBe("OFF");
  expect(record(refined, "b", donor)?.kind).toBe("OFF");
  const before = buildCoveragePresence(input),
    after = buildCoveragePresence(refined);
  for (const date of [wanted, donor])
    for (const minute of [480, 719, 720, 779, 780, 1043, 1044]) {
      expect(coverageAt(after, date, "Loja", minute, "Operador")).toHaveLength(coverageAt(before, date, "Loja", minute, "Operador").length);
    }
  expect(input).toEqual(original);
});

it("honors a mixed employee's inherited variable rest without moving either fixed rest", () => {
  const input = fixture();
  input.employees = input.employees.map(person =>
    withFixedRestSlots(person, [
      { enabled: true, weekday: 6 },
      { enabled: false, weekday: null },
    ]),
  );
  expect(validateEscala(input).valid).toBe(true);

  // Exercise the swap independently of CPU contention from parallel test files.
  vi.spyOn(performance, "now").mockReturnValue(0);
  const refined = refineInheritedMonthlyRest(input, preferences, () => false);

  expect(record(refined, "a", wanted)?.kind).toBe("OFF");
  expect(record(refined, "b", donor)?.kind).toBe("OFF");
  for (const person of input.employees) expect(record(refined, person.id, sunday)).toEqual(record(input, person.id, sunday));
  expect(refined.employees).toEqual(input.employees);
  expect(validateEscala(refined).valid).toBe(true);
  const before = buildCoveragePresence(input),
    after = buildCoveragePresence(refined);
  for (const date of [wanted, donor])
    for (const minute of [480, 720, 780, 1044]) {
      expect(coverageAt(after, date, "Loja", minute, "Operador")).toHaveLength(coverageAt(before, date, "Loja", minute, "Operador").length);
    }
});

it("does not offer a mixed employee's fixed rest as the donor day", () => {
  const input = fixture();
  input.employees[0] = withFixedRestSlots(input.employees[0], [
    { enabled: true, weekday: 3 },
    { enabled: false, weekday: null },
  ]);
  expect(validateEscala(input).valid).toBe(true);
  expect(refineInheritedMonthlyRest(input, preferences, () => false)).toBe(input);
});

function sundayFixture(peerWorksFollowingSunday = false) {
  const input = fixture();
  const followingSunday = "2026-12-13",
    last = "2026-12-19";
  input.employees = input.employees.map(person => ({ ...person, activeUntil: last, sundayRestRule: "COMMERCE", maxConsecutiveSundays: 2 }));
  input.assignments = input.employees.flatMap(person => {
    const firstWeekRest = person.id === "a" ? [wanted, donor] : [sunday, wanted];
    const secondWeekRest = person.id === "b" && peerWorksFollowingSunday ? ["2026-12-14", "2026-12-17"] : [followingSunday, "2026-12-16"];
    return dateRange(sunday, last).map(
      (date): EscalaAssignment =>
        [...firstWeekRest, ...secondWeekRest].includes(date)
          ? { employeeId: person.id, date, kind: "OFF" }
          : { employeeId: person.id, date, kind: "WORK", shiftId: "clock" },
    );
  });
  input.demands = [sunday, donor].map(date => ({ id: date, date, sector: "Loja", role: "Operador", start: 480, end: 720, minimum: 1 }));
  return input;
}

it("uses a safe inherited Sunday without worsening the pair's distribution", () => {
  const input = sundayFixture();
  const before = validateEscala(input);
  expect(before.valid).toBe(true);
  const refined = refineInheritedMonthlyRest(input, new Map([["a", [6]]]), () => false);
  const after = validateEscala(refined);
  expect(after.valid).toBe(true);
  expect(record(refined, "a", sunday)?.kind).toBe("OFF");
  expect(record(refined, "b", sunday)?.kind).toBe("WORK");
  expect(after.summaries.map(person => person.sundaysWorked)).toEqual([0, 1]);
  expect(before.summaries.map(person => person.sundaysWorked)).toEqual([1, 0]);
});

it("does not try a Sunday inheritance if the swap would concentrate Sunday work", () => {
  const input = sundayFixture(true);
  const before = validateEscala(input);
  const otherwiseValid = validateEscala({
    ...input,
    assignments: input.assignments.map(day => {
      if (day.date !== sunday && day.date !== donor) return day;
      const { shiftId: _shiftId, ...record } = day;
      return day.kind === "WORK" ? { ...record, kind: "OFF" } : { ...record, kind: "WORK", shiftId: "clock" };
    }),
  });
  expect(before.valid).toBe(true);
  expect(otherwiseValid.valid).toBe(true);
  expect(before.summaries.map(person => person.sundaysWorked)).toEqual([1, 1]);
  expect(otherwiseValid.summaries.map(person => person.sundaysWorked)).toEqual([0, 2]);
  expect(refineInheritedMonthlyRest(input, new Map([["a", [6]]]), () => false)).toBe(input);
});

it.each([
  [
    "a separate role",
    (input: EscalaInput) => {
      input.employees[1].role = "Fiscal";
    },
  ],
  [
    "a separate leadership scope",
    (input: EscalaInput) => {
      input.employees[1].leadership = { role: "BRANCH", source: "MANUAL", sectors: [] };
    },
  ],
  [
    "a separate clock",
    (input: EscalaInput) => {
      Object.assign(record(input, "b", donor) ?? {}, { shiftId: "other" });
    },
  ],
  [
    "a carry pin",
    (input: EscalaInput) => {
      Object.assign(record(input, "b", wanted) ?? {}, { monthlyCarry: true });
    },
  ],
  [
    "a lock",
    (input: EscalaInput) => {
      Object.assign(record(input, "b", wanted) ?? {}, { locked: true });
    },
  ],
  [
    "an authorized holiday",
    (input: EscalaInput) => {
      input.policy.authorizedHolidayDates.push(wanted);
    },
  ],
  [
    "the preserved history of a partial workbook",
    (input: EscalaInput) => {
      input.scheduleWorkbookDates = dateRange(donor, end);
    },
  ],
  [
    "an adjacent regular rest",
    (input: EscalaInput) => {
      Object.assign(record(input, "a", "2026-12-07") ?? {}, { kind: "OFF" });
    },
  ],
  [
    "a superior explicit preference",
    (input: EscalaInput) => {
      input.employees[0].preferredOffDays = [3];
    },
  ],
] as const)("keeps the original when the swap would touch %s", (_name, change) => {
  const input = fixture();
  change(input);
  expect(refineInheritedMonthlyRest(input, preferences, () => false)).toBe(input);
});

it("keeps the original when the caller protects any of the four days", () => {
  const input = fixture();
  expect(refineInheritedMonthlyRest(input, preferences, day => day.employeeId === "a" && day.date === donor)).toBe(input);
});
