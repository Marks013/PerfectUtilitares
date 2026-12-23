import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { missingClosedHolidayAssignments } from "../closed-holiday-assignments";
import { publishedPlanningContext } from "../continuity";
import { dateRange, dayOfWeek } from "../dates";
import { withFixedRestSlots } from "../rest/fixed-rest";
import { retainMonthlyCarry } from "./monthly-carry-guard";
import { prepareGeneration } from "../generation/generation";
import { assertGenerationRosterReady } from "../generation/generation-readiness";
import { inheritObservedMonthlySetup } from "./monthly-observed-inheritance";
import { inheritMonthlyPattern } from "./monthly-pattern";
import { planningPeriodForMonth } from "../planning-calendar";
import { escalaInputSchema } from "../schema";
import type { EscalaAssignment, EscalaEmployee, EscalaShift } from "../types";
import { validateEscala, validateEscalaProposal } from "../validation/validation";

const payroll: EscalaShift = {
  id: "payroll",
  name: "FPRE136",
  segments: [
    { start: 480, end: 700, kind: "WORK" },
    { start: 700, end: 820, kind: "BREAK" },
    { start: 820, end: 1040, kind: "WORK" },
  ],
};
const observed: EscalaShift = {
  id: "xlsx",
  name: "Escala publicada",
  segments: [
    { start: 480, end: 732, kind: "WORK" },
    { start: 732, end: 852, kind: "BREAK" },
    { start: 852, end: 1104, kind: "WORK" },
  ],
};
const later: EscalaShift = {
  ...observed,
  id: "later",
  segments: observed.segments.map(({ start, end, kind }) => ({ start: start + 10, end: end + 10, kind })),
};
const sourceSchedule: EscalaEmployee["sourceSchedule"] = {
  report: "FPRE136",
  code: "0020",
  description: "Jornada anterior",
  weekday: "08:00-11:40 / 13:40-17:20",
  saturday: "08:00-11:40 / 13:40-17:20",
};

function setup() {
  const target = newInput("06", "BIG", "2027-01", 42);
  target.policy = {
    ...target.policy,
    compensationAuthorized: true,
    calendarMode: "MANUAL",
    collectiveAgreement: { source: "Acordo sintético", validFrom: "2026-12-16", validUntil: "2027-12-15", reviewed: true, reviewedBy: "Responsável sintético" },
  };
  const source = newInput("06", "BIG", "2026-12", 42);
  source.policy = { ...source.policy, calendarMode: "MANUAL", holidayDates: ["2026-12-25"], closedDates: ["2026-12-25"] };
  source.scheduleWorkbookDates = dateRange("2026-12-13", "2026-12-31");
  source.needsRegeneration = false;
  source.shifts = [observed];
  target.shifts = [payroll];
  const person: EscalaEmployee = {
    ...newEmployee(42, payroll.id),
    id: "current",
    registration: "000741",
    name: "Pessoa",
    sector: "Caixa",
    role: "Atendimento",
    activeFrom: "2020-02-01",
    sourceSchedule,
    weeklyHoursMode: "BRANCH",
    scheduleMode: "TIMED",
    fixedImportedShiftId: payroll.id,
  };
  const old: EscalaEmployee = {
    ...person,
    id: "previous",
    shiftIds: [observed.id],
    fixedImportedShiftId: undefined,
    offMode: "MIXED",
    fixedOffDays: [1],
    manualShiftOverrides: [
      { catalogCode: null, shiftId: observed.id, markings: ["08:00", "12:12", "14:12", "18:24"], effectiveFrom: "2026-12-13", effectiveUntil: "2026-12-31" },
    ],
  };
  source.employees = [old];
  target.employees = [person];
  source.assignments = source.scheduleWorkbookDates.map((date): EscalaAssignment => {
    if (date === "2026-12-25") return { employeeId: old.id, date, kind: "HOLIDAY" };
    if ([1, 3].includes(dayOfWeek(date))) return { employeeId: old.id, date, kind: "OFF", locked: true };
    return { employeeId: old.id, date, kind: "WORK", shiftId: observed.id, locked: true };
  });
  target.assignments = [{ employeeId: person.id, date: "2027-01-03", kind: "ABSENCE", absenceSource: "MANUAL", locked: true }];
  return { target, source, person, old };
}

