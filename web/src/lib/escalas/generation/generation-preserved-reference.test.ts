import { describe, expect, it, beforeEach, vi } from "vitest";
import { newEmployee, newInput as newCivilInput } from "@/components/escalas/workspace/workspace-model";
import { dateRange } from "../dates";
import { newLegacyInput as newInput } from "../calendar/legacy-calendar-test-fixture";
import { matchesRestOnlyReferences, prepareGeneration } from "./generation";
import { usesMixed42 } from "../validation/labor-rules";
import { preparedShiftSignature, prepareRoster } from "./preparation";
import { escalaInputSchema } from "../schema";
import { materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
import type { EscalaInput, EscalaShift, WeeklyHours } from "../types";

const clock = (value: number) => `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
const paid = (shift: EscalaShift) => shift.segments.reduce((total, part) => total + (part.kind === "BREAK" ? 0 : part.end - part.start), 0);

function fixture(imported: WeeklyHours = 42, requested: WeeklyHours = imported): EscalaInput {
  const input = newInput("08", "Loja", "2026-11", requested);
  input.startDate = "2026-11-02";
  input.endDate = "2026-11-15";
  delete input.visibleMonth;
  input.generationMode = "DAYS_AND_HOURS";
  const firstEnd = imported === 44 ? 738 : 720;
  const secondStart = firstEnd + 60;
  const end = 540 + imported * 12;
  input.shifts = [
    {
      id: "imported",
      name: "Original do arquivo",
      segments: [
        { start: 480, end: firstEnd, kind: "WORK" },
        { start: firstEnd, end: secondStart, kind: "BREAK" },
        { start: secondStart, end, kind: "WORK" },
      ],
    },
  ];
  input.employees = [
    {
      ...newEmployee(imported, "imported"),
      id: "p1",
      registration: "001",
      name: "Pessoa",
      sector: "Caixa",
      role: "Operador",
      weeklyHoursMode: "BRANCH",
      scheduleMode: "TIMED",
      sourceSchedule: {
        report: "FPRE136",
        code: "001",
        description: "Referência importada",
        weekday: `08:00-${clock(firstEnd)} / ${clock(secondStart)}-${clock(end)}`,
        saturday: "08:00-12:00",
      },
    },
  ];
  input.assignments = [];
  input.demands = [];
  return input;
}

function decemberWithManualClock(effectiveFrom = "2026-12-01", effectiveUntil = "2026-12-31"): EscalaInput {
  const monthly = newCivilInput("08", "Loja", "2026-12", 42),
    imported = fixture();
  return {
    ...monthly,
    generationMode: "DAYS_AND_HOURS",
    storeClosingMinutes: 990,
    shifts: imported.shifts,
    employees: [
      withManualShiftOverride(imported.employees[0], {
        shiftId: "catalog-1500",
        catalogCode: 1500,
        effectiveFrom,
        effectiveUntil,
        markings: ["07:00", "11:00", "12:00", "16:24"],
      }),
    ],
  };
}

describe("imported clocks already compatible with the chosen 5x2 journey", () => {
  it.each([40, 42, 44] as const)("keeps the exact imported %ih reference in both generation modes", hours => {
    for (const generationMode of ["REST_ONLY", "HOURS_ONLY", "DAYS_AND_HOURS"] as const) {
      const input = { ...fixture(hours), generationMode },
        before = structuredClone(input);
      const first = prepareGeneration(input).input,
        person = first.employees[0];
      expect(person.fixedImportedShiftId).toEqual(expect.any(String));
      const reference = first.shifts.find(shift => shift.id === person.fixedImportedShiftId);
      expect(reference?.segments).toEqual(input.shifts[0].segments);
      expect(person.sourceSchedule).toEqual(input.employees[0].sourceSchedule);
      expect(person.weeklyHours).toBe(hours);
      expect(escalaInputSchema.safeParse(first).success).toBe(true);
      const second = prepareGeneration(first).input;
      expect(second.employees[0].fixedImportedShiftId).toBe(person.fixedImportedShiftId);
      expect(second.shifts.find(shift => shift.id === person.fixedImportedShiftId)?.segments).toEqual(reference?.segments);
      expect(input).toEqual(before);
    }
  });

  it.each([
    [44, 42],
    [44, 40],
    [42, 40],
  ] as const)("still adapts %ih references to a requested %ih journey", (imported, requested) => {
    const input = fixture(imported, requested),
      before = structuredClone(input);
    const result = prepareGeneration(input).input,
      person = result.employees[0];
    expect(person.fixedImportedShiftId).toEqual(expect.any(String));
    expect(person.weeklyHours).toBe(requested);
    const options = person.shiftIds.map(id => result.shifts.find(shift => shift.id === id) as EscalaShift);
    expect(options).toHaveLength(1);
    expect(options.every(shift => paid(shift) === requested * 12)).toBe(true);
    expect(person.sourceSchedule).toEqual(input.employees[0].sourceSchedule);
    expect(input).toEqual(before);
  });

  it("does not treat a branch default of 42h as evidence that a 7h20 imported day is compatible", () => {
    const input = fixture();
    input.shifts[0].segments[2].end = 980;
    if (!input.employees[0].sourceSchedule) throw new Error("Missing source fixture");
    input.employees[0].sourceSchedule.weekday = "08:00-12:00 / 13:00-16:20";
    const result = prepareGeneration(input).input,
      person = result.employees[0];
    expect(person.weeklyHours).toBe(42);
    expect(person.fixedImportedShiftId).toEqual(expect.any(String));
    expect(person.shiftIds.every(id => paid(result.shifts.find(shift => shift.id === id) as EscalaShift) === 504)).toBe(true);
  });

  it("preserves a compatible imported meal rather than moving it because of the automatic block preference", () => {
    const input = fixture();
    input.policy.limitContinuousWorkBlocks = true;
    input.shifts[0].segments = [
      { start: 480, end: 750, kind: "WORK" },
      { start: 750, end: 810, kind: "BREAK" },
      { start: 810, end: 1044, kind: "WORK" },
    ];
    if (!input.employees[0].sourceSchedule) throw new Error("Missing source fixture");
    input.employees[0].sourceSchedule.weekday = "08:00-12:30 / 13:30-17:24";
    const result = prepareGeneration(input).input,
      id = result.employees[0].fixedImportedShiftId;
    expect(id).toEqual(expect.any(String));
    expect(result.shifts.find(shift => shift.id === id)?.segments).toEqual(input.shifts[0].segments);
  });

  it("restores an unchanged imported reference from saved automatic proposals instead of retaining a displaced meal", () => {
    const input = fixture();
    input.policy.limitContinuousWorkBlocks = true;
    input.shifts[0].segments = [
      { start: 480, end: 750, kind: "WORK" },
      { start: 750, end: 810, kind: "BREAK" },
      { start: 810, end: 1044, kind: "WORK" },
    ];
    if (!input.employees[0].sourceSchedule) throw new Error("Missing source fixture");
    input.employees[0].sourceSchedule.weekday = "08:00-12:30 / 13:30-17:24";
    const saved = prepareRoster({ ...input, simulation: true }, 42),
      before = structuredClone(saved);
    const result = prepareGeneration(saved).input,
      id = result.employees[0].fixedImportedShiftId;
    expect(id).toEqual(expect.any(String));
    expect(preparedShiftSignature(result.shifts.find(shift => shift.id === id) as EscalaShift)).toBe(preparedShiftSignature(input.shifts[0]));
    expect(saved).toEqual(before);
  });

  it("rejects free-day clock substitutions while retaining a different clock only on its locked date", () => {
    const input = fixture(),
      later = structuredClone(input.shifts[0]);
    later.id = "later";
    later.segments = later.segments.map(part => ({ ...part, start: part.start + 30, end: part.end + 30 }));
    input.shifts.push(later);
    input.employees[0].shiftIds.unshift(later.id);
    input.assignments = [
      { employeeId: "p1", date: "2026-11-02", kind: "WORK", shiftId: "later", locked: true },
      { employeeId: "p1", date: "2026-11-03", kind: "ABSENCE", locked: true },
    ];
    const result = prepareGeneration(input).input,
      id = result.employees[0].fixedImportedShiftId;
    expect(result.assignments).toEqual(input.assignments);
    expect(matchesRestOnlyReferences(result, [...input.assignments, { employeeId: "p1", date: "2026-11-04", kind: "WORK", shiftId: id }])).toBe(true);
    expect(matchesRestOnlyReferences(result, [{ employeeId: "p1", date: "2026-11-04", kind: "WORK", shiftId: "later" }])).toBe(false);
  });

  it("keeps explicitly selected mixed 42h distribution available instead of pinning the uniform imported reference", () => {
    const input = fixture();
    input.mixed42Sectors = ["Caixa"];
    const result = prepareGeneration(input).input,
      person = result.employees[0];
    expect(person.fixedImportedShiftId).toBeUndefined();
    expect(new Set(person.shiftIds.map(id => paid(result.shifts.find(shift => shift.id === id) as EscalaShift)))).toEqual(new Set([480, 540]));
  });

  it("normalizes a legacy short-day marker before applying explicitly selected mixed 42h", () => {
    const input = fixture();
    input.mixed42Sectors = ["Caixa"];
    input.employees[0].simulationDailyMinutes = 350;
    const before = structuredClone(input),
      result = prepareGeneration(input).input,
      person = result.employees[0];
    expect(person.simulationDailyMinutes).toBeUndefined();
    expect(usesMixed42(result, person)).toBe(true);
    expect(person.fixedImportedShiftId).toBeUndefined();
    expect(new Set(person.shiftIds.map(id => paid(result.shifts.find(shift => shift.id === id) as EscalaShift)))).toEqual(new Set([480, 540]));
    expect(person.sourceSchedule).toEqual(before.employees[0].sourceSchedule);
    expect(input).toEqual(before);
  });

  it.each(["DAYS_AND_HOURS", "HOURS_ONLY", "REST_ONLY"] as const)("mantém as 6h confirmadas entre opções mistas em %s", generationMode => {
    const full = fixture(),
      input = newCivilInput("01", "Loja", "2026-12", 42);
    const person = { ...full.employees[0], sourceSchedule: undefined, simulationDailyMinutes: 360, shiftIds: ["short", "imported"] };
    input.employees = [person];
    input.generationMode = generationMode;
    input.shifts = [
      ...full.shifts,
      {
        id: "short",
        name: "Jornada reduzida",
        segments: [
          { start: 480, end: 660, kind: "WORK" },
          { start: 660, end: 675, kind: "BREAK" },
          { start: 675, end: 855, kind: "WORK" },
        ],
      },
    ];
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
    expect(prepareRoster(input, 42).employees[0]).toMatchObject({ simulationDailyMinutes: 360, fixedImportedShiftId: "short", shiftIds: ["short"] });
    const prepared = prepareGeneration(input).input;
    expect(prepared.employees[0]).toMatchObject({ simulationDailyMinutes: 360, fixedImportedShiftId: "short" });
    expect(matchesRestOnlyReferences(prepared, [{ employeeId: person.id, date: "2026-12-14", kind: "WORK", shiftId: "imported" }])).toBe(false);
    const withOfficial = prepareGeneration({ ...input, employees: [{ ...person, sourceSchedule: full.employees[0].sourceSchedule }] }).input;
    expect(withOfficial.employees[0].simulationDailyMinutes).toBeUndefined();
    expect(withOfficial.employees[0].shiftIds).toContain("imported");
  });

  it("não ressuscita um marcador de 6h sem opção correspondente", () => {
    const full = fixture(),
      input = newCivilInput("01", "Loja", "2026-12", 42);
    input.employees = [{ ...full.employees[0], sourceSchedule: undefined, simulationDailyMinutes: 360 }];
    input.shifts = full.shifts;
    const result = prepareGeneration(input).input;
    expect(result.employees[0].simulationDailyMinutes).toBeUndefined();
    expect(result.employees[0].shiftIds.map(id => paid(result.shifts.find(shift => shift.id === id) as EscalaShift))).toEqual([504]);
  });

  it("does not restore an old imported clock over an explicitly edited manual reference", () => {
    const input = fixture(),
      manual = input.shifts[0];
    manual.id = "manual-selected";
    manual.segments = manual.segments.map(part => ({ ...part, start: part.start + 15, end: part.end + 15 }));
    input.employees[0].shiftIds = [manual.id];
    const before = structuredClone(input),
      result = prepareGeneration(input).input;
    expect(result.employees[0].fixedImportedShiftId).toBe("manual-selected");
    expect(result.shifts).toEqual(before.shifts);
    expect(input).toEqual(before);
  });

  it("discards a stale imported-clock restriction when the requested journey changes", () => {
    const input = fixture(44, 42);
    input.employees[0].fixedImportedShiftId = "imported";
    const result = prepareGeneration(input).input,
      person = result.employees[0];
    expect(person.fixedImportedShiftId).toEqual(expect.any(String));
    expect(person.fixedImportedShiftId).not.toBe("imported");
    expect(person.shiftIds.every(id => paid(result.shifts.find(shift => shift.id === id) as EscalaShift) === 504)).toBe(true);
  });

  it("requires an explicit correction when an unchanged compatible import exceeds the store closing", () => {
    const input = fixture();
    input.storeClosingMinutes = 1020;
    expect(() => prepareGeneration(input)).toThrow(/importado.*fechamento|fechamento.*importado/i);
  });

  it.each(["DAYS_AND_HOURS", "HOURS_ONLY", "REST_ONLY"] as const)("prepares %s without adapting an unused imported clock", generationMode => {
    const input = { ...decemberWithManualClock(), generationMode };
    input.assignments = [
      { employeeId: "p1", date: "2026-12-04", kind: "ABSENCE", locked: true },
      { employeeId: "p1", date: "2026-12-05", kind: "OFF", locked: true },
    ];
    const snapshot = structuredClone(input),
      prepared = prepareGeneration(input);
    const person = prepared.input.employees[0];
    expect(person.shiftIds).toEqual(["imported"]);
    expect(person.manualShiftByDate).toEqual(Object.fromEntries(dateRange(input.startDate, input.endDate).map(date => [date, "catalog-1500"])));
    expect(prepared.input.shifts.map(shift => shift.id)).toEqual(["imported", "catalog-1500"]);
    expect(prepared.input.assignments).toEqual(expect.arrayContaining(snapshot.assignments));
    expect(prepared.preparation.adjustedEmployeeIds).not.toContain("p1");
    expect(escalaInputSchema.safeParse(prepared.input).success).toBe(true);
    expect(input).toEqual(snapshot);
  });

  it("does not require an ordinary clock for dates governed by retained workbook history", () => {
    const input = decemberWithManualClock("2026-12-02");
    input.scheduleWorkbookDates = dateRange("2026-12-02", input.endDate);
    const historical = { employeeId: "p1", date: "2026-12-01", kind: "WORK" as const, shiftId: "imported", locked: true };
    input.assignments = [historical];
    const prepared = prepareGeneration(input).input;
    expect(prepared.assignments).toContainEqual(historical);
    expect(prepared.employees[0].manualShiftByDate).not.toHaveProperty(historical.date);
    expect(prepared.employees[0].shiftIds).toEqual(["imported"]);
  });

  it.each([false, true])("keeps a base reference in fixed-weekend REST_ONLY with all editable clocks set manually (nominal=%s)", preserveImplicitLocks => {
    const draft = decemberWithManualClock("2026-12-13");
    const saved = materializeManualShiftOverrides({
      ...draft,
      branchCode: "01",
      branchName: "Matriz",
      generationMode: "REST_ONLY",
      storeClosingMinutes: 1080,
      scheduleWorkbookLegacyPrefixOmitted: true,
      scheduleWorkbookDates: dateRange("2026-12-13", draft.endDate),
      assignments: [{ employeeId: "p1", date: "2026-12-14", kind: "WORK", shiftId: "catalog-1500", locked: false }],
    });
    const before = structuredClone(saved);
    expect(escalaInputSchema.safeParse(saved).success).toBe(true);
    const { input } = prepareGeneration(saved, { officialFpre136EmployeeIds: ["p1"], preserveImplicitLocks });
    expect(escalaInputSchema.parse(input).employees[0]).toMatchObject({
      shiftIds: ["imported"],
      manualShiftBaseIds: ["imported"],
      fixedImportedShiftId: undefined,
      manualShiftByDate: saved.employees[0].manualShiftByDate,
    });
    expect(input.shifts).toContainEqual(saved.shifts[0]);
    expect(input.assignments).toContainEqual(saved.assignments[0]);
    expect(matchesRestOnlyReferences(input, [{ ...saved.assignments[0], shiftId: "imported" }])).toBe(false);
    expect(escalaInputSchema.safeParse(materializeManualShiftOverrides(input)).success).toBe(true);
    expect(saved).toEqual(before);
  });

  it("does not reuse an incompatible fixed-weekend base if a single editable date lacks the manual clock", () => {
    const input = decemberWithManualClock("2026-12-13", "2026-12-30");
    expect(() =>
      prepareGeneration(
        {
          ...input,
          branchCode: "01",
          branchName: "Matriz",
          generationMode: "REST_ONLY",
          storeClosingMinutes: 1080,
          scheduleWorkbookLegacyPrefixOmitted: true,
          scheduleWorkbookDates: dateRange("2026-12-13", input.endDate),
        },
        { officialFpre136EmployeeIds: ["p1"] },
      ),
    ).toThrow(expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" }));
  });

  it("still rejects a closing conflict when any editable date needs the imported clock", () => {
    const input = decemberWithManualClock("2026-12-01", "2026-12-30");
    expect(() => prepareGeneration(input)).toThrow(expect.objectContaining({ code: "ESCALA_IMPORTED_CLOSING_CONFLICT" }));
  });

  it("still rejects a blocked clock beyond closing when a manual clock covers the month", () => {
    const input = decemberWithManualClock();
    input.assignments = [{ employeeId: "p1", date: "2026-12-04", kind: "WORK", shiftId: "imported", locked: true }];
    expect(() => prepareGeneration(input)).toThrow(expect.objectContaining({ code: "ESCALA_CLOSING_LOCK_CONFLICT" }));
  });

  it("validates the selected clock itself against the closing time", () => {
    const input = { ...decemberWithManualClock(), generationMode: "HOURS_ONLY" as const, storeClosingMinutes: 960 };
    expect(() => prepareGeneration(input)).toThrow(expect.objectContaining({ code: "STORE_CLOSING_EXCEEDED" }));
  });

  it.each([
    ["late", "early"],
    ["early", "late"],
  ])("restricts REST_ONLY to usable ordinary clocks (%s, %s)", (first, second) => {
    const input = newCivilInput("08", "Loja", "2026-12", 42);
    const early: EscalaShift = {
      id: "early",
      name: "Válido",
      segments: [
        { kind: "WORK", start: 480, end: 730 },
        { kind: "BREAK", start: 730, end: 790 },
        { kind: "WORK", start: 790, end: 1044 },
      ],
    };
    const late: EscalaShift = {
      id: "late",
      name: "Histórico",
      segments: early.segments.map(part => ({
        ...part,
        start: part.start + 60,
        end: part.end + 60,
      })),
    };
    input.generationMode = "REST_ONLY";
    input.storeClosingMinutes = 1080;
    input.shifts = [early, late];
    const history = { employeeId: "p1", date: "2026-12-01", kind: "WORK" as const, shiftId: "late", locked: true };
    input.scheduleWorkbookDates = dateRange("2026-12-02", input.endDate);
    input.assignments = [history];
    input.employees = [{ ...newEmployee(42, [first, second]), id: "p1", registration: "001", name: "Pessoa", sector: "Caixa", role: "Operador" }];

    const prepared = prepareGeneration(input).input;
    expect(prepared.employees[0].shiftIds).toEqual(["early"]);
    expect(prepared.assignments).toContainEqual(history);
    expect(prepared.shifts).toContainEqual(late);
    expect(escalaInputSchema.safeParse(prepared).success).toBe(true);
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
