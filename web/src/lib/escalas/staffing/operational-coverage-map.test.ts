import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { coverageBasis } from "../generation/automatic-coverage";
import { buildOperationalCoverageMaps } from "./operational-coverage-map";
import type { EscalaInput } from "../types";

const date = "2026-12-02",
  previous = "2026-12-01",
  sectors = ["Caixa"];
const make = () => {
  const input = newInput("07", "Filial de teste", "2026-12", 42);
  input.shifts = [
    {
      id: "split",
      name: "Principal",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 915, kind: "WORK" },
        { start: 915, end: 930, kind: "PAID_BREAK" },
        { start: 930, end: 1020, kind: "WORK" },
      ],
    },
  ];
  input.employees = Array.from({ length: 3 }, (_, i) => ({
    ...newEmployee(42, "split"),
    id: `p${i}`,
    registration: `00${i}`,
    name: `Pessoa ${i}`,
    role: "Operador",
    sector: "Caixa",
  }));
  input.assignments = input.employees.map(person => ({ date, employeeId: person.id, kind: "WORK", shiftId: "split" }));
  return input;
};
const map = (input: EscalaInput) => buildOperationalCoverageMaps(input, date, sectors).maps[0].map;
const reference = { id: "target", sector: "Caixa", date, start: 660, end: 840, minimum: 2, estimated: false };

