import { expect, it } from "vitest";
import { newInput } from "@/components/escalas/workspace/workspace-model";
import {
  compareCompetingRestConcentration,
  competingRestConcentration,
  competingRestCoverageZeros,
  repairConcentratedRestCoverage,
} from "./competing-rest-coverage";
import type { EscalaInput } from "../types";

const source = "2026-12-08",
  donor = "2026-12-09";
const options = { pinned: (day: EscalaInput["assignments"][number]) => Boolean(day.locked), accepts: () => true };

function fixture(offs: number, donorOffs = 0): EscalaInput {
  const input = newInput("08", "Tiradentes", "2026-12", 42);
  input.policy = { ...input.policy, calendarMode: "MANUAL", closedDates: [], holidayDates: [] };
  input.demands = [];
  input.shifts = [{ id: "day", name: "Diurno", segments: [{ start: 480, end: 960, kind: "WORK" }] }];
  input.employees = Array.from({ length: 8 }, (_, index) => ({
    id: `p${index}`,
    registration: String(index + 1),
    name: `Pessoa ${index + 1}`,
    role: "Repositor",
    sector: "Mercearia",
    weeklyHours: 42,
    shiftIds: ["day"],
    activeFrom: "2026-01-01",
    offMode: "VARIABLE",
    fixedOffDays: [],
    offPattern: "ANY",
    maxConsecutiveSundays: 1,
    preferredOffDays: [],
    historyKnown: false,
    history: [],
  }));
  input.assignments = input.employees.flatMap(({ id }, index) =>
    [source, donor].map((date, dayIndex) =>
      index < (dayIndex === 0 ? offs : donorOffs)
        ? { employeeId: id, date, kind: "OFF" as const }
        : { employeeId: id, date, kind: "WORK" as const, shiftId: "day" },
    ),
  );
  return input;
}

it("detects the inclusive 75% threshold by role without conflating the whole sector", () => {
  const input = fixture(3);
  for (const person of input.employees.slice(4)) person.role = "Separador";
  const groups = [...competingRestConcentration(input).values()];
  expect(groups).toEqual([{ date: source, sector: "MERCEARIA", role: "REPOSITOR", eligible: 4, off: 3, excess: 1 }]);
  expect(competingRestCoverageZeros(input).size).toBe(0);
});

it("ignores holidays, absences, inactive and administratively excluded people", () => {
  const input = fixture(7, 7);
  input.employees[0].sector = "Afastados";
  input.employees[1].activeUntil = "2026-12-07";
  input.employees[2].planningEnabled = false;
  input.assignments[6] = { employeeId: input.employees[3].id, date: source, kind: "ABSENCE" };
  input.assignments[8] = { employeeId: input.employees[4].id, date: source, kind: "HOLIDAY" };
  input.policy.holidayDates = [donor];
  expect(competingRestConcentration(input).size).toBe(0);
});

it("repairs in the same week one swap at a time without counting estimates as staffing limits", () => {
  const input = fixture(7);
  input.demands = [{ id: "revisar", date: donor, sector: "Mercearia", role: "Repositor", start: 480, end: 960, minimum: 8, estimated: true }];
  const snapshot = structuredClone(input);
  const progress: number[] = [];
  const balanced = repairConcentratedRestCoverage(input, {
    ...options,
    accepts: (before, after) => {
      progress.push(compareCompetingRestConcentration(competingRestConcentration(before), competingRestConcentration(after)));
      return true;
    },
  });
  expect(progress).toEqual([1, 1]);
  expect(competingRestConcentration(balanced).size).toBe(0);
  expect(competingRestCoverageZeros(balanced).size).toBe(0);
  expect(balanced.assignments.filter(day => day.date === source && day.kind === "OFF")).toHaveLength(5);
  expect(balanced.assignments.filter(day => day.date === donor && day.kind === "OFF")).toHaveLength(2);
  expect(input).toEqual(snapshot);
});

it("keeps the seed if a minimum, existing locks, hours-only mode or a new concentration prevents repair", () => {
  const required = fixture(7);
  required.demands = [{ id: "aprovado", date: donor, sector: "Mercearia", role: "Repositor", start: 480, end: 960, minimum: 8, estimated: false }];
  expect(repairConcentratedRestCoverage(required, options)).toBe(required);
  const locks = fixture(7);
  for (const day of locks.assignments) if (day.date === donor) day.locked = true;
  expect(repairConcentratedRestCoverage(locks, options)).toBe(locks);
  const hours = { ...fixture(7), generationMode: "HOURS_ONLY" as const };
  expect(repairConcentratedRestCoverage(hours, options)).toBe(hours);
  const transfer = fixture(7, 5);
  expect(repairConcentratedRestCoverage(transfer, options)).toBe(transfer);
});
