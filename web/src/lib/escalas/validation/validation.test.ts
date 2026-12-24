import { vi, describe, expect, it } from "vitest";
import { assertHolidayLocks } from "../calendar/calendar";
import { addDays, dateRange, dayOfWeek } from "../dates";
import { escalaInputSchema } from "../schema";
import type { EscalaAssignment, EscalaInput, WeeklyHours } from "../types";
import { validateEscala, validateEscalaProposal, validateSavedEscala } from "./validation";
import { SUPERMARKET_CCT } from "./labor-rules";

import { materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
function fixture(hours: WeeklyHours = 42, weeks = 1): EscalaInput {
  const startDate = "2026-10-26";
  const endDate = addDays(startDate, weeks * 7 - 1);
  const id = "person-1";
  const make = (date: string): EscalaAssignment => ({
    employeeId: id,
    date,
    kind: dayOfWeek(date) < 5 ? "WORK" : "OFF",
    ...(dayOfWeek(date) < 5 ? { shiftId: "day" } : {}),
  });
  return {
    schemaVersion: 1,
    branchCode: "02",
    branchName: "Filial 02",
    startDate,
    endDate,
    defaultWeeklyHours: hours,
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "Instrumento de referência confirmado para o cenário de teste",
      validFrom: "2026-01-01",
      validUntil: "2027-12-31",
      reviewed: true,
      reviewedBy: "Responsável de teste",
      weeklyLimit: 44,
      dailyLimitMinutes: 600,
      compensationAuthorized: true,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      closedDates: [],
      holidayDates: [],
      authorizedHolidayDates: [],
      holidayRestAllowed: true,
      nightWorkReviewed: false,
    },
    employees: [
      {
        id,
        registration: "0001",
        name: "Ana Silva",
        sector: "Reposição",
        role: "Repositor",
        weeklyHours: hours,
        shiftIds: ["day"],
        activeFrom: "2020-01-01",
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        maxConsecutiveSundays: 2,
        sundayRestRule: "COMMERCE",
        preferredOffDays: [],
        historyKnown: true,
        history: dateRange(addDays(startDate, -21), addDays(startDate, -1)).map(make),
      },
    ],
    shifts: [
      {
        id: "day",
        name: "Diurno",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 780 + hours * 12 - 240, kind: "WORK" },
        ],
      },
    ],
    demands: dateRange(startDate, endDate).map(day => ({
      id: `d-${day}`,
      date: day,
      sector: "Reposição",
      start: 480,
      end: 720,
      minimum: dayOfWeek(day) < 5 ? 1 : 0,
    })),
    assignments: dateRange(startDate, endDate).map(make),
  };
}

function codes(input: EscalaInput) {
  return validateEscala(input).issues.map(issue => issue.code);
}

// These cases exercise the optional coverage advisories, which production keeps off by default.
vi.stubEnv("NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES", "1");

