import { describe, expect, it, vi } from "vitest";
import { dateRange } from "../dates";
import type { EscalaInput } from "../types";
import { escalaInputSchema } from "../schema";
import { matchesRestOnlyReferences, prepareGeneration } from "../generation/generation";
import { prepareRoster } from "../generation/preparation";
import { generationScenarioBasis } from "../hours/hours-reference";
import {
  manualAssignmentIssues,
  manualShiftIssues,
  materializeManualShiftOverrides,
  resolveManualShiftWindow,
  withManualShiftOverride,
} from "./manual-override";

function fixture(hours: 42 | 44 = 42): EscalaInput {
  return {
    schemaVersion: 1,
    branchCode: "01",
    branchName: "Synthetic",
    startDate: "2026-11-02",
    endDate: "2026-11-08",
    generationMode: "HOURS_ONLY",
    defaultWeeklyHours: 42,
    timeZone: "America/Sao_Paulo",
    storeClosingMinutes: 1080,
    policy: {
      source: "",
      reviewed: false,
      reviewedBy: "",
      validFrom: "2026-01-01",
      validUntil: "2027-12-31",
      weeklyLimit: 44,
      dailyLimitMinutes: 528,
      compensationAuthorized: false,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      closedDates: [],
      holidayDates: [],
      authorizedHolidayDates: [],
      holidayRestAllowed: false,
      nightWorkReviewed: false,
    },
    employees: [
      {
        id: "e",
        registration: "001",
        name: "Synthetic",
        sector: "A",
        role: "Repositor",
        weeklyHours: hours,
        weeklyHoursMode: "BRANCH",
        planningEnabled: true,
        scheduleMode: "TIMED",
        activeFrom: "",
        shiftIds: ["source"],
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        maxConsecutiveSundays: 1,
        preferredOffDays: [],
        historyKnown: false,
        history: [],
        sourceSchedule: {
          report: "FPRE136",
          code: "X",
          description: "Original CSV",
          weekday: hours === 44 ? "07:00-11:00 / 13:00-17:48" : "07:00-11:00 / 13:00-17:24",
          saturday: "07:00-11:00",
        },
      },
    ],
    shifts: [
      {
        id: "source",
        name: "Original",
        segments: [
          { start: 420, end: 660, kind: "WORK" },
          { start: 660, end: 780, kind: "BREAK" },
          { start: 780, end: hours === 44 ? 1068 : 1044, kind: "WORK" },
        ],
      },
    ],
    demands: [],
    assignments: [],
  };
}
const choice = {
  catalogCode: 1500,
  shiftId: "catalog-1500",
  markings: ["08:00", "12:00", "13:00", "17:24"] as const,
  effectiveFrom: "2026-11-03",
  effectiveUntil: "2026-11-05",
};
function selected(hours: 42 | 44 = 42) {
  const value = fixture(hours);
  value.employees[0] = withManualShiftOverride(value.employees[0], choice);
  return materializeManualShiftOverrides(value);
}
describe("dated catalog selection on real-shaped CSV references", () => {
  it.each([
    { mode: "HOURS_ONLY", hours: "05h", marks: ["08:00", "10:30", "10:45", "13:15"], valid: false },
    { mode: "DAYS_AND_HOURS", hours: "08h24", marks: ["08:00", "12:00", "13:00", "17:24"], valid: false },
    { mode: "HOURS_ONLY", hours: "06h", marks: ["08:00", "11:00", "11:15", "14:15"], valid: true },
  ] as const)("preserva jornada reduzida de 6h mesmo na transição: $hours em $mode", ({ mode, marks, valid }) => {
    const value = fixture();
    value.startDate = "2026-12-01";
    value.endDate = "2026-12-31";
    value.planningWeekStartsOn = "SUNDAY";
    value.policy.allowSingleRestDec2026Transition = true;
    value.policy.minMealMinutes = 15;
    value.generationMode = mode;
    value.shifts[0].segments = [{ start: 420, end: 780, kind: "WORK" }];
    const person = value.employees[0];
    if (!person.sourceSchedule) throw new Error("FPRE136 fixture");
    person.sourceSchedule.weekday = "07:00-13:00 / 00:00-00:00";
    value.employees[0] = withManualShiftOverride(person, { ...choice, effectiveFrom: "2026-12-14", effectiveUntil: "2026-12-14", markings: marks });
    const prepared = materializeManualShiftOverrides(value);
    expect(prepared.assignments).toEqual([]);
    if (valid) expect(manualShiftIssues(prepared)).toEqual([]);
    else
      expect(manualShiftIssues(prepared)).toContainEqual(
        expect.objectContaining({
          code: "MANUAL_SHIFT_WEEKLY_HOURS",
          date: "2026-12-14",
          referenceMinutes: 360,
        }),
      );
  });

  it("looks up protected assignments without rescanning the full roster for each selected day", () => {
    const value = fixture();
    value.startDate = "2026-12-01";
    value.endDate = "2026-12-31";
    const dated = { ...choice, effectiveFrom: value.startDate, effectiveUntil: value.endDate };
    const dates = dateRange(value.startDate, value.endDate);
    const template = value.employees[0];
    value.employees = Array.from({ length: 80 }, (_, index) =>
      withManualShiftOverride({ ...template, id: `branch-person-${index}`, activeFrom: value.startDate }, dated),
    );
    value.assignments = value.employees.flatMap(person => dates.map(date => ({ employeeId: person.id, date, kind: "OFF" as const })));
    value.assignments[value.assignments.length - 1] = {
      employeeId: value.employees[79].id,
      date: value.endDate,
      kind: "WORK",
      shiftId: "source",
      locked: true,
    };
    const prepared = materializeManualShiftOverrides(value);
    const scan = vi.spyOn(prepared.assignments, "find");
    try {
      expect(manualShiftIssues(prepared)).toEqual([
        expect.objectContaining({
          code: "MANUAL_SHIFT_LOCK_CONFLICT",
          employeeId: "branch-person-79",
          date: "2026-12-31",
        }),
      ]);
      expect(scan.mock.calls.length).toBe(0);
    } finally {
      scan.mockRestore();
    }
  });

  it("materializes only the dates inside the visible workbook and employment window", () => {
    const value = fixture();
    value.startDate = "2026-12-01";
    value.endDate = "2026-12-31";
    value.scheduleWorkbookDates = dateRange("2026-12-13", value.endDate);
    value.employees[0] = withManualShiftOverride(
      { ...value.employees[0], activeFrom: "2026-12-11", activeUntil: "2026-12-15" },
      { ...choice, effectiveFrom: "2026-12-11", effectiveUntil: "2026-12-15" },
    );
    const result = materializeManualShiftOverrides(value);
    expect(result.employees[0].manualShiftByDate).toEqual({ "2026-12-13": choice.shiftId, "2026-12-14": choice.shiftId, "2026-12-15": choice.shiftId });
    expect(result.assignments).toEqual([]);
    expect(escalaInputSchema.safeParse(result).success).toBe(true);
    const byDate = result.employees[0].manualShiftByDate as Record<string, string>;
    byDate["2026-12-12"] = "source";
    expect(escalaInputSchema.safeParse(result).success).toBe(false);
    byDate["2026-12-12"] = choice.shiftId;
    // Read compatible old maps; nothing on the historical day is sent as a manual choice.
    expect(escalaInputSchema.safeParse(result).success).toBe(true);
  });

  it("leaves old administrative selections and protected assignments intact without validating them as work", () => {
    const value = selected();
    value.employees[0].sector = "  Afastados ";
    value.assignments = [{ employeeId: "e", date: "2026-11-03", kind: "WORK", shiftId: "source", locked: true }];
    value.shifts = value.shifts.filter(shift => shift.id !== choice.shiftId);
    const before = structuredClone(value);
    expect(materializeManualShiftOverrides(value)).toEqual(before);
    expect(manualShiftIssues(value)).toEqual([]);
    expect(manualAssignmentIssues(value, [])).toEqual([]);
    expect(value).toEqual(before);
  });

  it.each(["ABSENCE", "HOLIDAY", "OFF"] as const)("does not reject preserved %s for an inadmissible conditional clock", kind => {
    const value = fixture();
    value.employees[0] = withManualShiftOverride(value.employees[0], {
      ...choice,
      shiftId: "late-conditional",
      markings: ["14:00", "18:00", "19:00", "23:00"],
    });
    value.assignments = ["2026-11-03", "2026-11-04", "2026-11-05"].map(date => ({ employeeId: "e", date, kind, ...(kind === "OFF" ? { locked: true } : {}) }));
    const prepared = materializeManualShiftOverrides(value),
      original = structuredClone(prepared);
    expect(prepared.employees[0].shiftIds).toEqual(["source"]);
    expect(manualShiftIssues(prepared)).toEqual([]);
    expect(manualAssignmentIssues(prepared)).toEqual([]);
    expect(prepareGeneration(prepared).input.assignments).toEqual(prepared.assignments);
    expect(prepared).toEqual(original);
    const missing = structuredClone(prepared);
    missing.shifts = missing.shifts.filter(s => s.id !== "late-conditional");
    expect(manualShiftIssues(missing).some(issue => issue.code === "MANUAL_SHIFT_MISSING")).toBe(true);
  });
  it.each([42, 44] as const)("keeps explicit selection through preparation and serialization of a %ih import", hours => {
    const value = selected(hours),
      original = structuredClone(value);
    const prepared = prepareGeneration(value).input;
    expect(prepared.employees[0].manualShiftByDate).toEqual({ "2026-11-03": "catalog-1500", "2026-11-04": "catalog-1500", "2026-11-05": "catalog-1500" });
    expect(prepared.employees[0].shiftIds).not.toContain("catalog-1500");
    expect(prepared.employees[0].fixedImportedShiftId).toBe(prepared.employees[0].shiftIds[0]);
    expect(prepared.employees[0].fixedImportedShiftId).not.toBe("catalog-1500");
    expect(matchesRestOnlyReferences(prepared, [{ employeeId: "e", date: "2026-11-04", kind: "WORK", shiftId: "catalog-1500" }])).toBe(true);
    expect(matchesRestOnlyReferences(prepared, [{ employeeId: "e", date: "2026-11-06", kind: "WORK", shiftId: "catalog-1500" }])).toBe(false);
    expect(prepared.employees[0].sourceSchedule).toEqual(value.employees[0].sourceSchedule);
    expect(prepared.shifts.find(s => s.id === "source")).toEqual(value.shifts.find(s => s.id === "source"));
    expect(prepared.shifts.find(s => s.id === "catalog-1500")).toEqual(value.shifts.find(s => s.id === "catalog-1500"));
    expect(prepared.assignments).toEqual([]);
    const roundtrip = escalaInputSchema.parse(JSON.parse(JSON.stringify(prepared)));
    expect(prepareGeneration(roundtrip).input.employees[0].manualShiftByDate).toEqual(prepared.employees[0].manualShiftByDate);
    expect(prepareRoster(value, 42).employees[0].manualShiftByDate).toEqual(prepared.employees[0].manualShiftByDate);
    expect(value).toEqual(original);
  });
  it("normalizes overlapping updates without extending their dates", () => {
    const person = withManualShiftOverride(selected().employees[0], {
      ...choice,
      catalogCode: 1501,
      shiftId: "catalog-1501",
      effectiveFrom: "2026-11-04",
      effectiveUntil: "2026-11-04",
    });
    expect(person.manualShiftOverrides?.map(c => [c.catalogCode, c.effectiveFrom, c.effectiveUntil])).toEqual([
      [1500, "2026-11-03", "2026-11-03"],
      [1501, "2026-11-04", "2026-11-04"],
      [1500, "2026-11-05", "2026-11-05"],
    ]);
  });
  it("stops at the next planned clock, then carries only the latest open-ended segment", () => {
    const value = fixture();
    const later = resolveManualShiftWindow(value, value.employees[0], "2026-11-06");
    const planned = withManualShiftOverride(value.employees[0], { ...choice, ...later });
    const earlier = resolveManualShiftWindow(value, planned, "2026-11-03");
    expect(earlier).toEqual({ effectiveFrom: "2026-11-03", effectiveUntil: "2026-11-05" });
    const applied = withManualShiftOverride(planned, { ...choice, catalogCode: 1501, shiftId: "catalog-1501", ...earlier });
    const updated = withManualShiftOverride(applied, {
      ...choice,
      catalogCode: 1502,
      shiftId: "catalog-1502",
      ...resolveManualShiftWindow(value, applied, "2026-11-07"),
    });
    expect(updated.manualShiftOverrides?.map(part => [part.catalogCode, part.effectiveUntil, part.continues])).toEqual([
      [1501, "2026-11-05", undefined],
      [1500, "2026-11-06", undefined],
      [1502, "2026-11-08", true],
    ]);
  });
  it("treats a change of the effective dates as a local adjustment that validation still checks", () => {
    const first = selected(),
      next = structuredClone(first);
    (next.employees[0].manualShiftOverrides as NonNullable<(typeof next.employees)[0]["manualShiftOverrides"]>)[0].effectiveUntil = "2026-11-06";
    expect(generationScenarioBasis(next)).toBe(generationScenarioBasis(first));
    // The saved roster must follow the new window: a day left on the old clock is reported, not silently accepted.
    next.assignments = [{ employeeId: "e", date: "2026-11-06", kind: "WORK", shiftId: "source" }];
    const days = new Set(next.employees[0].manualShiftByDate ? Object.keys(next.employees[0].manualShiftByDate) : []);
    expect(days.has("2026-11-06")).toBe(false);
    const renewed = materializeManualShiftOverrides(next);
    expect(manualAssignmentIssues(renewed).some(i => i.code === "MANUAL_SHIFT_MISMATCH")).toBe(true);
  });
  it("does not rewrite absence, holiday, off or locked records, or invent attendance", () => {
    const value = selected();
    value.assignments = [
      { employeeId: "e", date: "2026-11-02", kind: "WORK", shiftId: "source", locked: false },
      { employeeId: "e", date: "2026-11-03", kind: "ABSENCE" },
      { employeeId: "e", date: "2026-11-04", kind: "OFF" },
      { employeeId: "e", date: "2026-11-05", kind: "HOLIDAY" },
      { employeeId: "e", date: "2026-11-06", kind: "WORK", shiftId: "source", locked: true },
    ];
    expect(prepareGeneration(value).input.assignments).toEqual(value.assignments);
    expect(manualAssignmentIssues(value)).toEqual([]);
    value.assignments[1] = { employeeId: "e", date: "2026-11-03", kind: "WORK", shiftId: "source", locked: true };
    expect(manualShiftIssues(value).some(i => i.code === "MANUAL_SHIFT_LOCK_CONFLICT")).toBe(true);
  });
  it("rejects wrong work clocks inside and manual-only clocks outside the selected interval", () => {
    const value = selected();
    value.assignments = [{ employeeId: "e", date: "2026-11-03", kind: "WORK", shiftId: "source" }];
    expect(manualAssignmentIssues(value).some(i => i.code === "MANUAL_SHIFT_MISMATCH")).toBe(true);
    value.assignments[0] = { employeeId: "e", date: "2026-11-02", kind: "WORK", shiftId: "catalog-1500" };
    expect(manualAssignmentIssues(value).some(i => i.code === "MANUAL_SHIFT_OUTSIDE_RANGE")).toBe(true);
  });
  it("blocks incompatible hours, meal and closing without editing selected marks", () => {
    const value = selected();
    value.storeClosingMinutes = 1000;
    expect(manualShiftIssues(value).some(i => i.code === "STORE_CLOSING_EXCEEDED")).toBe(true);
    value.storeClosingMinutes = 1080;
    value.defaultWeeklyHours = 40;
    expect(manualShiftIssues(value).some(i => i.code === "MANUAL_SHIFT_WEEKLY_HOURS")).toBe(true);
    const meal = selected();
    meal.policy.minMealMinutes = 90;
    expect(manualShiftIssues(meal).some(i => i.code === "MEAL_INTERVAL")).toBe(true);
  });
  it("rejects malformed, overlapping, out-of-employment and forged derived selections at the boundary", () => {
    const value = selected();
    expect(escalaInputSchema.safeParse(value).success).toBe(true);
    for (const change of [
      (v: EscalaInput) => {
        (v.employees[0].manualShiftOverrides as NonNullable<(typeof v.employees)[0]["manualShiftOverrides"]>)[0].effectiveFrom = "2026-02-30";
      },
      (v: EscalaInput) => {
        (v.employees[0].manualShiftOverrides as NonNullable<(typeof v.employees)[0]["manualShiftOverrides"]>).push(choice);
      },
      (v: EscalaInput) => {
        v.employees[0].activeFrom = "2026-11-04";
      },
      (v: EscalaInput) => {
        (v.employees[0].manualShiftByDate as NonNullable<(typeof v.employees)[0]["manualShiftByDate"]>)["2026-11-02"] = "source";
      },
    ]) {
      const changed = structuredClone(value);
      change(changed);
      expect(escalaInputSchema.safeParse(changed).success).toBe(false);
    }
  });
});