function openingWeekFixture() {
  const { target, source, person, old } = setup();
  target.planningWeekStartsOn = source.planningWeekStartsOn = "SUNDAY";
  target.restRulesVersion = source.restRulesVersion = 3;
  target.policy.closedDates = target.policy.holidayDates = target.policy.paidHolidayDates = ["2027-01-01"];
  for (const employee of [person, old])
    Object.assign(employee, {
      scheduleMode: "UNTIMED",
      offMode: "VARIABLE",
      fixedOffDays: [],
      shiftIds: [],
      fixedImportedShiftId: undefined,
      manualShiftOverrides: undefined,
      sourceSchedule: undefined,
    });
  source.assignments = (source.scheduleWorkbookDates ?? []).map(date => ({
    employeeId: old.id,
    date,
    kind: date === "2026-12-25" ? "HOLIDAY" : dayOfWeek(date) >= 5 || date === "2026-12-28" ? "OFF" : "DUTY",
  }));
  return { input: publishedPlanningContext(target, [source]), source, person };
}

describe("observed monthly draft inheritance", () => {
  it("fills work without a clock on the opening Saturday when December already supplied both rests", () => {
    const { input, source, person } = openingWeekFixture();
    const before = structuredClone(source);
    const result = inheritObservedMonthlySetup(input, source, undefined, true, "PUBLISHED");
    expect(result.input.employees[0].fixedOffDays).toEqual([6]);
    expect(result.observedFixedRests.get(person.id)).toEqual([6]);
    const projected = inheritMonthlyPattern(result.input, source, result.observedFixedRests);
    expect(projected.assignments.filter(day => day.date === "2027-01-02")).toEqual([
      { employeeId: person.id, date: "2027-01-02", kind: "DUTY", locked: false },
    ]);
    expect(projected.assignments).toContainEqual(expect.objectContaining({ date: "2027-01-10", kind: "OFF" }));
    const saved = { ...projected, assignments: [...projected.assignments, ...missingClosedHolidayAssignments(projected)] };
    expect(validateEscala(saved).issues.filter(issue => issue.date === "2027-01-01" && issue.code === "FIVE_BY_TWO")).toEqual([]);
    expect(saved.employees[0].planningHistory).toEqual(input.employees[0].planningHistory);
    expect(source).toEqual(before);
  });

  it("leaves the opening Saturday for generation when a work clock is required", () => {
    const { input, source } = openingWeekFixture();
    for (const [plan, shift] of [
      [input, payroll],
      [source, observed],
    ] as const) {
      plan.employees[0].scheduleMode = "TIMED";
      plan.employees[0].shiftIds = [shift.id];
    }
    source.assignments = source.assignments.map(day => (day.kind === "DUTY" ? { ...day, kind: "WORK", shiftId: observed.id } : day));
    const contextual = publishedPlanningContext(input, [source]);
    const result = inheritObservedMonthlySetup(contextual, source, () => false, true, "PUBLISHED");
    expect(result.input.employees[0].fixedOffDays).toEqual([6]);
    const projected = inheritMonthlyPattern(result.input, source, result.observedFixedRests);
    expect(projected.assignments.some(day => day.date === "2027-01-02")).toBe(false);
  });

  it.each(["explicit", "locked", "history", "contradiction", "absence", "draft"] as const)(
    "does not replace a protected assignment or infer work without complete evidence (%s)",
    scenario => {
      const { input, source } = openingWeekFixture();
      const [person] = input.employees;
      if (scenario === "explicit") Object.assign(person, { offMode: "MIXED", fixedOffDays: [5] });
      if (scenario === "locked" || scenario === "absence")
        input.assignments.push({
          employeeId: person.id,
          date: "2027-01-02",
          kind: scenario === "locked" ? "OFF" : "ABSENCE",
          locked: true,
        });
      if (scenario === "history") person.planningHistory = person.planningHistory?.filter(day => day.date !== "2026-12-31");
      if (scenario === "contradiction") person.history = [{ employeeId: person.id, date: "2026-12-28", kind: "DUTY" }];
      const before = structuredClone(input);
      const result = inheritObservedMonthlySetup(input, source, undefined, true, scenario === "draft" ? "DRAFT" : "PUBLISHED");
      expect(result.input.assignments).toEqual(before.assignments);
      if (scenario === "explicit") expect(result.input.employees[0].fixedOffDays).toEqual([5]);
      expect(input).toEqual(before);
    },
  );

  it("turns only confirmed weekdays of a published grade into editable fixed rests", () => {
    const { target, source, old } = setup();
    Object.assign(old, { offMode: "VARIABLE", fixedOffDays: [] });
    // Tuesday is regular; Thursday ceases to be regular in the last week.
    source.assignments = source.assignments.map(day => (day.date === "2026-12-31" ? { ...day, kind: "WORK", shiftId: observed.id } : day));
    const before = structuredClone(target);
    const draft = inheritObservedMonthlySetup(target, source, () => false, true, "DRAFT");
    expect(draft.input.employees[0].fixedOffDays).toEqual([]);
    expect(inheritObservedMonthlySetup(target, source, () => false, false, "PUBLISHED").inherited.fixedRest).toBe(0);
    const inherited = inheritObservedMonthlySetup(target, source, () => false, true, "PUBLISHED");
    expect(inherited.inherited.fixedRest).toBe(1);
    expect(inherited.input.employees[0]).toMatchObject({
      offMode: "MIXED",
      fixedOffDays: [1],
      fixedRestSlots: [
        { enabled: true, weekday: 1 },
        { enabled: false, weekday: null },
      ],
    });
    expect(inherited.input.employees[0].preferredOffDays).not.toContain(1);
    const projected = inheritMonthlyPattern(inherited.input, source, inherited.observedFixedRests);
    expect(projected.assignments).toContainEqual(expect.objectContaining({ date: "2027-01-05", kind: "OFF", locked: false, monthlyCarry: true }));
    const changed = {
      ...projected,
      employees: projected.employees.map(person =>
        withFixedRestSlots(person, [
          { enabled: false, weekday: 1 },
          { enabled: false, weekday: null },
        ]),
      ),
    };
    expect(retainMonthlyCarry(projected, changed).assignments.find(day => day.date === "2027-01-05")).not.toHaveProperty("monthlyCarry");
    expect(prepareGeneration(inherited.input).input.employees[0].fixedOffDays).toEqual([1]);
    expect(escalaInputSchema.safeParse(inherited.input).success).toBe(true);
    expect(target).toEqual(before);
  });

  it("keeps a holiday coincidence and does not overwrite an existing absence when projecting the fixed weekday", () => {
    const { target, source, old, person } = setup();
    Object.assign(old, { offMode: "VARIABLE", fixedOffDays: [] });
    target.policy.holidayDates = ["2027-01-05"];
    target.policy.closedDates = ["2027-01-05"];
    const absence: EscalaAssignment = { employeeId: person.id, date: "2027-01-12", kind: "ABSENCE", locked: true };
    target.assignments.push(absence);
    const result = inheritObservedMonthlySetup(target, source, () => false, true, "PUBLISHED");
    expect(result.input.employees[0]).toMatchObject({ offMode: "FIXED", fixedOffDays: [1, 3] });
    const projected = inheritMonthlyPattern(result.input, source, result.observedFixedRests);
    expect(projected.assignments).toContainEqual(
      expect.objectContaining({
        date: "2027-01-05",
        kind: "HOLIDAY",
        carriedHolidayRest: true,
        monthlyCarry: true,
      }),
    );
    expect(projected.assignments.filter(day => day.date === absence.date)).toEqual([absence]);
  });

  it("never promotes a missing occurrence or a deliberate variable choice", () => {
    const { target, source, old, person } = setup();
    Object.assign(old, { offMode: "VARIABLE", fixedOffDays: [] });
    source.assignments = source.assignments
      .filter(day => !["2026-12-19", "2026-12-29", "2026-12-31"].includes(day.date))
      .map(day => (dayOfWeek(day.date) === 5 ? { employeeId: old.id, date: day.date, kind: "OFF" } : day));
    const infer = () => inheritObservedMonthlySetup(target, source, () => false, true, "PUBLISHED");
    expect(infer().inherited.fixedRest).toBe(0);
    source.assignments.push({ employeeId: old.id, date: "2026-12-29", kind: "OFF" });
    expect(infer().input.employees[0].fixedOffDays).toEqual([1]);
    old.fixedRestSlots = [
      { enabled: false, weekday: 1 },
      { enabled: false, weekday: null },
    ];
    expect(infer().inherited.fixedRest).toBe(0);
    delete old.fixedRestSlots;
    target.employees = [
      withFixedRestSlots(person, [
        { enabled: false, weekday: 1 },
        { enabled: false, weekday: null },
      ]),
    ];
    expect(infer().inherited.fixedRest).toBe(0);
  });

  it.each([
    { sundayFixed: false, days: [5], mode: "MIXED" },
    { sundayFixed: true, days: [5, 6], mode: "FIXED" },
  ])("inherits a proven Saturday separately from Sunday ($mode)", ({ sundayFixed, days, mode }) => {
    const { target, source, old, person } = setup();
    Object.assign(old, { offMode: "VARIABLE", fixedOffDays: [] });
    source.assignments = source.assignments.map(day => {
      if (day.kind === "HOLIDAY") return day;
      const weekday = dayOfWeek(day.date);
      return weekday === 5 || (weekday === 6 && (sundayFixed || day.date === "2026-12-20"))
        ? { employeeId: old.id, date: day.date, kind: "OFF" }
        : { employeeId: old.id, date: day.date, kind: "WORK", shiftId: observed.id };
    });
    target.policy.holidayDates = ["2027-01-09"];
    target.policy.closedDates = ["2027-01-09"];
    const result = inheritObservedMonthlySetup(target, source, () => false, true, "PUBLISHED");
    expect(result.input.employees[0]).toMatchObject({ offMode: mode, fixedOffDays: days });
    expect(result.observedFixedRests.get(person.id)).toEqual(days);
    const projected = inheritMonthlyPattern(result.input, source, result.observedFixedRests);
    expect(projected.assignments).toContainEqual(expect.objectContaining({ date: "2027-01-09", kind: "HOLIDAY", carriedHolidayRest: true }));
    expect(projected.assignments).toContainEqual(expect.objectContaining({ date: "2027-01-16", kind: "OFF", monthlyCarry: true }));
    expect(projected.assignments.some(day => day.date === "2027-01-17" && day.kind === "OFF")).toBe(sundayFixed);
  });

  it("carries the clock and rest evidence from a partial December workbook into January", () => {
    const { target, source } = setup();
    const original = structuredClone(target);
    const { input, inherited } = inheritObservedMonthlySetup(target, source);
    const person = input.employees[0];
    expect(inherited).toEqual({ clocks: 1, fixedRest: 1, restPreferences: 1 });
    expect(person).toMatchObject({ offMode: "MIXED", fixedOffDays: [1], preferredOffDays: [3] });
    expect(person.originalShiftIds).toEqual([person.fixedImportedShiftId]);
    expect(person.manualShiftOverrides).toBeUndefined();
    expect(input.shifts.find(shift => shift.id === person.fixedImportedShiftId)?.segments).toEqual(observed.segments);
    expect(input.assignments).toBe(target.assignments);
    expect(input.assignments).toEqual(original.assignments);
    expect(target).toEqual(original);
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
  });

  it("reuses equivalent clock marks and respects independent clock and rest permissions", () => {
    const { target, source } = setup();
    const local = { ...observed, id: "approved-local" };
    target.shifts.push(local);
    const allow = vi.fn(() => true);
    const { input, inherited } = inheritObservedMonthlySetup(target, source, allow, false);
    expect(inherited).toEqual({ clocks: 1, fixedRest: 0, restPreferences: 0 });
    expect(allow).toHaveBeenCalledWith(target.employees[0], local);
    expect(input.shifts).toHaveLength(2);
    expect(input.employees[0].fixedImportedShiftId).toBe(local.id);
    const restOnly = inheritObservedMonthlySetup(target, source, () => false);
    expect(restOnly.inherited).toEqual({ clocks: 0, fixedRest: 1, restPreferences: 1 });
    expect(restOnly.input.employees[0].fixedImportedShiftId).toBe(payroll.id);
  });

  it.each(["DAYS_AND_HOURS", "REST_ONLY"] as const)("keeps the inherited clock and rest settings in the %s solver input", mode => {
    const { target, source } = setup();
    target.generationMode = mode;
    const inherited = inheritObservedMonthlySetup(target, source).input;
    const prepared = prepareGeneration(inherited, { officialFpre136EmployeeIds: ["current"] }).input;
    const person = prepared.employees[0];
    expect(person).toMatchObject({ fixedImportedShiftId: inherited.employees[0].fixedImportedShiftId, fixedOffDays: [1], preferredOffDays: [3] });
    expect(prepared.shifts.find(shift => shift.id === person.fixedImportedShiftId)?.segments).toEqual(observed.segments);
    expect(prepared.assignments).toContainEqual(target.assignments[0]);
  });

  it("na jornada de 42h, o novo planejamento sugere só folgas e herda o horário do planejamento anterior", () => {
    vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", undefined);
    const { target, source } = setup();
    expect(target.generationMode).toBe("REST_ONLY");
    const inherited = inheritObservedMonthlySetup(target, source).input;
    expect(() => assertGenerationRosterReady(inherited, ["current"])).not.toThrow();
    const prepared = prepareGeneration(inherited, { officialFpre136EmployeeIds: ["current"] }).input;
    const person = prepared.employees[0];
    expect(prepared.generationMode).toBe("REST_ONLY");
    expect(prepared.shifts.find(shift => shift.id === person.fixedImportedShiftId)?.segments).toEqual(observed.segments);
    expect(() => assertGenerationRosterReady({ ...inherited, generationMode: "DAYS_AND_HOURS" }, ["current"])).toThrow(
      expect.objectContaining({ code: "ESCALA_CLOCK_SUGGESTION_DISABLED" }),
    );
  });

  it("performs no inheritance without a current predecessor and unique matching registration", () => {
    const { target, source } = setup();
    expect(inheritObservedMonthlySetup(target, { ...source, needsRegeneration: true }).input).toBe(target);
    expect(inheritObservedMonthlySetup(target, { ...source, branchCode: "11" }).input).toBe(target);
    expect(inheritObservedMonthlySetup(target, { ...source, planningWeekStartsOn: "MONDAY" }).input).toBe(target);
    source.employees.push({ ...source.employees[0], id: "duplicate" });
    expect(inheritObservedMonthlySetup(target, source).input).toBe(target);
  });

  it("learns from the previous payroll cycle and ignores an overlapping civil plan of the same competence", () => {
    const { target, source, old } = setup();
    Object.assign(target, planningPeriodForMonth("2027-02", "PAYROLL_21_20"), {
      visibleMonth: undefined,
      assignments: [],
      policy: { ...target.policy, validUntil: "2027-02-20" },
    });
    Object.assign(source, planningPeriodForMonth("2027-01", "PAYROLL_21_20"), { visibleMonth: undefined, scheduleWorkbookDates: undefined });
    source.assignments = dateRange("2026-12-21", "2027-01-20").map(date =>
      [1, 3].includes(dayOfWeek(date)) ? { employeeId: old.id, date, kind: "OFF" } : { employeeId: old.id, date, kind: "WORK", shiftId: observed.id },
    );
    const inherited = inheritObservedMonthlySetup(target, source);
    expect(inherited.inherited).toEqual({ clocks: 1, fixedRest: 1, restPreferences: 1 });
    expect(inherited.input.assignments).toHaveLength(0);
    const civil = { ...source, ...planningPeriodForMonth("2027-01"), periodMode: undefined, visibleMonth: "2027-01" };
    expect(inheritObservedMonthlySetup(target, civil).input).toBe(target);
  });

  it("does not fix clocks with two observed geometries or work in just one week", () => {
    const { target, source } = setup();
    const oneWeek = { ...source, assignments: source.assignments.filter(day => day.date <= "2026-12-19") };
    expect(inheritObservedMonthlySetup(target, oneWeek).inherited.clocks).toBe(0);
    expect(inheritObservedMonthlySetup(target, oneWeek).inherited.restPreferences).toBe(0);
    source.shifts.push(later);
    source.assignments = source.assignments.map(day => (day.date === "2026-12-28" ? { ...day, shiftId: later.id } : day));
    expect(inheritObservedMonthlySetup(target, source).inherited.clocks).toBe(0);
  });

  it("keeps a deliberate target clock, existing rest choices, and protected work", () => {
    const { target, source, person } = setup();
    target.employees = [
      {
        ...person,
        originalShiftIds: [payroll.id],
        preferredOffDays: [4],
        fixedRestSlots: [
          { enabled: false, weekday: null },
          { enabled: false, weekday: null },
        ],
      },
    ];
    expect(inheritObservedMonthlySetup(target, source).input).toBe(target);
    target.employees = [person];
    target.assignments.push({ employeeId: person.id, date: "2027-01-05", kind: "WORK", shiftId: payroll.id, locked: true });
    const result = inheritObservedMonthlySetup(target, source);
    expect(result.inherited).toEqual({ clocks: 0, fixedRest: 0, restPreferences: 1 });
    expect(result.input.assignments).toBe(target.assignments);
  });

  it("does not reuse a clock when payroll changed, the store closes earlier, or compensation is invalid", () => {
    const { target, source, person } = setup();
    const newPayroll = { ...target, employees: [{ ...person, sourceSchedule: { ...sourceSchedule, code: "changed" } }] };
    expect(inheritObservedMonthlySetup(newPayroll, source).inherited.clocks).toBe(0);
    expect(inheritObservedMonthlySetup({ ...target, storeClosingMinutes: 1080 }, source).inherited.clocks).toBe(0);
    expect(inheritObservedMonthlySetup({ ...target, policy: { ...target.policy, compensationAuthorized: false } }, source).inherited.clocks).toBe(0);
    expect(inheritObservedMonthlySetup({ ...target, policy: { ...target.policy, validUntil: "2027-01-10" } }, source).inherited.clocks).toBe(0);
    expect(inheritObservedMonthlySetup({ ...target, mixed42Sectors: [person.sector] }, source).inherited.clocks).toBe(0);
  });

  it("respects employee continuity and existing catalog limits", () => {
    const { target, source, person, old } = setup();
    const interrupted = { ...source, employees: [{ ...old, activeUntil: "2027-01-10" }] };
    expect(inheritObservedMonthlySetup(target, interrupted).input).toBe(target);
    const fullCatalog = { ...target, shifts: [payroll, ...Array.from({ length: 119 }, (_, i) => ({ ...payroll, id: `existing-${i}` }))] };
    expect(inheritObservedMonthlySetup(fullCatalog, source).inherited.clocks).toBe(0);
    const fullEmployee = {
      ...fullCatalog,
      shifts: fullCatalog.shifts.slice(0, 12),
      employees: [{ ...person, shiftIds: fullCatalog.shifts.slice(0, 12).map(shift => shift.id) }],
    };
    expect(inheritObservedMonthlySetup(fullEmployee, source).inherited.clocks).toBe(0);
  });

  it("ignores the old December regime, a closed day, Saturday rest, and source absences", () => {
    const { target, source, old } = setup();
    source.scheduleWorkbookDates = dateRange("2026-12-01", "2026-12-31");
    source.shifts.push(payroll);
    source.assignments = [
      { employeeId: old.id, date: "2026-12-04", kind: "WORK", shiftId: payroll.id },
      ...source.assignments.map(day => {
        if (dayOfWeek(day.date) === 5) return { employeeId: old.id, date: day.date, kind: "OFF" as const };
        if (day.date === "2026-12-24") return { employeeId: old.id, date: day.date, kind: "ABSENCE" as const };
        return day;
      }),
    ];
    const { input, inherited } = inheritObservedMonthlySetup(target, source);
    expect(inherited.clocks).toBe(1);
    expect(inherited.restPreferences).toBe(0);
    expect(input.assignments).toBe(target.assignments);
  });

  it("recovers the already published 8h24 reference for Matriz without copying foreign rest settings or overriding a new payroll choice", () => {
    const { source, target, person, old } = setup();
    for (const input of [target, source]) {
      input.branchCode = "01";
      input.branchName = "MATRIZ";
      input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    }
    target.generationMode = "REST_ONLY";
    target.policy.compensationAuthorized = false;
    delete target.policy.collectiveAgreement;
    const raw = {
      ...payroll,
      segments: [
        { start: 480, end: 720, kind: "WORK" as const },
        { start: 720, end: 840, kind: "BREAK" as const },
        { start: 840, end: 1080, kind: "WORK" as const },
      ],
    };
    const stored = {
      ...observed,
      segments: [
        { start: 456, end: 690, kind: "WORK" as const },
        { start: 690, end: 810, kind: "BREAK" as const },
        { start: 810, end: 1080, kind: "WORK" as const },
      ],
    };
    const basis = { ...sourceSchedule, weekday: "08:00-12:00 / 14:00-18:00", saturday: "08:00-12:00" };
    target.shifts = [raw];
    target.employees = [{ ...person, sourceSchedule: basis }];
    source.shifts = [stored];
    source.employees = [{ ...old, sourceSchedule: basis, manualShiftOverrides: undefined, originalShiftIds: [stored.id], fixedImportedShiftId: stored.id }];
    source.assignments = (source.scheduleWorkbookDates ?? []).map(date =>
      date === "2026-12-25"
        ? { employeeId: old.id, date, kind: "HOLIDAY" }
        : dayOfWeek(date) >= 5
          ? { employeeId: old.id, date, kind: "OFF" }
          : { employeeId: old.id, date, kind: "WORK", shiftId: stored.id },
    );
    const options = { officialFpre136EmployeeIds: [person.id] };
    // Sem a herança, o mês novo já usa o padrão da filial; a herança continua recuperando o horário publicado.
    const direct = prepareGeneration(target, options).input;
    expect(direct.shifts.find(s => s.id === direct.employees[0].fixedImportedShiftId)?.segments).toEqual(stored.segments);
    const recovered = inheritObservedMonthlySetup(target, source);
    expect(recovered.inherited).toEqual({ clocks: 1, fixedRest: 1, restPreferences: 0 });
    expect(recovered.input.assignments).toEqual(target.assignments);
    const prepared = prepareGeneration(recovered.input, options).input;
    expect(prepared.employees[0].fixedOffDays).toEqual([5, 6]);
    expect(prepared.shifts.find(s => s.id === prepared.employees[0].fixedImportedShiftId)?.segments).toEqual(stored.segments);
    expect(prepared.policy.compensationAuthorized).toBe(false);
    expect(prepared.policy.collectiveAgreement).toBeUndefined();
    const checked = validateEscalaProposal({
      ...prepared,
      assignments: [...prepared.assignments, { employeeId: person.id, date: "2027-01-04", kind: "WORK", shiftId: prepared.employees[0].fixedImportedShiftId }],
    });
    expect(checked.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "COMPENSATION_REQUIRED", severity: "WARNING" }),
        expect.objectContaining({ code: "COLLECTIVE_AGREEMENT_REQUIRED", severity: "WARNING" }),
      ]),
    );
    expect(inheritObservedMonthlySetup(target, source, () => false).inherited).toEqual({ clocks: 0, fixedRest: 1, restPreferences: 0 });
    const changed = { ...target, employees: [{ ...target.employees[0], sourceSchedule: { ...basis, code: "8888" } }] };
    expect(inheritObservedMonthlySetup(changed, source).input.employees[0].fixedImportedShiftId).toBe(payroll.id);
    const differentLunch = {
      ...stored,
      segments: [
        { start: 456, end: 720, kind: "WORK" as const },
        { start: 720, end: 840, kind: "BREAK" as const },
        { start: 840, end: 1080, kind: "WORK" as const },
      ],
    };
    expect(inheritObservedMonthlySetup(target, { ...source, shifts: [differentLunch] }).inherited.clocks).toBe(0);
  });

  it.each([
    ["01", "Matriz"],
    ["10", "Atacado"],
  ])("carries changed and disabled personal slots from the old policy in %s", (code, name) => {
    const { source, target, old } = setup();
    Object.assign(source, { branchCode: code, branchName: name });
    Object.assign(target, { branchCode: code, branchName: name });
    source.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    for (const enabled of [true, false]) {
      source.employees = [
        withFixedRestSlots(old, [
          { enabled, weekday: 1 },
          { enabled: false, weekday: 6 },
        ]),
      ];
      const result = inheritObservedMonthlySetup(target, source);
      expect(result.input.employees[0].fixedOffDays).toEqual(enabled ? [1] : []);
      expect(result.input.employees[0].fixedRestSlots).toEqual(source.employees[0].fixedRestSlots);
      expect(result.input.assignments).toBe(target.assignments);
    }
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