describe("daily operating coverage map", () => {
  it("reports exact work blocks and interruptions from first to last known clock", () => {
    const input = make(),
      original = structuredClone(input);
    const result = map(input);
    expect(result).toMatchObject({ firstEntry: 480, lastExit: 1020, start: 480, end: 1020, critical: null, margin: null, demandPeak: null, incomplete: false });
    expect(result.windows).toEqual([
      { start: 480, end: 720, present: 3, first: 3, later: 0, meal: 0, paidPause: 0 },
      { start: 720, end: 780, present: 0, first: 0, later: 0, meal: 3, paidPause: 0 },
      { start: 780, end: 915, present: 3, first: 0, later: 3, meal: 0, paidPause: 0 },
      { start: 915, end: 930, present: 0, first: 0, later: 0, meal: 0, paidPause: 3 },
      { start: 930, end: 1020, present: 3, first: 0, later: 3, meal: 0, paidPause: 0 },
    ]);
    expect(result.peak).toMatchObject({ start: 480, end: 720, present: 3 });
    expect(result.pausePeak).toMatchObject({ start: 720, end: 780, meal: 3 });
    expect(result.shifts[0]).toMatchObject({
      label: "Principal",
      people: 3,
      breaks: [
        { start: 720, end: 780, paid: false },
        { start: 915, end: 930, paid: true },
      ],
    });
    expect(input).toEqual(original);
  });

  it("uses exact confirmed shortages, margin and demand without treating attendance as workload", () => {
    const input = make();
    input.demands = [reference];
    expect(map(input)).toMatchObject({
      critical: { sector: "Caixa", start: 720, end: 780, people: 2, present: 0, required: 2, ruler: "CONFIRMED" },
      margin: { sector: "Caixa", start: 660, end: 720, people: 1, present: 3, required: 2, ruler: "CONFIRMED" },
      demandPeak: { sector: "Caixa", required: 2, ruler: "CONFIRMED" },
    });
  });

  it("keeps confirmed risks first, then prefers the longest and earliest equal signal", () => {
    const input = make();
    input.demands = [
      { ...reference, id: "short", start: 480, end: 510, minimum: 4 },
      { ...reference, id: "first-long", start: 515, end: 560, minimum: 4 },
      { ...reference, id: "second-long", start: 565, end: 610, minimum: 4 },
      { ...reference, id: "estimate", start: 615, end: 705, minimum: 9, estimated: true },
    ];
    input.coverageBasis = coverageBasis(input);
    expect(map(input)).toMatchObject({
      critical: { start: 515, end: 560, ruler: "CONFIRMED", present: 3, people: 1 },
      demandPeak: { start: 515, end: 560, ruler: "CONFIRMED", people: 4 },
    });
  });

  it("keeps work in the first period after a paid pause and only starts the second after the unpaid interval", () => {
    const input = make();
    const parts: EscalaInput["shifts"][number]["segments"] = [
      { kind: "WORK", start: 480, end: 600 },
      { kind: "PAID_BREAK", start: 600, end: 615 },
      { kind: "WORK", start: 615, end: 720 },
      { kind: "BREAK", start: 720, end: 780 },
      { kind: "WORK", start: 780, end: 1020 },
    ];
    input.shifts[0].segments = [...parts].reverse();
    expect(map(input).windows).toEqual([
      { start: 480, end: 600, present: 3, first: 3, later: 0, meal: 0, paidPause: 0 },
      { start: 600, end: 615, present: 0, first: 0, later: 0, meal: 0, paidPause: 3 },
      { start: 615, end: 720, present: 3, first: 3, later: 0, meal: 0, paidPause: 0 },
      { start: 720, end: 780, present: 0, first: 0, later: 0, meal: 3, paidPause: 0 },
      { start: 780, end: 1020, present: 3, first: 0, later: 3, meal: 0, paidPause: 0 },
    ]);
    expect(buildOperationalCoverageMaps(input, date, sectors).bands.get("p0")).toEqual([
      { ...parts[0], block: "FIRST" },
      parts[1],
      { ...parts[2], block: "FIRST" },
      parts[3],
      { ...parts[4], block: "LATER" },
    ]);
    input.shifts[0].segments = parts.slice(0, 3);
    expect(map(input).windows.at(-1)).toMatchObject({ start: 615, first: 3, later: 0 });
  });

  it("preserves the confirmed minimum with incomplete presence but does not claim a shortage or margin", () => {
    const input = make();
    input.assignments = input.assignments.slice(0, 1);
    input.demands = [{ ...reference, start: 540, end: 600, minimum: 4 }];
    expect(map(input)).toMatchObject({
      incomplete: true,
      critical: null,
      margin: null,
      demandPeak: { sector: "Caixa", start: 540, end: 600, required: 4, present: 1, ruler: "CONFIRMED" },
    });
    input.demands[0].estimated = true;
    input.coverageBasis = coverageBasis(input);
    expect(map(input)).toMatchObject({ incomplete: true, staleEstimate: false, critical: null, margin: null, demandPeak: null });
  });

  it("does not let workers in one function cover the missing minimum of a different function", () => {
    const input = make();
    input.demands = [{ ...reference, role: "Fiscal", start: 480, end: 600, minimum: 1 }];
    expect(map(input)).toMatchObject({ critical: { present: 3, people: 1, roles: ["Fiscal"] }, margin: null });
    input.employees[0].role = "Fiscal";
    expect(map(input)).toMatchObject({ critical: { present: 3, people: 0, roles: ["Fiscal"] }, margin: { people: 2 } });
  });

  it("does not assume a missing estimate is a minimum, nor report a margin from estimates", () => {
    const input = make();
    input.demands = [{ ...reference, estimated: true }];
    expect(map(input)).toMatchObject({ staleEstimate: true, critical: null, margin: null, demandPeak: null });
    input.coverageBasis = coverageBasis(input);
    expect(map(input)).toMatchObject({ staleEstimate: false, critical: { people: 2, ruler: "ESTIMATED" }, margin: null, demandPeak: { ruler: "ESTIMATED" } });
  });

  it("shows partial data separately, bounds the opening by demand, and honors a closed day", () => {
    const input = make();
    input.demands = [{ ...reference, start: 420 }];
    input.assignments = input.assignments.slice(0, 2);
    expect(map(input)).toMatchObject({ incomplete: true, firstEntry: 480, start: 420, critical: null, margin: null });
    input.policy.closedDates = [date];
    input.assignments = [];
    expect(map(input)).toMatchObject({ closed: true, start: null, end: null, windows: [], critical: null });
  });

  it("clips an overnight carry-over to the civil day and ignores untimed, absent and filtered personnel", () => {
    const input = make();
    input.shifts.push({
      id: "night",
      name: "Noturno",
      segments: [
        { kind: "WORK", start: 1320, end: 1440 },
        { kind: "BREAK", start: 1440, end: 1470 },
        { kind: "WORK", start: 1470, end: 1680 },
      ],
    });
    input.employees[1].scheduleMode = "UNTIMED";
    input.employees[2].sector = "Outro";
    input.assignments = [
      { date: previous, employeeId: "p0", kind: "WORK", shiftId: "night" },
      { date, employeeId: "p1", kind: "DUTY" },
      { date, employeeId: "p2", kind: "WORK", shiftId: "split" },
    ];
    expect(map(input)).toMatchObject({
      start: 0,
      end: 240,
      firstEntry: 30,
      lastExit: 240,
      windows: [
        { start: 0, end: 30, present: 0, meal: 1 },
        { start: 30, end: 240, present: 1, first: 0, later: 1 },
      ],
      sectors: [{ sector: "Caixa", peak: 1 }],
    });
    input.assignments.push({ date, employeeId: "p0", kind: "ABSENCE" });
    expect(map(input).windows).toEqual([]);
  });

  it("keeps the first period after midnight until an unpaid interval even after a paid pause", () => {
    const input = make();
    input.assignments = [{ date: previous, employeeId: "p0", kind: "WORK", shiftId: "split" }];
    input.shifts[0].segments = [
      { kind: "WORK", start: 1320, end: 1440 },
      { kind: "PAID_BREAK", start: 1440, end: 1455 },
      { kind: "WORK", start: 1455, end: 1500 },
      { kind: "BREAK", start: 1500, end: 1530 },
      { kind: "WORK", start: 1530, end: 1680 },
    ];
    expect(buildOperationalCoverageMaps(input, date, sectors).bands.get("p0")).toEqual([
      { start: 0, end: 15, kind: "PAID_BREAK" },
      { start: 15, end: 60, kind: "WORK", block: "FIRST" },
      { start: 60, end: 90, kind: "BREAK" },
      { start: 90, end: 240, kind: "WORK", block: "LATER" },
    ]);
  });
});