describe("independent Escalas validation", () => {
  it.each(["2026-10-30", "2026-11-01"])("treats an additional closed holiday %s as neither work nor ordinary rest", date => {
    const input = fixture();
    input.demands = [];
    input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [date], closedDates: [date], paidHolidayDates: [], holidayRestAllowed: false };
    input.assignments = input.assignments.map(assignment =>
      assignment.date === date
        ? { employeeId: assignment.employeeId, date, kind: "HOLIDAY" }
        : date.endsWith("01") && assignment.date === "2026-10-28"
          ? { employeeId: assignment.employeeId, date: assignment.date, kind: "OFF" }
          : assignment,
    );
    const result = validateEscalaProposal(input);
    expect(result.issues.filter(issue => ["HOLIDAY_INVALID", "FIVE_BY_TWO", "WEEKLY_MINUTES"].includes(issue.code))).toEqual([]);
    expect(result.summaries[0]).toMatchObject({ workedMinutes: 2016, workDays: 4, offDays: 2 });
  });

  it("retains a saved Sunday rest for hours-only without opening the holiday or allowing a locked shift", () => {
    const input = fixture();
    const date = "2026-11-01",
      sunday = input.assignments.at(-1);
    if (!sunday) throw new Error("Dia de teste ausente.");
    sunday.locked = true;
    input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [date], closedDates: [date], paidHolidayDates: [] };
    input.generationMode = "HOURS_ONLY";
    expect(assertHolidayLocks(input)).toBeUndefined();
    expect(codes(input)).not.toContain("HOLIDAY_CLOSURE");
    sunday.kind = "WORK";
    sunday.shiftId = "day";
    expect(assertHolidayLocks(input)).toBe(date);
    expect(codes(input)).toContain("HOLIDAY_CLOSURE");
  });

  it("accepts recorded 6×1 Sundays in the workbook without changing the rules for new proposals", () => {
    const input = fixture();
    Object.assign(input, { branchCode: "08", startDate: "2026-12-01", endDate: "2026-12-31", demands: [] });
    const person = input.employees[0];
    Object.assign(person, { sex: "F", sundayRestRule: "CLT_386", maxConsecutiveSundays: 1, scheduleMode: "UNTIMED" });
    person.shiftIds = [];
    person.history = [{ employeeId: person.id, date: "2026-11-29", kind: "DUTY" }];
    input.assignments = ["2026-12-06", "2026-12-13"].map(date => ({ employeeId: person.id, date, kind: "DUTY" }));
    const rotationDates = (issues: ReturnType<typeof validateEscala>["issues"]) =>
      issues.filter(issue => issue.code === "SUNDAY_ROTATION").map(issue => issue.date);
    expect(rotationDates(validateEscala(input, { workbookReview: true }).issues)).toEqual(["2026-12-13"]);
    expect(rotationDates(validateEscalaProposal(input).issues)).toEqual(["2026-12-06", "2026-12-13"]);
    const imported = { ...input, scheduleWorkbookDates: dateRange(input.startDate, input.endDate) };
    expect(rotationDates(validateSavedEscala(imported).issues)).toEqual(["2026-12-13"]);
    expect(rotationDates(validateEscalaProposal(imported).issues)).toEqual(["2026-12-06", "2026-12-13"]);
    person.sex = "M";
    person.history = [];
    expect(rotationDates(validateEscalaProposal(input).issues)).toEqual([]);
    input.assignments.push({ employeeId: person.id, date: "2026-12-20", kind: "DUTY" });
    expect(rotationDates(validateEscalaProposal(input).issues)).toEqual(["2026-12-20"]);
  });

  it("detects imported night work entering a saved rest and a civil Sunday outside the sheet", () => {
    const input = fixture();
    Object.assign(input, { branchCode: "08", startDate: "2026-12-14", endDate: "2026-12-20", scheduleWorkbookDates: ["2026-12-19"], demands: [] });
    const person = input.employees[0];
    person.sex = "F";
    person.history = [{ employeeId: person.id, date: "2026-12-13", kind: "WORK", shiftId: "day" }];
    const night = {
      ...input.shifts[0],
      id: "night",
      segments: input.shifts[0].segments.map(segment => ({
        ...segment,
        start: segment.start + 840,
        end: segment.end + 840,
      })),
    };
    input.shifts.push(night);
    person.shiftIds.push(night.id);
    input.assignments = [
      { employeeId: person.id, date: "2026-12-19", kind: "WORK", shiftId: night.id },
      { employeeId: person.id, date: "2026-12-20", kind: "OFF" },
    ];
    expect(validateEscala(input).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "OFF_OCCUPIED", date: "2026-12-20", periodStart: "2026-12-19" }),
        expect.objectContaining({ code: "SUNDAY_ROTATION", date: "2026-12-20", periodStart: "2026-12-13" }),
      ]),
    );
  });

  it("starts workday streaks and Sunday rotation on the 13th for the December transition workbook only", () => {
    const input = fixture();
    Object.assign(input, {
      branchCode: "11",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      planningWeekStartsOn: "SUNDAY",
      visibleMonth: "2026-12",
      demands: [],
      scheduleWorkbookDates: dateRange("2026-12-13", "2026-12-31"),
    });
    const person = input.employees[0];
    Object.assign(person, { sex: "F", scheduleMode: "UNTIMED", shiftIds: [], history: [] });
    const duty = (date: string): EscalaAssignment => ({ employeeId: person.id, date, kind: "DUTY" });
    input.assignments = ["2026-12-06", ...dateRange("2026-12-09", "2026-12-14")].map(duty);
    const hasSequence = (issue: { code: string }) => ["WORK_STREAK", "SUNDAY_ROTATION"].includes(issue.code);
    expect(validateSavedEscala(input).issues.filter(hasSequence)).toEqual([]);
    expect(validateEscalaProposal(input).issues.filter(hasSequence)).toEqual([]);
    expect(validateEscala({ ...input, scheduleWorkbookDates: undefined }).issues.map(issue => issue.code)).toEqual(
      expect.arrayContaining(["WORK_STREAK", "SUNDAY_ROTATION"]),
    );
    input.assignments.push(...dateRange("2026-12-15", "2026-12-18").map(duty), duty("2026-12-20"));
    expect(validateSavedEscala(input).issues.filter(hasSequence)).toEqual([
      expect.objectContaining({ code: "WORK_STREAK", date: "2026-12-18", periodStart: "2026-12-13" }),
      expect.objectContaining({ code: "SUNDAY_ROTATION", date: "2026-12-20", periodStart: "2026-12-13" }),
    ]);
  });

  it("still detects a historical shift actually occupying an imported rest on December 13", () => {
    const input = fixture();
    Object.assign(input, {
      branchCode: "11",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      planningWeekStartsOn: "SUNDAY",
      visibleMonth: "2026-12",
      demands: [],
      scheduleWorkbookDates: dateRange("2026-12-13", "2026-12-31"),
    });
    const person = input.employees[0];
    person.history = [];
    input.shifts.push({ id: "night", name: "Referência histórica sintética", segments: [{ start: 1320, end: 1500, kind: "WORK" }] });
    person.shiftIds.push("night");
    input.assignments = [
      { employeeId: person.id, date: "2026-12-12", kind: "WORK", shiftId: "night", locked: true },
      { employeeId: person.id, date: "2026-12-13", kind: "OFF" },
    ];
    expect(validateSavedEscala(input).issues).toContainEqual(expect.objectContaining({ code: "OFF_OCCUPIED", date: "2026-12-13" }));
  });

  it("honors a locked old clock only on its fixed-weekend workday", () => {
    const value = fixture();
    value.branchCode = "01";
    value.restRulesVersion = 3;
    value.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    value.demands = [];
    const old = {
      ...value.shifts[0],
      id: "old-clock",
      segments: value.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 10, end: segment.end + 10 })),
    };
    value.shifts.push(old);
    value.assignments[0] = { ...value.assignments[0], shiftId: old.id, locked: true };
    expect(codes(value)).not.toContain("SHIFT_NOT_ALLOWED");
    value.assignments[0].locked = false;
    expect(codes(value)).toContain("SHIFT_NOT_ALLOWED");
  });

  it("validates fixed weekends in the clipped December first week without an extra weekday off", () => {
    const value = fixture();
    value.branchCode = "01";
    value.simulation = true;
    value.restRulesVersion = 3;
    value.visibleMonth = "2026-12";
    value.planningWeekStartsOn = "SUNDAY";
    value.startDate = "2026-12-01";
    value.endDate = "2026-12-31";
    value.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    value.demands = [];
    const person = value.employees[0];
    person.activeFrom = value.startDate;
    person.history = [];
    person.fixedOffDays = [1];
    person.offMode = "MIXED";
    value.assignments = dateRange(value.startDate, value.endDate).map(date =>
      dayOfWeek(date) >= 5 ? { employeeId: person.id, date, kind: "OFF" } : { employeeId: person.id, date, kind: "WORK", shiftId: "day" },
    );
    expect(validateEscala(value).issues.filter(issue => issue.severity === "ERROR")).toEqual([]);
    value.assignments[0] = { ...value.assignments[0], kind: "OFF", shiftId: undefined };
    value.assignments[4] = { ...value.assignments[4], kind: "WORK", shiftId: "day" };
    expect(codes(value)).toEqual(expect.arrayContaining(["FIXED_WEEKEND_WEEKDAY_REST", "FIXED_OFF"]));
    value.assignments[0] = { ...value.assignments[0], kind: "WORK", shiftId: "day" };
    value.assignments[4] = { ...value.assignments[4], kind: "OFF", shiftId: undefined };
    person.fixedOffDays = [];
    person.offMode = "VARIABLE";
    value.policy.closedDates = ["2026-12-04"];
    value.assignments[3] = { ...value.assignments[3], kind: "OFF", shiftId: undefined };
    expect(validateEscala(value).issues.filter(issue => issue.severity === "ERROR")).toEqual([]);
  });

  it("preserves a closed holiday on Saturday without reducing weekday work", () => {
    const value = fixture(40);
    value.branchCode = "10";
    value.restRulesVersion = 3;
    value.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    value.startDate = "2027-12-20";
    value.endDate = "2027-12-26";
    value.demands = [];
    value.policy.closedDates = value.policy.holidayDates = value.policy.paidHolidayDates = ["2027-12-25"];
    const person = value.employees[0];
    person.activeFrom = value.startDate;
    person.history = [];
    person.offPattern = "CONSECUTIVE";
    value.assignments = dateRange(value.startDate, value.endDate).map(date =>
      date === "2027-12-25"
        ? { employeeId: person.id, date, kind: "HOLIDAY" }
        : dayOfWeek(date) === 6
          ? { employeeId: person.id, date, kind: "OFF" }
          : { employeeId: person.id, date, kind: "WORK", shiftId: "day" },
    );
    expect(validateEscala(value).valid).toBe(true);
  });

  it("rejects manual work on a different date or clock without treating OFF as work", () => {
    let value = fixture();
    value.demands = [];
    const person = value.employees[0];
    person.sourceSchedule = { report: "FPRE136", code: "X", description: "CSV", weekday: "08:00-12:00 / 13:00-17:24", saturday: "08:00-12:00" };
    value.employees[0] = withManualShiftOverride(person, {
      catalogCode: 1500,
      shiftId: "catalog-1500",
      markings: ["07:00", "11:00", "12:00", "16:24"],
      effectiveFrom: "2026-10-27",
      effectiveUntil: "2026-10-28",
    });
    value = materializeManualShiftOverrides(value);
    expect(codes(value)).toContain("MANUAL_SHIFT_MISMATCH");
    value.assignments = value.assignments.map(day =>
      day.kind === "WORK" && day.date >= "2026-10-27" && day.date <= "2026-10-28" ? { ...day, shiftId: "catalog-1500" } : day,
    );
    expect(codes(value)).not.toContain("MANUAL_SHIFT_MISMATCH");
    value.assignments[0].shiftId = "catalog-1500";
    expect(codes(value)).toContain("MANUAL_SHIFT_OUTSIDE_RANGE");
    value.assignments[0] = { employeeId: person.id, date: value.startDate, kind: "OFF" };
    expect(codes(value)).not.toContain("MANUAL_SHIFT_OUTSIDE_RANGE");
  });
  it.each([false, true])("keeps disabled holidays outside staffing with lock=%s", locked => {
    const input = fixture(40);
    const baseline = validateEscala(input);
    input.employees.push({ ...structuredClone(input.employees[0]), id: "excluded", registration: "02", planningEnabled: false, history: [] });
    input.assignments.push({ employeeId: "excluded", date: input.startDate, kind: "HOLIDAY", locked });
    const result = validateEscala(input);
    expect(result.valid).toBe(true);
    expect(result.issues.filter(i => i.employeeId === "excluded")).toEqual([]);
    expect(result.minimumCoverageMargin).toBe(baseline.minimumCoverageMargin);
    expect(result.summaries.find(s => s.employeeId === "excluded")).toMatchObject({ workedMinutes: 0, workDays: 0, offDays: 0 });
  });
  it("preserves every disabled clock-only cell without counting work or holiday as coverage", () => {
    const input = fixture(40);
    input.generationMode = "HOURS_ONLY";
    const baseline = validateEscala(input);
    input.employees.push({ ...structuredClone(input.employees[0]), id: "excluded", registration: "02", planningEnabled: false, history: [] });
    input.assignments.push(
      { employeeId: "excluded", date: input.startDate, kind: "WORK", shiftId: "day" },
      { employeeId: "excluded", date: addDays(input.startDate, 1), kind: "HOLIDAY" },
      { employeeId: "excluded", date: addDays(input.startDate, 2), kind: "ABSENCE", locked: true },
    );
    const result = validateEscala(input);
    expect(result.issues.filter(i => i.employeeId === "excluded")).toEqual([]);
    expect(result.minimumCoverageMargin).toBe(baseline.minimumCoverageMargin);
  });
  it("keeps documentary references informative while preserving operational checks", () => {
    const input = fixture();
    input.policy.reviewed = false;
    input.policy.source = "";
    input.policy.reviewedBy = "";
    input.policy.validUntil = "2026-01-01";
    const original = structuredClone(input);
    const result = validateEscala(input);
    expect(result.valid).toBe(true);
    expect(result.readyToPublish).toBe(true);
    expect(result.issues.filter(issue => ["POLICY_PENDING", "POLICY_VALIDITY"].includes(issue.code)).every(issue => issue.severity === "WARNING")).toBe(true);
    expect(input).toEqual(original);
    input.policy.dailyLimitMinutes = 480;
    expect(validateEscala(input).valid).toBe(false);
    expect(codes(input)).toContain("DAILY_LIMIT");
  });

  it.each([
    { branchCode: "02", closing: undefined, end: 1200 },
    { branchCode: "0018", closing: undefined, end: 1320 },
    { branchCode: "02", closing: 1440, end: 1440 },
  ])("enforces the effective closing on actual work, not historical references: $branchCode/$end", ({ branchCode, closing, end }) => {
    const input = fixture();
    input.branchCode = branchCode;
    input.storeClosingMinutes = closing;
    input.policy.nightWorkReviewed = true;
    input.demands = [];
    const shift = input.shifts[0];
    const delta = end - Math.max(...shift.segments.map(segment => segment.end));
    shift.segments = shift.segments.map(segment => ({ ...segment, start: segment.start + delta, end: segment.end + delta }));
    expect(codes(input)).not.toContain("STORE_CLOSING_EXCEEDED");
    shift.segments = shift.segments.map(segment => ({ ...segment, start: segment.start + 1, end: segment.end + 1 }));
    const original = structuredClone(input);
    const result = validateEscala(input);
    expect(result.valid).toBe(false);
    expect(result.readyToPublish).toBe(false);
    expect(result.issues.filter(issue => issue.code === "STORE_CLOSING_EXCEEDED")).toHaveLength(5);
    expect(input).toEqual(original);
    expect(validateEscala(input, { publishedSnapshot: true }).issues.map(issue => issue.code)).not.toContain("STORE_CLOSING_EXCEEDED");
    const previousShift = { ...structuredClone(shift), id: "history-only" };
    input.shifts.push(previousShift);
    input.employees[0].history = input.employees[0].history.map(day => (day.kind === "WORK" ? { ...day, shiftId: previousShift.id } : day));
    shift.segments = shift.segments.map(segment => ({ ...segment, start: segment.start - 1, end: segment.end - 1 }));
    expect(codes(input)).not.toContain("STORE_CLOSING_EXCEEDED");
  });

  it("does not reinterpret protected work excluded from planning as current staffing", () => {
    const input = fixture();
    input.employees[0].planningEnabled = false;
    input.assignments = input.assignments.map(day => ({ ...day, locked: true }));
    input.shifts[0].segments = input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 200, end: segment.end + 200 }));
    expect(codes(input)).not.toContain("STORE_CLOSING_EXCEEDED");
  });

  it("checks shared shifts for each person and reflects an edited shift on the next validation", () => {
    const input = fixture();
    const second = { ...structuredClone(input.employees[0]), id: "person-2", registration: "0002" };
    second.history = second.history.map(entry => ({ ...entry, employeeId: second.id }));
    input.employees.push(second);
    const nextDay = addDays(input.startDate, 1);
    input.shifts.push({
      ...input.shifts[0],
      id: "early",
      segments: input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start - 120, end: segment.end - 120 })),
    });
    for (const person of input.employees) person.shiftIds.push("early");
    input.assignments = input.assignments.flatMap(entry => {
      const assignment = entry.date === nextDay ? { ...entry, shiftId: "early" } : entry;
      return [assignment, { ...assignment, employeeId: second.id }];
    });
    const baseline = codes(input);
    expect(baseline).not.toContain("INPUT_INVALID");
    expect(baseline).not.toContain("INTER_SHIFT_REST");
    input.shifts[0].segments = input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 156, end: segment.end + 156 }));
    expect(validateEscala(input).issues.filter(issue => issue.code === "INTER_SHIFT_REST")).toEqual([
      expect.objectContaining({ employeeId: input.employees[0].id, date: nextDay }),
      expect.objectContaining({ employeeId: second.id, date: nextDay }),
    ]);
  });
  it.each(["Repositor", "AUX. DE SERVIÇOS EM SUPER"])("preserves protected records outside generation without counting coverage: %s", role => {
    const input = fixture(40);
    const disabled = { ...structuredClone(input.employees[0]), id: "disabled", registration: "0002", planningEnabled: false, role };
    disabled.history = [];
    input.employees.push(disabled);
    input.assignments.push(
      { employeeId: disabled.id, date: input.startDate, kind: "ABSENCE" },
      { employeeId: disabled.id, date: addDays(input.startDate, 1), kind: "WORK", shiftId: "day", locked: true },
    );
    const baseline = validateEscala(input);
    expect(baseline.valid).toBe(true);
    expect(baseline.issues.filter(issue => issue.employeeId === disabled.id)).toEqual([]);
    input.demands[1].minimum = 2;
    const result = validateEscala(input);
    expect(result.minimumCoverageMargin).toBe(-1);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "COVERAGE_DEFICIT", date: addDays(input.startDate, 1) }));
    expect(result.issues).not.toContainEqual(expect.objectContaining({ code: "DISABLED_ASSIGNMENT" }));
  });

  it.each(["WORK", "OFF"] as const)("rejects new unlocked %s records outside generation", kind => {
    const input = fixture(40);
    const disabled = { ...structuredClone(input.employees[0]), id: "disabled", registration: "0002", planningEnabled: false };
    disabled.history = [];
    input.employees.push(disabled);
    input.assignments.push({ employeeId: disabled.id, date: input.startDate, kind, ...(kind === "WORK" ? { shiftId: "day" } : {}) });
    const result = validateEscala(input);
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "DISABLED_ASSIGNMENT", employeeId: disabled.id, severity: "ERROR" }));
  });

  it("hides the estimated coverage advisories when the production default is off, keeping the margin and confirmed deficits", () => {
    vi.stubEnv("NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES", "0");
    try {
      const estimated = fixture(40);
      estimated.policy.coverageReview = "SUGGESTED";
      estimated.demands[0].minimum = 2;
      estimated.demands[0].estimated = true;
      const result = validateEscala(estimated);
      expect(result.valid).toBe(true);
      expect(result.readyToPublish).toBe(true);
      expect(result.minimumCoverageMargin).toBe(-1);
      expect(result.issues.map(item => item.code)).not.toEqual(expect.arrayContaining(["COVERAGE_REVIEW_PENDING"]));
      expect(result.issues.some(item => ["ESTIMATED_COVERAGE_GAP", "ESTIMATED_SECTOR_EMPTY", "COVERAGE_PENDING"].includes(item.code))).toBe(false);
      const confirmed = fixture(40);
      confirmed.demands[0].minimum = 2;
      confirmed.demands[0].estimated = false;
      const blocked = validateEscala(confirmed);
      expect(blocked.valid).toBe(false);
      expect(blocked.issues).toContainEqual(expect.objectContaining({ severity: "ERROR", date: confirmed.startDate }));
    } finally {
      vi.stubEnv("NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES", "1");
    }
  });

  it("keeps estimated gaps visible while allowing a valid draft to publish internally", () => {
    const input = fixture(40);
    input.policy.coverageReview = "SUGGESTED";
    input.demands[0].minimum = 2;
    input.demands[0].estimated = true;
    const result = validateEscala(input);
    expect(result.valid).toBe(true);
    expect(result.readyToPublish).toBe(true);
    expect(result.minimumCoverageMargin).toBe(-1);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "ESTIMATED_COVERAGE_GAP", severity: "WARNING", date: input.startDate }));
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "COVERAGE_REVIEW_PENDING", severity: "WARNING" }));
    input.policy.coverageReview = "CONFIRMED";
    expect(validateEscala(input).valid).toBe(true);
    expect(codes(input)).toContain("ESTIMATED_COVERAGE_GAP");
    input.demands[0].estimated = false;
    expect(validateEscala(input).valid).toBe(false);
    expect(codes(input)).toContain("COVERAGE_DEFICIT");
  });

  it("never relaxes a manual staffing minimum when other estimates await review", () => {
    const input = fixture(40);
    input.policy.coverageReview = "SUGGESTED";
    input.demands[0].minimum = 2;
    expect(validateEscala(input).valid).toBe(false);
    expect(codes(input)).toContain("COVERAGE_DEFICIT");
    expect(codes(input)).not.toContain("ESTIMATED_COVERAGE_GAP");
  });

  it.each([40, 42, 44] as const)("reconciles %s hours with exact integer minutes", hours => {
    const result = validateEscala(fixture(hours));
    expect(result.issues).toEqual([]);
    expect(result.readyToPublish).toBe(true);
    expect(result.summaries[0].workedMinutes).toBe(hours * 60);
    expect(result.minimumCoverageMargin).toBe(0);
  });

  it("explains the weekly total by its days and the daily duration needed", () => {
    const input = fixture(44);
    input.shifts[0].segments[2].end -= 48;
    const issue = validateEscala(input).issues.find(item => item.code === "WEEKLY_MINUTES");
    expect(issue?.message).toBe(
      "A semana soma 40:00 de trabalho (5 dias de 08:00). A carga semanal cadastrada é 44:00. Faltam 04:00. Para 44:00 em 5 dias, cada dia precisa ter 08:48.",
    );
  });

  it("rejects wrong paid duration instead of inventing overtime", () => {
    const input = fixture(44);
    input.shifts[0].segments[2].end -= 48;
    expect(codes(input)).toContain("WEEKLY_MINUTES");
    expect(validateEscala(input).summaries[0].workedMinutes).toBe(2400);
  });

  it("blocks ten consecutive days across two formally valid 5x2 weeks", () => {
    const input = fixture(40, 2);
    input.demands = [];
    input.assignments = dateRange(input.startDate, input.endDate).map((date, index) => ({
      employeeId: "person-1",
      date,
      kind: index < 2 || index >= 12 ? "OFF" : "WORK",
      ...(index >= 2 && index < 12 ? { shiftId: "day" } : {}),
    }));
    expect(codes(input)).toContain("WORK_STREAK");
    expect(codes(input)).not.toContain("FIVE_BY_TWO");
  });

  it("uses previous-month history for the seventh consecutive workday", () => {
    const input = fixture(40);
    input.employees[0].history = dateRange(addDays(input.startDate, -21), addDays(input.startDate, -1)).map(date => ({
      employeeId: "person-1",
      date,
      kind: date >= addDays(input.startDate, -6) ? "WORK" : "OFF",
      ...(date >= addDays(input.startDate, -6) ? { shiftId: "day" } : {}),
    }));
    expect(validateEscala(input).issues).toContainEqual(expect.objectContaining({ code: "WORK_STREAK", date: input.startDate }));
  });

  it("does not treat a historical gap as known rest", () => {
    const input = fixture();
    input.employees[0].history.splice(5, 1);
    expect(codes(input)).toContain("HISTORY_UNVERIFIED");
    expect(validateEscala(input).issues).toContainEqual(expect.objectContaining({ code: "HISTORY_UNVERIFIED", severity: "WARNING" }));
    expect(validateEscala(input).readyToPublish).toBe(true);
  });

  it("does not request history before an actual admission", () => {
    const input = fixture();
    input.employees[0].activeFrom = input.startDate;
    input.employees[0].historyKnown = false;
    input.employees[0].history = [];
    expect(codes(input)).not.toContain("HISTORY_UNVERIFIED");
    expect(validateEscala(input).readyToPublish).toBe(true);
  });

  it("rejects overnight work occupying a preserved absence, even in simulation", () => {
    const input = fixture();
    input.simulation = true;
    input.demands = [];
    input.shifts.push({
      id: "night-absence",
      name: "Noturno",
      segments: [
        { start: 1200, end: 1440, kind: "WORK" },
        { start: 1440, end: 1500, kind: "BREAK" },
        { start: 1500, end: 1764, kind: "WORK" },
      ],
    });
    input.employees[0].shiftIds.push("night-absence");
    input.assignments[0] = { employeeId: "person-1", date: input.startDate, kind: "WORK", shiftId: "night-absence", locked: true };
    input.assignments[1] = { employeeId: "person-1", date: addDays(input.startDate, 1), kind: "ABSENCE" };
    const before = JSON.stringify(input);
    const result = validateEscala(input);
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "ABSENCE_OCCUPIED", severity: "ERROR", date: addDays(input.startDate, 1) }));
    expect(JSON.stringify(input)).toBe(before);
  });
  it("does not convert absences to off days or fictitious compensation hours", () => {
    const input = fixture();
    input.assignments[0] = { employeeId: "person-1", date: input.startDate, kind: "ABSENCE" };
    const result = validateEscala(input);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "ABSENCE_AVAILABILITY", severity: "WARNING" }));
    expect(codes(input)).not.toContain("WEEKLY_MINUTES");
    expect(result.summaries[0].offDays).toBe(2);
    expect(result.summaries[0].workedMinutes).toBe(2016);
  });

  it.each([
    ["avisa quando há três folgas além do afastamento", ["ABSENCE", "OFF", "WORK", "WORK", "WORK", "OFF", "OFF"], true],
    ["não avisa com quatro dias de trabalho e duas folgas", ["ABSENCE", "WORK", "WORK", "WORK", "WORK", "OFF", "OFF"], false],
    ["não avisa quando o afastamento cai no dia que seria folga", ["WORK", "WORK", "WORK", "WORK", "WORK", "OFF", "ABSENCE"], false],
  ] as const)("numa semana com afastamento, %s", (_label, week, warns) => {
    const input = fixture();
    input.assignments = week.map((kind, index) => ({
      employeeId: "person-1",
      date: addDays(input.startDate, index),
      kind,
      ...(kind === "WORK" ? { shiftId: "day" } : {}),
    }));
    expect(codes(input).includes("ABSENCE_WEEK_REST")).toBe(warns);
  });

  it("measures real rest instead of accepting a blank day: 33h is less than 35h", () => {
    const input = fixture(40, 2);
    input.demands = [];
    input.shifts.push({
      id: "late",
      name: "Tarde",
      segments: [
        { start: 900, end: 1140, kind: "WORK" },
        { start: 1140, end: 1200, kind: "BREAK" },
        { start: 1200, end: 1380, kind: "WORK" },
      ],
    });
    input.employees[0].shiftIds.push("late");
    input.assignments[4].shiftId = "late"; // Friday ends 23h.
    input.assignments[6] = { employeeId: "person-1", date: addDays(input.startDate, 6), kind: "WORK", shiftId: "day" }; // Sunday starts 08h.
    expect(codes(input)).toContain("WEEKLY_REST");
    expect(validateEscala(input).issues.find(issue => issue.code === "WEEKLY_REST")?.message).toContain("33:00");
  });

  it("does not use horizon midnight as a fictitious next return", () => {
    const input = fixture(40);
    input.demands = [];
    input.assignments[0] = { employeeId: "person-1", date: input.startDate, kind: "OFF" };
    input.assignments[5] = { employeeId: "person-1", date: addDays(input.startDate, 5), kind: "WORK", shiftId: "day" };
    expect(codes(input)).not.toContain("WEEKLY_REST");
  });

  it("excludes lunch and paid pauses from operational coverage", () => {
    const input = fixture();
    input.demands.push({ id: "lunch", date: input.startDate, sector: "Reposição", start: 719, end: 781, minimum: 1 });
    expect(codes(input)).toContain("COVERAGE_DEFICIT");
    input.shifts[0].segments[1].kind = "PAID_BREAK";
    expect(codes(input)).toContain("COVERAGE_DEFICIT");
  });

  it("requires coverage declarations on every active date, accepting an explicit zero", () => {
    const input = fixture();
    input.demands.pop();
    expect(validateEscala(input).issues).toContainEqual(expect.objectContaining({ code: "COVERAGE_PENDING", date: input.endDate }));
    input.demands.push({ id: "zero", date: input.endDate, sector: "Reposição", start: 480, end: 720, minimum: 0 });
    expect(codes(input)).not.toContain("COVERAGE_PENDING");
    input.demands.pop();
    input.policy.closedDates = [input.endDate];
    expect(codes(input)).not.toContain("COVERAGE_PENDING");
  });

  it("checks exact end boundaries without rounding 8h24", () => {
    const input = fixture();
    input.demands.push({ id: "edge", date: input.startDate, sector: "Reposição", start: 1043, end: 1044, minimum: 1 });
    expect(codes(input)).not.toContain("COVERAGE_DEFICIT");
    input.demands[input.demands.length - 1].end = 1045;
    expect(codes(input)).toContain("COVERAGE_DEFICIT");
  });

  it("does not double-count an employee across overlapping coverage constraints", () => {
    const input = fixture();
    input.demands.push({ id: "role", date: input.startDate, sector: "Reposição", role: "Outro cargo", start: 480, end: 720, minimum: 1 });
    expect(codes(input)).toContain("COVERAGE_DEFICIT");
    input.demands[input.demands.length - 1].role = "Repositor";
    expect(codes(input)).not.toContain("COVERAGE_DEFICIT");
    input.demands[0].minimum = 2;
    expect(codes(input)).toContain("COVERAGE_DEFICIT");
  });

  it("blocks a fixed-off conflict and the specific Sunday limit", () => {
    const input = fixture();
    input.employees[0].offMode = "MIXED";
    input.employees[0].fixedOffDays = [0];
    expect(codes(input)).toContain("FIXED_OFF");
    input.employees[0].offMode = "VARIABLE";
    input.employees[0].fixedOffDays = [];
    input.employees[0].maxConsecutiveSundays = 1;
    input.employees[0].history[input.employees[0].history.length - 1].kind = "WORK";
    input.employees[0].history[input.employees[0].history.length - 1].shiftId = "day";
    input.assignments[6] = { employeeId: "person-1", date: addDays(input.startDate, 6), kind: "WORK", shiftId: "day" };
    expect(codes(input)).toContain("SUNDAY_ROTATION");
  });

  it("requires compensation authorization and an unexpired reviewed instrument", () => {
    const input = fixture();
    input.policy.compensationAuthorized = false;
    input.policy.reviewed = false;
    input.policy.validUntil = addDays(input.endDate, -1);
    expect(codes(input)).toEqual(expect.arrayContaining(["COMPENSATION_REQUIRED", "POLICY_PENDING", "POLICY_VALIDITY"]));
  });

  it("treats 8h24 as the standard day from the 42h transition, without extra authorization", () => {
    const extraCodes = ["COMPENSATION_REQUIRED", "COLLECTIVE_AGREEMENT_REQUIRED", "CCT_NIGHT_CERTIFICATE"];
    // 12:36-16:00 / 17:00-22:00 = 8h24, ending after 20h but before the night period.
    const day = (startDate: string, lastEnd: number) => {
      const input = fixture();
      input.startDate = startDate;
      input.endDate = addDays(startDate, 6);
      input.policy.compensationAuthorized = false;
      Object.assign(input.employees[0], { history: [], historyKnown: false });
      input.demands = [];
      input.policy.normativeProfile = SUPERMARKET_CCT;
      input.shifts = [
        {
          id: "day",
          name: "Tarde",
          segments: [
            { start: 756, end: 960, kind: "WORK" },
            { start: 960, end: 1020, kind: "BREAK" },
            { start: 1020, end: lastEnd, kind: "WORK" },
          ],
        },
      ];
      input.assignments = dateRange(startDate, input.endDate).map(date => ({
        employeeId: "person-1",
        date,
        kind: dayOfWeek(date) < 5 ? ("WORK" as const) : ("OFF" as const),
        ...(dayOfWeek(date) < 5 ? { shiftId: "day" } : {}),
      }));
      return validateEscala(input)
        .issues.map(issue => issue.code)
        .filter(code => extraCodes.includes(code));
    };
    expect(day("2027-01-04", 1320)).toEqual([]);
    expect(day("2027-01-04", 1321)).toEqual(expect.arrayContaining(extraCodes));
    expect(day("2026-11-02", 1320)).toEqual(expect.arrayContaining(["COMPENSATION_REQUIRED", "CCT_NIGHT_CERTIFICATE"]));
  });

  it("keeps missing drafts editable while preventing publication", () => {
    const input = fixture();
    input.employees = [];
    input.shifts = [];
    input.assignments = [];
    input.demands = [];
    input.policy.source = "";
    input.policy.reviewedBy = "";
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
    expect(validateEscala(input).valid).toBe(true);
    expect(validateEscala(input).readyToPublish).toBe(false);
  });

  it("distinguishes missing assignments from an approved roster", () => {
    const input = fixture();
    input.assignments.pop();
    expect(codes(input)).toContain("DAY_PENDING");
    expect(validateEscala(input).readyToPublish).toBe(false);
  });

  it("checks closed dates, authorized holiday work, and holiday rest separately", () => {
    const input = fixture();
    input.policy.holidayDates = [input.startDate];
    expect(codes(input)).toContain("HOLIDAY_WORK");
    input.policy.authorizedHolidayDates = [input.startDate];
    expect(codes(input)).not.toContain("HOLIDAY_WORK");
    input.policy.closedDates = [input.startDate];
    expect(codes(input)).toContain("CLOSED_DATE");
    // A Sunday holiday keeps Sunday rest, as selected by this planning profile.
    input.policy.holidayDates = [input.endDate];
    input.policy.authorizedHolidayDates = [];
    input.policy.holidayRestAllowed = false;
    expect(codes(input)).not.toContain("HOLIDAY_REST");
    input.policy.holidayDates = [addDays(input.endDate, -1)];
    expect(codes(input)).toContain("HOLIDAY_REST");
  });

  it.each([false, true])("reports night credit without blocking when the old review flag is %s", reviewed => {
    const input = fixture();
    input.demands = [];
    input.policy.nightWorkReviewed = reviewed;
    input.storeClosingMinutes = 1330;
    input.shifts[0].segments = [
      { start: 706, end: 970, kind: "WORK" },
      { start: 970, end: 1090, kind: "BREAK" },
      { start: 1090, end: 1330, kind: "WORK" },
    ];
    const validation = validateSavedEscala(input);
    const notices = validation.issues.filter(issue => issue.code.startsWith("NIGHT_"));
    expect(notices).toHaveLength(5);
    expect(
      notices.every(issue => issue.code === "NIGHT_CREDIT_PENDING" && issue.severity === "WARNING" && issue.message.includes("Departamento Pessoal")),
    ).toBe(true);
    expect(validation.readyToPublish).toBe(true);
    expect(validation.summaries[0].workedMinutes).toBe(42 * 60);
  });

  it("does not report night credit for a shift that finishes at 22:00", () => {
    const input = fixture();
    input.demands = [];
    input.storeClosingMinutes = 1320;
    input.shifts[0].segments = [
      { start: 696, end: 970, kind: "WORK" },
      { start: 970, end: 1090, kind: "BREAK" },
      { start: 1090, end: 1320, kind: "WORK" },
    ];
    const validation = validateSavedEscala(input);
    expect(validation.issues.some(issue => issue.code === "NIGHT_CREDIT_PENDING")).toBe(false);
    expect(validation.readyToPublish).toBe(true);
  });

  it("reports an overnight warning but still blocks when work occupies a scheduled day off", () => {
    const input = fixture(40);
    input.demands = [];
    input.shifts[0].segments = [
      { start: 1320, end: 1560, kind: "WORK" },
      { start: 1560, end: 1620, kind: "BREAK" },
      { start: 1620, end: 1860, kind: "WORK" },
    ];
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
    const validation = validateEscala(input);
    expect(validation.issues).toContainEqual(expect.objectContaining({ code: "NIGHT_CREDIT_PENDING", severity: "WARNING" }));
    expect(validation.issues).toContainEqual(expect.objectContaining({ code: "OFF_OCCUPIED", severity: "ERROR" }));
    expect(validation.readyToPublish).toBe(false);
  });

  it("checks Sunday-night history that still occupies a closed Monday", () => {
    const input = fixture(40);
    input.shifts.push({
      id: "night",
      name: "Noturno",
      segments: [
        { start: 1320, end: 1560, kind: "WORK" },
        { start: 1560, end: 1620, kind: "BREAK" },
        { start: 1620, end: 1860, kind: "WORK" },
      ],
    });
    input.employees[0].history[input.employees[0].history.length - 1] = {
      employeeId: "person-1",
      date: addDays(input.startDate, -1),
      kind: "WORK",
      shiftId: "night",
    };
    input.policy.closedDates = [input.startDate];
    expect(validateEscala(input).issues).toContainEqual(expect.objectContaining({ code: "CLOSED_DATE", date: input.startDate }));
  });

  it("does not certify an empty active workforce or require history before a long-ended contract", () => {
    const input = fixture();
    input.employees[0].activeUntil = "2025-12-31";
    input.employees[0].historyKnown = false;
    input.employees[0].history = [];
    input.assignments = [];
    input.demands = [];
    const result = validateEscala(input);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "ACTIVE_EMPLOYEES_PENDING" }));
    expect(result.issues.map(issue => issue.code)).not.toContain("HISTORY_UNVERIFIED");
    expect(result.readyToPublish).toBe(false);
  });

  it("checks Sunday work by occupied civil dates, not only reference dates", () => {
    const input = fixture(40);
    input.demands = [];
    input.employees[0].maxConsecutiveSundays = 1;
    input.shifts.push({
      id: "night",
      name: "Noturno",
      segments: [
        { start: 1320, end: 1560, kind: "WORK" },
        { start: 1560, end: 1620, kind: "BREAK" },
        { start: 1620, end: 1860, kind: "WORK" },
      ],
    });
    input.employees[0].shiftIds.push("night");
    input.employees[0].history[input.employees[0].history.length - 2] = {
      employeeId: "person-1",
      date: addDays(input.startDate, -2),
      kind: "WORK",
      shiftId: "night",
    };
    input.assignments[5] = { employeeId: "person-1", date: addDays(input.startDate, 5), kind: "WORK", shiftId: "night" };
    expect(codes(input)).toContain("SUNDAY_ROTATION");
  });

  it("detects insufficient intershift rest after an authorized shift change", () => {
    const input = fixture(40);
    input.shifts.push({
      id: "late",
      name: "Tarde",
      segments: [
        { start: 900, end: 1140, kind: "WORK" },
        { start: 1140, end: 1200, kind: "BREAK" },
        { start: 1200, end: 1440, kind: "WORK" },
      ],
    });
    input.employees[0].shiftIds.push("late");
    input.assignments[0].shiftId = "late";
    expect(codes(input)).toContain("INTER_SHIFT_REST");
  });

  it("requires actual adjacency for consecutive off days", () => {
    const input = fixture(40);
    input.employees[0].offPattern = "CONSECUTIVE";
    input.demands = [];
    input.assignments[5] = { employeeId: "person-1", date: addDays(input.startDate, 5), kind: "WORK", shiftId: "day" };
    input.assignments[2] = { employeeId: "person-1", date: addDays(input.startDate, 2), kind: "OFF" };
    expect(codes(input)).toContain("CONSECUTIVE_OFF");
    expect(codes(input)).toContain("CONSECUTIVE_PENDING");
  });
  it("keeps a stale scenario technically inspectable but pending regeneration before approval", () => {
    const input = { ...fixture(), needsRegeneration: true };
    const result = validateEscala(input);
    expect(result.valid).toBe(true);
    expect(result.readyToPublish).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "SCENARIO_OUTDATED", severity: "PENDING" }));
    expect(validateEscala({ ...input, needsRegeneration: false }).issues.some(issue => issue.code === "SCENARIO_OUTDATED")).toBe(false);
  });
});
