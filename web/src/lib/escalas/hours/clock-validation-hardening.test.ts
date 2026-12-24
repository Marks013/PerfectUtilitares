import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "../../../components/escalas/workspace/workspace-model";
import { escalaInputSchema } from "../schema";
import { generationScenarioBasis, validateHoursReferences } from "./hours-reference";
import { matchesRestOnlyReferences } from "../generation/generation-references";
import { validateJourney, workJourney } from "../validation/validation-time";
import { validateEscalaProposal } from "../validation/validation";
import { turnoClockMealIssue, turnoMealIssue } from "../shift-catalog/domain";

function fixture(month = "2027-01") {
  const input = newInput("08", "Filial sintética", month, 42);
  input.generationMode = "HOURS_ONLY";
  input.needsRegeneration = false;
  input.policy.compensationAuthorized = true;
  input.shifts = [
    {
      id: "day",
      name: "Referência sintética",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1044, kind: "WORK" },
      ],
    },
  ];
  input.employees = [
    {
      ...newEmployee(42, "day"),
      id: "p",
      registration: "0001",
      name: "Colaborador sintético",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2020-01-01",
      scheduleMode: "TIMED",
    },
  ];
  input.generationBasis = generationScenarioBasis(input);
  return input;
}

describe("clock validation hardening", () => {
  it("aligns proposal preparation with the explicit short-meal simulation, without authorizing catalog changes", () => {
    const input = fixture(),
      date = "2027-01-12";
    input.simulation = true;
    input.policy.allowShortMealSimulation = true;
    const shift = { ...input.shifts[0], segments: [{ kind: "WORK" as const, start: 480, end: 780 }] };
    const day = { employeeId: "p", date, kind: "WORK" as const, shiftId: shift.id };
    expect(turnoMealIssue(300, 0, true, true)).toBeUndefined();
    expect(turnoMealIssue(300, 0, true, false)).toContain("00:15");
    expect(turnoMealIssue(350, 10, true, true)).toBeUndefined();
    expect(turnoClockMealIssue(["08:00", "13:00", "00:00", "00:00"])).toContain("00:15");
    expect(validateJourney(input, workJourney(day, shift))).toContainEqual(
      expect.objectContaining({
        code: "SIMULATION_SHORT_MEAL_FLEX",
        severity: "PENDING",
      }),
    );
    const tooLong = { ...shift, segments: [{ kind: "WORK" as const, start: 480, end: 840 }] };
    expect(validateJourney(input, workJourney(day, tooLong)).map(issue => issue.code)).toContain("TURNO_WORK_BLOCK_LIMIT");
  });

  it("preserves only the exact recorded partial FPRE136 clock without relaxing pause or publication rules", () => {
    const input = fixture();
    input.branchCode = "01";
    input.generationMode = "REST_ONLY";
    input.simulation = true;
    const shift = { ...input.shifts[0], segments: [{ kind: "WORK" as const, start: 420, end: 780 }] };
    input.shifts = [shift];
    const person = {
      ...input.employees[0],
      simulationDailyMinutes: 360,
      fixedImportedShiftId: shift.id,
      sourceSchedule: {
        report: "FPRE136" as const,
        code: "01",
        description: "Horário parcial original",
        weekday: "07:00-13:00 / 00:00-00:00",
        saturday: "00:00-00:00 / 00:00-00:00",
      },
    };
    input.employees = [person];
    const day = { employeeId: person.id, date: "2027-01-12", kind: "WORK" as const, shiftId: shift.id };
    const checks = (worker: typeof person, clock = shift) =>
      validateJourney(input, workJourney(day, clock), undefined, false, { person: worker, fixedClock: shift });
    expect(checks(person).map(issue => issue.code)).toEqual(["MEAL_INTERVAL"]);
    input.policy.allowShortMealSimulation = true;
    expect(checks(person)).toEqual([expect.objectContaining({ code: "SIMULATION_SHORT_MEAL_FLEX", severity: "PENDING" })]);
    expect(validateEscalaProposal({ ...input, assignments: [day] }).issues.some(issue => issue.code === "TURNO_WORK_BLOCK_LIMIT")).toBe(false);
    expect(matchesRestOnlyReferences(input, [day])).toBe(true);
    const other = { ...shift, id: "other" };
    expect(checks(person, other).map(issue => issue.code)).toContain("TURNO_WORK_BLOCK_LIMIT");
    expect(checks({ ...person, manualShiftByDate: { [day.date]: other.id } } as typeof person, other).map(issue => issue.code)).not.toContain(
      "TURNO_WORK_BLOCK_LIMIT",
    );
    const moved = { ...other, segments: [{ kind: "WORK" as const, start: 421, end: 781 }] };
    expect(checks({ ...person, manualShiftByDate: { [day.date]: moved.id } } as typeof person, moved).map(issue => issue.code)).toContain(
      "TURNO_WORK_BLOCK_LIMIT",
    );
    expect(checks({ ...person, sourceSchedule: { ...person.sourceSchedule, weekday: "07:00-13:00 / 14:00-16:24" } }).map(issue => issue.code)).toContain(
      "TURNO_WORK_BLOCK_LIMIT",
    );
    input.simulation = false;
    expect(checks(person).map(issue => issue.code)).toEqual(["MEAL_INTERVAL"]);
  });

  it.each([
    { code: "0003", firstIn: "13:00", firstOut: "19:00", start: 780 },
    { code: "0993", firstIn: "07:00", firstOut: "13:00", start: 420 },
  ])("identifies the actual payroll code $code in the publication pending", ({ code, firstIn, firstOut, start }) => {
    const input = fixture("2026-12"),
      date = "2026-12-19";
    input.simulation = true;
    input.policy.allowShortMealSimulation = true;
    const person = input.employees[0];
    person.sourceSchedule = {
      report: "FPRE136",
      code,
      description: "",
      weekday: `${firstIn}-${firstOut} / 00:00-00:00`,
      saturday: "00:00-00:00 / 00:00-00:00",
    };
    const shift = { id: "day", name: "Horário 59231afc", segments: [{ kind: "WORK" as const, start, end: start + 360 }] };
    input.shifts = [shift];
    input.assignments = [{ employeeId: person.id, date, kind: "WORK", shiftId: shift.id }];
    const message = () => validateEscalaProposal(input).issues.find(issue => issue.code === "SIMULATION_SHORT_MEAL_FLEX");
    expect(message()).toMatchObject({ severity: "PENDING", message: expect.stringMatching(new RegExp(`^Turno ${code}:`)) });

    person.sourceSchedule.saturday = "06:30-10:30 / 00:00-00:00";
    expect(message()).toMatchObject({ severity: "PENDING", message: expect.stringContaining(`Horário ${firstIn}–${firstOut}:`) });

    person.manualShiftOverrides = [
      { catalogCode: 789, shiftId: shift.id, markings: [firstIn, firstOut, "00:00", "00:00"], effectiveFrom: date, effectiveUntil: date },
    ];
    expect(message()?.message).toMatch(/^Turno 0789:/);
    person.manualShiftOverrides[0].effectiveUntil = "2026-12-20";
    person.manualShiftOverrides[0].effectiveFrom = "2026-12-20";
    expect(message()?.message).not.toContain("0789");
  });

  it("keeps the recorded Matriz 6h telephone clock publishable outside simulation", () => {
    const input = fixture("2027-01"),
      date = "2027-01-12";
    input.branchCode = "01";
    input.policy.allowShortMealSimulation = true;
    const shift = { ...input.shifts[0], segments: [{ kind: "WORK" as const, start: 420, end: 780 }] };
    const person = {
      ...input.employees[0],
      role: "TELEFONISTA",
      sourceSchedule: { report: "FPRE136" as const, code: "0993", description: "", weekday: "07:00-13:00", saturday: "07:00-13:00" },
    };
    const day = { employeeId: person.id, date, kind: "WORK" as const, shiftId: shift.id };
    const issues = validateJourney(input, workJourney(day, shift), undefined, false, { person, fixedClock: shift });
    expect(issues).toEqual([expect.objectContaining({ code: "MATRIZ_CONTINUOUS_PHONE_SHIFT", severity: "WARNING" })]);
    expect(
      validateJourney(input, workJourney(day, shift), undefined, false, { person: { ...person, role: "Operador" }, fixedClock: shift }).map(
        issue => issue.code,
      ),
    ).toEqual(expect.arrayContaining(["TURNO_WORK_BLOCK_LIMIT", "MEAL_INTERVAL"]));
  });

  it.each([
    ["0993", "07:00-13:00", 420],
    ["0003", "13:00-19:00", 780],
  ])("keeps Matriz telephone clock %s as a warning only in the approved scope", (code, clock, start) => {
    const input = fixture("2026-12"),
      date = "2026-12-19";
    input.branchCode = "01";
    input.simulation = true;
    input.policy.allowShortMealSimulation = true;
    const shift = { ...input.shifts[0], segments: [{ kind: "WORK" as const, start, end: start + 360 }] };
    const person = {
      ...input.employees[0],
      role: "TELEFONISTA",
      fixedImportedShiftId: shift.id,
      simulationDailyMinutes: 360,
      sourceSchedule: { report: "FPRE136" as const, code, description: "", weekday: clock, saturday: clock },
    };
    const day = { employeeId: person.id, date, kind: "WORK" as const, shiftId: shift.id };
    const check = (worker = person, worked = day, actual = shift) =>
      validateJourney(input, workJourney(worked, actual), undefined, false, { person: worker, fixedClock: shift });
    expect(check()).toEqual([expect.objectContaining({ code: "MATRIZ_CONTINUOUS_PHONE_SHIFT", severity: "WARNING", message: expect.stringContaining(code) })]);
    const pending = expect.objectContaining({ code: "SIMULATION_SHORT_MEAL_FLEX", severity: "PENDING" });
    expect(check({ ...person, role: "Operador" })).toContainEqual(pending);
    expect(check({ ...person, sourceSchedule: { ...person.sourceSchedule, code: "0029" } })).toContainEqual(pending);
    expect(check(person, day, { ...shift, segments: [{ kind: "WORK", start: start + 1, end: start + 361 }] })).toContainEqual(pending);
    expect(check(person, { ...day, date: "2026-12-12" })).toContainEqual(pending);
    input.branchCode = "06";
    expect(check()).toContainEqual(pending);
    input.branchCode = "01";
    input.policy.allowShortMealSimulation = false;
    expect(check()).toContainEqual(expect.objectContaining({ code: "MEAL_INTERVAL", severity: "ERROR" }));
  });

  it("requires explicit classification for the entire span between work segments", () => {
    const input = fixture();
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
    input.shifts[0].segments[2].start = 960;
    expect(escalaInputSchema.safeParse(input).success).toBe(false);
    input.shifts[0].segments[2].start = 750;
    expect(escalaInputSchema.safeParse(input).success).toBe(false);
    input.shifts[0].segments[2].start = 780;
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
  });

  it("blocks a single 7-hour reference for a full 42-hour week, without inventing days", () => {
    const input = fixture();
    input.shifts[0].segments[2].end = 960;
    input.generationBasis = generationScenarioBasis(input);
    const original = structuredClone(input);
    const result = validateHoursReferences(input);
    expect(result.valid).toBe(false);
    expect(result.readyToPublish).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "HOURS_WEEKLY_REFERENCE_INCOMPATIBLE",
        employeeId: "p",
        severity: "ERROR",
      }),
    );
    expect(input).toEqual(original);
    expect(input.assignments).toEqual([]);
  });

  it("accepts attainable 42-hour references with a closed Sunday", () => {
    const input = fixture();
    input.policy.closedDates = ["2027-01-10"];
    input.generationBasis = generationScenarioBasis(input);
    expect(validateHoursReferences(input).issues.some(issue => issue.code === "HOURS_WEEKLY_REFERENCE_INCOMPATIBLE")).toBe(false);
  });

  it("allows a configured 42-hour mixed combination of three 8h and two 9h references", () => {
    const input = fixture();
    input.mixed42Sectors = ["Loja"];
    input.shifts = [
      {
        id: "eight",
        name: "8h",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1020, kind: "WORK" },
        ],
      },
      {
        id: "nine",
        name: "9h misto",
        segments: [
          { start: 480, end: 750, kind: "WORK" },
          { start: 750, end: 930, kind: "BREAK" },
          { start: 930, end: 1200, kind: "WORK" },
        ],
      },
    ];
    input.employees[0].shiftIds = ["eight", "nine"];
    input.generationBasis = generationScenarioBasis(input);
    expect(validateHoursReferences(input).issues.some(issue => issue.code === "HOURS_WEEKLY_REFERENCE_INCOMPATIBLE")).toBe(false);
  });

  it("does not infer an entire week for a partial employee link", () => {
    const input = fixture();
    input.shifts[0].segments[2].end = 960;
    input.employees[0].activeFrom = "2027-01-12";
    input.employees[0].activeUntil = "2027-01-15";
    input.generationBasis = generationScenarioBasis(input);
    expect(validateHoursReferences(input).issues.some(issue => issue.code === "HOURS_WEEKLY_REFERENCE_INCOMPATIBLE")).toBe(false);
  });

  it("does not require full weekly hours across a protected absence", () => {
    const input = fixture();
    input.startDate = "2027-01-10";
    input.endDate = "2027-01-16";
    input.shifts[0].segments[2].end = 960;
    input.generationBasis = generationScenarioBasis(input);
    const weeklyIssue = (id: string) =>
      validateHoursReferences(input).issues.some(issue => issue.code === "HOURS_WEEKLY_REFERENCE_INCOMPATIBLE" && issue.employeeId === id);
    expect(weeklyIssue("p")).toBe(true);

    input.employees.push({ ...input.employees[0], id: "q", registration: "0002" });
    input.assignments = [{ employeeId: "p", date: "2027-01-12", kind: "ABSENCE", locked: true }];
    input.generationBasis = generationScenarioBasis(input);
    const original = structuredClone(input);

    expect(weeklyIssue("p")).toBe(false);
    expect(weeklyIssue("q")).toBe(true);
    expect(input).toEqual(original);
  });
});
