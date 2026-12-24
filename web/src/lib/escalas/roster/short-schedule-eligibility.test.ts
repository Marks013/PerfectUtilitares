import { describe, expect, it, beforeEach, vi } from "vitest";
import { newEmployee, newInput } from "../../../components/escalas/workspace/workspace-model";
import { applyRestEligibility } from "./eligibility";
import { matchesRestOnlyReferences, prepareGeneration } from "../generation/generation";
import { previewEscalaRows } from "../imports/import";
import { prepareRoster } from "../generation/preparation";
import { adaptCompatibleSchedules } from "./schedule-adaptation";
import { manualShiftIssues, materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";

function fixture(weekday: string) {
  const input = newInput("02", "Teste", "2026-11", 42);
  input.simulation = true;
  input.employees = [
    {
      ...newEmployee(42, input.shifts[0].id),
      id: "person",
      name: "Pessoa",
      registration: "1",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2020-01-01",
      scheduleMode: "TIMED",
      sourceSchedule: {
        report: "FPRE136",
        code: "1",
        description: "Referência",
        weekday,
        saturday: "08:00-12:00 / 00:00-00:00",
      },
    },
  ];
  input.assignments = [
    { employeeId: "person", date: input.startDate, kind: "ABSENCE", locked: true },
    { employeeId: "person", date: "2026-11-03", kind: "WORK", shiftId: input.shifts[0].id, locked: true },
  ];
  return input;
}
function report(weekday: string[]) {
  return [
    ["0001", "-", "Empresa sintética", "Pág.:", "1"],
    ["Quadro de Horários"],
    ["", "Nome", "Cargo", "Horário"],
    ["02.01 , ICARAIMA, CAIXA"],
    ["Horário:", "001", "-", "Referência"],
    ["001", "-", "Pessoa", "OPERADOR", weekday[0], "-", weekday[1], weekday[2], "-", weekday[3]],
    ["Sábado:", "08:00", "-", "12:00", "00:00", "-", "00:00"],
  ];
}

describe("short weekday clocks stay fixed while rests remain plannable", () => {
  it("keeps a 4h Saturday separate from an 8h weekday reference (40h + 4h)", () => {
    const rows = report(["08:00", "12:00", "13:00", "17:00"]);
    const preview = previewEscalaRows(rows, { branchCode: "02", startDate: "2026-11-02", defaultWeeklyHours: 42 });
    expect(preview.issues).toEqual([]);
    const person = preview.employees[0];
    expect(person).toMatchObject({
      planningEnabled: true,
      scheduleMode: "TIMED",
      sourceSchedule: { weekday: "08:00-12:00 / 13:00-17:00", saturday: "08:00-12:00 / 00:00-00:00" },
    });
    const weekdayMinutes = preview.shifts[0].segments.filter(segment => segment.kind === "WORK").reduce((sum, segment) => sum + segment.end - segment.start, 0);
    expect(weekdayMinutes * 5 + 240).toBe(44 * 60);
    const input = fixture(person.sourceSchedule?.weekday ?? "");
    input.assignments = [];
    input.employees = preview.employees;
    input.shifts = preview.shifts;
    const generated = prepareGeneration(input).input;
    expect(generated.employees[0].planningEnabled).toBe(true);
    expect(
      generated.employees[0].shiftIds.every(
        id =>
          generated.shifts
            .find(shift => shift.id === id)
            ?.segments.reduce((sum, segment) => sum + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0) === 504,
      ),
    ).toBe(true);
    expect(generated.employees[0].sourceSchedule).toEqual(person.sourceSchedule);
  });
  it.each(["UNTIMED", "MISSING"] as const)("does not exclude %s or turn it into a timed short journey", mode => {
    const input = fixture("07:00-11:00");
    input.employees[0].scheduleMode = mode;
    input.employees[0].shiftIds = [];
    expect(applyRestEligibility(input.employees[0]).planningEnabled).not.toBe(false);
  });
  it("preserves a manual exclusion reason", () => {
    const input = fixture("07:00-11:00"),
      person = input.employees[0];
    person.planningEnabled = false;
    person.planningExclusionReason = "Exclusão manual";
    expect(applyRestEligibility(person)).toEqual(person);
  });
  it.each([
    { markings: ["07:00", "11:00", "00:00", "00:00"], minutes: 240 },
    { markings: ["07:00", "10:00", "10:15", "13:05"], minutes: 350 },
    { markings: ["07:00", "10:00", "10:15", "13:15"], minutes: 360 },
  ])("keeps $minutes minutes and any protected days in every mode", ({ markings, minutes }) => {
    const preview = previewEscalaRows(report(markings), { branchCode: "02", startDate: "2026-11-02", defaultWeeklyHours: 42 });
    expect(preview.employees[0].planningEnabled).toBe(true);
    const [shift] = preview.shifts,
      [person] = preview.employees;
    const input = fixture(person.sourceSchedule?.weekday ?? "");
    input.shifts = [shift];
    input.employees = [{ ...person, id: "person", activeFrom: "2020-01-01" }];
    input.assignments[1].shiftId = shift.id;
    input.mixed42Sectors = [person.sector];
    for (const mode of ["REST_ONLY", "DAYS_AND_HOURS", "HOURS_ONLY"] as const) {
      const source = { ...input, generationMode: mode };
      const before = structuredClone(source),
        result = prepareGeneration(source);
      expect(result.preparation).toMatchObject({ includedEmployees: 1, adjustedEmployeeIds: [], excludedEmployeeIds: [] });
      expect(result.input.employees[0]).toMatchObject({
        planningEnabled: true,
        simulationDailyMinutes: minutes,
        fixedImportedShiftId: shift.id,
        shiftIds: [shift.id],
      });
      expect(result.input.assignments).toEqual(before.assignments);
      expect(result.input.shifts).toEqual([shift]);
      expect(source).toEqual(before);
    }
    const unlocked = { ...input, assignments: [] };
    expect(prepareRoster(unlocked, 40, "BRANCH_DEFAULT").shifts).toEqual([shift]);
    expect(adaptCompatibleSchedules(unlocked, "BOTH").input.employees).toEqual(unlocked.employees);
  });
  it("keeps a manually edited clock on its date and the original on new workdays", () => {
    const source = fixture("07:00-11:00");
    source.shifts = [{ id: "short", name: "Curto", segments: [{ start: 420, end: 660, kind: "WORK" }] }];
    const employee = { ...source.employees[0], shiftIds: ["short"], sourceSchedule: undefined };
    source.employees = [
      withManualShiftOverride(employee, {
        catalogCode: 1500,
        shiftId: "late",
        markings: ["08:00", "12:00", "00:00", "00:00"],
        effectiveFrom: "2026-11-03",
        effectiveUntil: "2026-11-03",
      }),
    ];
    source.assignments = [];
    const edited = materializeManualShiftOverrides({ ...source, generationMode: "HOURS_ONLY" });
    expect(manualShiftIssues(edited)).toEqual([]);
    const input = prepareGeneration({ ...edited, generationMode: "DAYS_AND_HOURS" }).input;
    const work = { employeeId: "person", date: "2026-11-03", kind: "WORK" as const, shiftId: "late" };
    expect(matchesRestOnlyReferences(input, [work])).toBe(true);
    expect(matchesRestOnlyReferences(input, [{ ...work, date: "2026-11-04" }])).toBe(false);
    expect(matchesRestOnlyReferences(input, [{ ...work, date: "2026-11-04", shiftId: "short" }])).toBe(true);
    expect(matchesRestOnlyReferences(input, [{ employeeId: work.employeeId, date: work.date, kind: "OFF" }])).toBe(true);
  });
  it("does not exclude a six-hour-and-one-minute principal reference or a compatible 42h clock", () => {
    for (const weekday of ["07:00-10:00 / 11:00-14:01", "08:00-12:00 / 13:00-17:24"]) {
      expect(applyRestEligibility(fixture(weekday).employees[0]).planningEnabled).not.toBe(false);
    }
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
