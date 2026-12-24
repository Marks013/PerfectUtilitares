import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  if (process.platform !== "win32") return fs;
  return {
    ...fs,
    fstatSync(fd: number) {
      const stats = fs.fstatSync(fd);
      // Windows cannot represent Unix mode 0600. Model it only for the synthetic secret fixture.
      const fixtureStats = fs.statSync(secretPath);
      if (stats.dev === fixtureStats.dev && stats.ino === fixtureStats.ino) stats.mode &= ~0o077;
      return stats;
    },
  };
});

const secretDirectory = mkdtempSync(join(tmpdir(), "escalas-client-"));
const secretPath = join(secretDirectory, "secret");
writeFileSync(secretPath, "s".repeat(64), { mode: 0o600 });
beforeEach(() => vi.stubEnv("ESCALAS_SOLVER_SECRET_FILE", secretPath));
afterAll(() => rmSync(secretDirectory, { recursive: true }));
import { solveEscala } from "./solver-client";
import { dateRange } from "../dates";
import { validateEscala } from "../validation/validation";
import { matchesHoursOnlyAssignments } from "../hours/hours-reference";
import { matchesRestOnlyReferences, prepareGeneration } from "../generation/generation";
import * as rosterRefinement from "../generation/roster-refinement";
import * as rosterQuality from "../generation/roster-quality";
import type { EscalaInput } from "../types";
import { materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";

import { escalaInputSchema } from "../schema";
function fixture(): EscalaInput {
  return {
    schemaVersion: 1,
    branchCode: "01",
    branchName: "Matriz",
    startDate: "2026-11-02",
    endDate: "2026-11-08",
    defaultWeeklyHours: 42,
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "Instrumento confirmado no teste",
      validFrom: "2026-01-01",
      validUntil: "2026-12-31",
      reviewed: true,
      reviewedBy: "Responsável",
      weeklyLimit: 44,
      dailyLimitMinutes: 528,
      compensationAuthorized: true,
      limitContinuousWorkBlocks: false,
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
        id: "p1",
        registration: "01",
        name: "Pessoa",
        sector: "Loja",
        role: "Repositor",
        weeklyHours: 42,
        shiftIds: ["day"],
        activeFrom: "2026-11-02",
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        maxConsecutiveSundays: 2,
        preferredOffDays: [],
        historyKnown: false,
        history: [],
      },
    ],
    demands: [],
    assignments: [],
    shifts: [
      {
        id: "day",
        name: "Dia",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1044, kind: "WORK" },
        ],
      },
    ],
  };
}

function completeAssignments(): EscalaInput["assignments"] {
  // Monday rest also separates the scoped Sunday history from five actual workdays.
  return Array.from({ length: 7 }, (_, day) => ({
    employeeId: "p1",
    date: `2026-11-0${day + 2}`,
    ...(day === 0 || day === 6 ? { kind: "OFF" as const } : { kind: "WORK" as const, shiftId: "day" }),
  }));
}

function expectViableWorkerResult(input: EscalaInput) {
  const validation = validateEscala({ ...input, assignments: completeAssignments() });
  expect(validation.valid).toBe(true);
  expect(validation.issues.filter(issue => issue.code === "DAY_PENDING" || issue.code === "MEAL_INTERVAL_EXCESSIVE")).toEqual([]);
  expect(validation.summaries[0]).toMatchObject({ workDays: 5, workedMinutes: 2520 });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(["PENDING", "SEEDED", "EDITABLE_WORK", "ABSENCE"] as const)(
  "passes a required boundary rest to the Solver without persisting a lock (%s)",
  async scenario => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input: EscalaInput = {
      ...fixture(),
      branchCode: "11",
      branchName: "Castelo",
      restRulesVersion: 3,
      planningWeekStartsOn: "SUNDAY",
      startDate: "2027-10-01",
      endDate: "2027-10-31",
    };
    input.policy.validUntil = "2027-10-31";
    input.employees[0].activeUntil = "2027-10-02";
    input.employees[0].planningHistory = dateRange("2027-09-26", "2027-09-30").map(date => ({
      employeeId: "p1",
      date,
      kind: "WORK",
      shiftId: "day",
    }));
    const friday = { employeeId: "p1", date: "2027-10-01", kind: "OFF" as const, locked: true };
    const saturday = {
      employeeId: "p1",
      date: "2027-10-02",
      kind: scenario === "ABSENCE" ? ("ABSENCE" as const) : ("OFF" as const),
      locked: scenario === "ABSENCE",
    };
    input.assignments = scenario === "PENDING" ? [friday] : [friday, scenario === "EDITABLE_WORK" ? { ...saturday, kind: "WORK", shiftId: "day" } : saturday];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: URL, request: RequestInit) => {
        const sent = JSON.parse(String(request.body)).input as EscalaInput;
        expect(sent.assignments).toEqual([friday, { ...saturday, locked: true }]);
        return Response.json({ status: "FEASIBLE", assignments: sent.assignments, wallTimeSeconds: 1, message: "Fixture" });
      }),
    );
    const result = await solveEscala(input);
    expect(result.status).toBe("FEASIBLE");
    expect(result.assignments).toEqual([friday, saturday]);
    if (scenario === "EDITABLE_WORK") expect(input.assignments[1].kind).toBe("WORK");
  },
);

it.each([false, true])("locks saved reduced clocks only when the person works that day (substitution=%s)", async substitute => {
  vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
  const source: EscalaInput = { ...fixture(), branchCode: "08", generationMode: "DAYS_AND_HOURS" };
  source.employees[0].fixedImportedShiftId = "day";
  source.shifts[0].segments = [{ start: 480, end: 720, kind: "WORK" }];
  source.shifts.push({ id: "late", name: "Horário manual salvo", segments: [{ start: 540, end: 780, kind: "WORK" }] });
  source.employees[0].shiftIds.push("late");
  source.assignments = [
    { employeeId: "p1", date: "2026-11-03", kind: "WORK", shiftId: "late", locked: false },
    { employeeId: "p1", date: "2026-11-04", kind: "WORK", shiftId: "late", locked: false },
  ];
  const prepared = prepareGeneration(source).input;
  const days = completeAssignments().map(day => {
    if (day.date === "2026-11-02") return { ...day, kind: "WORK" as const, shiftId: "day" };
    if (day.date === "2026-11-03") return { ...day, kind: "OFF" as const, shiftId: undefined };
    if (day.date === "2026-11-04") return { ...day, shiftId: substitute ? "day" : "late" };
    return day;
  });
  const transport = vi.fn(async (_url: URL, request: RequestInit) => {
    const sent = JSON.parse(String(request.body)).input as EscalaInput;
    expect(sent.employees[0]).toMatchObject({
      simulationDailyMinutes: 240,
      fixedImportedShiftId: "day",
      shiftIds: ["day", "late"],
      manualShiftByDate: { "2026-11-03": "late", "2026-11-04": "late" },
    });
    expect(sent.assignments.every(day => day.locked === false)).toBe(true);
    return Response.json({ status: "FEASIBLE", assignments: days, wallTimeSeconds: 1, message: "Fixture" });
  });
  vi.stubGlobal("fetch", transport);
  if (substitute) {
    await expect(solveEscala(prepared)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
  } else {
    const result = await solveEscala(prepared);
    expect(result.status).toBe("FEASIBLE");
    expect(result.assignments.filter(day => day.kind === "OFF")).toHaveLength(2);
    expect(result.assignments.find(day => day.date === "2026-11-03")?.kind).toBe("OFF");
    expect(result.assignments.find(day => day.date === "2026-11-04")?.shiftId).toBe("late");
  }
  expect(transport).toHaveBeenCalledOnce();
});

it.each(["DAYS_AND_HOURS", "HOURS_ONLY"] as const)("does not invent missing reduced records in %s", async mode => {
  vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
  const source: EscalaInput = { ...fixture(), branchCode: "08", generationMode: mode };
  source.employees.push({
    ...source.employees[0],
    id: "reduced",
    registration: "2",
    scheduleMode: "TIMED",
    shiftIds: ["short"],
    planningEnabled: false,
    sourceSchedule: { report: "FPRE136", code: "4h", description: "Original", weekday: "08:00-12:00", saturday: "00:00-00:00" },
    planningExclusionReason:
      "Jornada principal importada de até 6h, inclusive: fora da geração, sem ampliar horários. Cadastro e registros protegidos permanecem guardados.",
  });
  source.shifts.push({ id: "short", name: "4h", segments: [{ start: 480, end: 720, kind: "WORK" }] });
  const full = completeAssignments();
  const preserved = { employeeId: "reduced", date: "2026-11-02", kind: "ABSENCE" as const, locked: true };
  source.assignments = [...full, preserved];
  if (mode === "DAYS_AND_HOURS") source.scheduleWorkbookDates = dateRange("2026-11-04", "2026-11-08");
  const work =
    mode === "DAYS_AND_HOURS"
      ? full.slice(2).map(day => (day.kind === "WORK" ? { ...day, employeeId: "reduced", shiftId: "short" } : { ...day, employeeId: "reduced" }))
      : [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: URL, request: RequestInit) => {
      const input = JSON.parse(String(request.body)).input as EscalaInput;
      expect(input.employees[1]).toMatchObject({ planningEnabled: true, simulationDailyMinutes: 240, fixedImportedShiftId: "short" });
      expect(input.assignments.filter(day => day.employeeId === "reduced")).toEqual([preserved]);
      return Response.json({ status: "FEASIBLE", assignments: [...input.assignments, ...work], wallTimeSeconds: 1, message: "Fixture" });
    }),
  );
  const result = await solveEscala(prepareGeneration(source).input);
  expect(result.status).toBe("FEASIBLE");
  expect(result.assignments.filter(day => day.employeeId === "reduced").map(({ date, kind, shiftId }) => ({ date, kind, shiftId }))).toEqual(
    [preserved, ...work].map(day => ({ date: day.date, kind: day.kind, shiftId: "shiftId" in day ? day.shiftId : undefined })),
  );
});

it.each([false, true])("checks the December transition result with an extra historical day=%s", async reinsertsDay => {
  vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
  const imported = dateRange("2026-12-13", "2026-12-31");
  const absence = { employeeId: "p1", date: "2026-12-09", kind: "ABSENCE" as const, locked: true };
  const input: EscalaInput = {
    ...fixture(),
    branchCode: "08",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    planningWeekStartsOn: "SUNDAY",
    scheduleWorkbookDates: imported,
    scheduleWorkbookLegacyPrefixOmitted: true,
    assignments: [absence],
  };
  const nonWorking = new Set([13, 15, 21, 23, 27, 29].map(day => `2026-12-${day}`));
  const assignments = [
    absence,
    ...imported.map(date => ({ employeeId: "p1", date, ...(nonWorking.has(date) ? { kind: "OFF" as const } : { kind: "WORK" as const, shiftId: "day" }) })),
  ];
  const fetch = vi.fn(async (_url: URL, request: RequestInit) => {
    const sent = JSON.parse(String(request.body)).input as EscalaInput;
    expect(sent.scheduleWorkbookLegacyPrefixOmitted).toBe(true);
    expect(sent.assignments).toEqual([absence]);
    const returned = reinsertsDay ? [{ employeeId: "p1", date: "2026-12-06", kind: "OFF" }, ...assignments] : assignments;
    return Response.json({ status: "FEASIBLE", assignments: returned, wallTimeSeconds: 1, message: "Candidata de teste" });
  });
  vi.stubGlobal("fetch", fetch);
  if (reinsertsDay) {
    await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
  } else {
    const result = await solveEscala(input);
    expect(result.status).toBe("FEASIBLE");
    expect(result.assignments.filter(day => day.date < imported[0])).toEqual([absence]);
    expect(result.assignments.map(day => day.date)).toEqual([absence.date, ...imported]);
  }
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(["FIXED", "LOCKED", "LEGACY_OPERATOR", "HOURS_ONLY", "UNLOCKED", "NEW"] as const)(
  "uses the saved source to decide which Saturday rest a solver proposal can keep (%s)",
  async mode => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input: EscalaInput = { ...fixture(), branchCode: "08", branchName: "Filial de teste", restRulesVersion: 2 };
    const saturday = "2026-11-07";
    const saturdayRest = { employeeId: "p1", date: saturday, kind: "OFF" as const };
    const days = completeAssignments().map(day =>
      day.date === "2026-11-02" ? { ...day, kind: "WORK" as const, shiftId: "day" } : day.date === saturday ? saturdayRest : day,
    );
    if (mode === "FIXED") input.employees[0] = { ...input.employees[0], offMode: "MIXED", fixedOffDays: [5] };
    if (mode === "LOCKED") input.assignments = [{ ...saturdayRest, locked: true }];
    if (mode === "LEGACY_OPERATOR") input.assignments = [saturdayRest];
    if (mode === "UNLOCKED") input.assignments = [{ ...saturdayRest, locked: false }];
    if (mode === "HOURS_ONLY") {
      input.generationMode = "HOURS_ONLY";
      input.assignments = days;
    }
    const fetch = vi.fn(async (_url: URL, request: RequestInit) => {
      const sent = JSON.parse(String(request.body)).input as EscalaInput;
      const locked = mode === "LOCKED" || mode === "LEGACY_OPERATOR";
      if (locked) expect(sent.assignments).toEqual([{ ...saturdayRest, locked: true }]);
      const assignments = days.map(day => (day.date === saturday && locked ? { ...day, locked: true } : day));
      return Response.json({ status: "FEASIBLE", assignments, wallTimeSeconds: 1, message: "Candidata de teste" });
    });
    vi.stubGlobal("fetch", fetch);
    const result = solveEscala(input, { preserveImplicitLocks: mode === "LEGACY_OPERATOR" || mode === "UNLOCKED" });
    if (mode === "NEW" || mode === "UNLOCKED") {
      await expect(result).rejects.toMatchObject({ code: "SOLVER_RULES_INVALID" });
    } else {
      const accepted = await result;
      expect(accepted.status).toBe("FEASIBLE");
      expect(accepted.assignments.find(day => day.date === saturday)).toMatchObject(saturdayRest);
      expect(accepted.assignments.find(day => day.date === saturday)?.locked).toBe(mode === "LOCKED" ? true : mode === "FIXED" ? false : undefined);
    }
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it.each([false, true])("protects inherited holiday provenance and rejects moving it (changed=%s)", async changed => {
  vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
  const input: EscalaInput = { ...fixture(), startDate: "2026-11-01", endDate: "2026-11-30" };
  const candidate = completeAssignments();
  input.employees[0].activeUntil = "2026-11-08";
  input.policy.holidayDates = [candidate[0].date];
  input.policy.holidayRestAllowed = true;
  input.assignments = [
    { ...candidate[0], locked: false, monthlyCarry: true, carriedHolidayRest: true },
    { ...candidate[1], locked: false, monthlyCarry: true },
    { employeeId: "p1", date: candidate[2].date, kind: "OFF", locked: false, monthlyCarry: true },
  ];
  expectViableWorkerResult(input);
  const worker = vi.fn(async (_url: URL, options: RequestInit) => {
    const sent: EscalaInput = JSON.parse(String(options.body)).input;
    expect(sent.assignments.every(day => !day.monthlyCarry && !day.carriedHolidayRest)).toBe(true);
    expect(sent.assignments[0]).toMatchObject({ kind: "OFF", locked: true });
    expect(sent.assignments[2]).toMatchObject({ kind: "OFF", locked: false });
    const assignments = candidate.map((day, index) => (index === 0 ? { ...day, locked: true, ...(changed ? { kind: "WORK", shiftId: "day" } : {}) } : day));
    return Response.json({ status: "FEASIBLE", assignments, wallTimeSeconds: 1, message: "Candidata válida" });
  });
  vi.stubGlobal("fetch", worker);
  if (changed) {
    await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
    expect(worker).toHaveBeenCalledOnce();
    return;
  }
  const proposal = await solveEscala(input);
  expect(worker).toHaveBeenCalledOnce();
  expect(proposal.assignments.find(day => day.date === candidate[0].date)).toEqual(input.assignments[0]);
  expect(proposal.assignments.find(day => day.date === candidate[1].date)).toEqual(input.assignments[1]);
  expect(proposal.assignments.find(day => day.date === candidate[2].date)).toEqual({ ...candidate[2], locked: false });
});

describe("December conversion coverage", () => {
  it.each([
    ["UNKNOWN", { kind: "SEARCH_UNFINISHED", reason: "SOLVER_UNKNOWN" }],
    ["TIMED_OUT", { kind: "SEARCH_UNFINISHED", reason: "TIMED_OUT" }],
    ["INFEASIBLE", { kind: "PROVEN_INFEASIBLE", scope: "PROTECTED_MODEL" }],
    ["FEASIBLE", { kind: "REFERENCE_RETAINED" }],
  ] as const)("distinguishes %s when protected spacing cannot move locked days", async (status, outcome) => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input: EscalaInput = {
      ...fixture(),
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      visibleMonth: "2026-12",
      planningWeekStartsOn: "SUNDAY",
      coverageBasis: "coverage-v2:aaaaaaaaaaaaaaaa",
    };
    input.employees = ["p1", "p2"].map(id => ({ ...input.employees[0], id, registration: id, activeFrom: "2026-12-06", activeUntil: "2026-12-12" }));
    input.assignments = input.employees.flatMap(({ id }) =>
      dateRange("2026-12-06", "2026-12-12").map((date, index) => ({
        employeeId: id,
        date,
        locked: true,
        ...(index === 0 || index === 6 ? { kind: "OFF" as const } : { kind: "WORK" as const, shiftId: "day" }),
      })),
    );
    input.demands = [{ id: "estimate", date: "2026-12-08", sector: "Loja", role: "Repositor", start: 480, end: 540, minimum: 2, estimated: true }];
    expect(validateEscala(input).valid).toBe(true);
    const saved = structuredClone(input);
    const onRestSpacingProtected = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        status === "TIMED_OUT"
          ? new Response(null, { status: 504 })
          : Response.json({
              status,
              assignments: status === "FEASIBLE" ? input.assignments : [],
              wallTimeSeconds: 1,
              message: "Resposta do cálculo",
              ...(status === "INFEASIBLE" ? { rejectionStage: "SEARCH" } : {}),
            }),
      ),
    );
    const result = await solveEscala(input, { qualityReference: saved, onRestSpacingProtected });
    expect(onRestSpacingProtected).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: status === "TIMED_OUT" ? "UNKNOWN" : status, outcome });
    expect(result.rejectionEvidence).toBe(status === "INFEASIBLE" ? "MODEL_PROOF" : undefined);
    expect(result.assignments).toEqual(status === "FEASIBLE" ? saved.assignments : []);
    expect(input).toEqual(saved);
  });

  it("sends the frozen bounds without transporting the origin roster", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const origin: EscalaInput = {
      ...fixture(),
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      visibleMonth: "2026-12",
      planningWeekStartsOn: "SUNDAY",
      needsRegeneration: true,
      coverageBasis: "coverage-v2:aaaaaaaaaaaaaaaa",
    };
    origin.employees[0].activeFrom = origin.startDate;
    origin.assignments = dateRange(origin.startDate, origin.endDate).map(date => ({ employeeId: "p1", date, kind: "WORK", shiftId: "day" }));
    origin.demands = [
      { id: "source-demand", date: "2026-12-07", sector: "Loja", role: "Repositor", start: 1180, end: 1200, minimum: 1, estimated: true },
      { id: "early-estimate", date: "2026-12-05", sector: "Loja", role: "Repositor", start: 1180, end: 1200, minimum: 4, estimated: true },
    ];
    const prepared = { ...origin, assignments: [] };
    const worker = vi.fn(async (_url: URL, options: RequestInit) => {
      const { input } = JSON.parse(String(options.body));
      expect(input.demands).toEqual(origin.demands);
      expect(input.assignments).toEqual([]);
      expect(input._coverageComparison.advisoryEstimateDates).toEqual(dateRange("2026-12-01", "2026-12-05"));
      expect(input._coverageComparison.dailyBands).not.toContainEqual(expect.objectContaining({ date: "2026-12-05" }));
      expect(input._coverageComparison.sectors).toContainEqual(expect.objectContaining({ sector: "Loja", peak: 1, horizon: 20 }));
      expect(input).toHaveProperty(
        "_coverageComparison.dailyBands",
        expect.arrayContaining([
          {
            date: "2026-12-07",
            sector: "Loja",
            role: "Repositor",
            start: 1180,
            end: 1200,
            maximum: 1,
          },
        ]),
      );
      expect(input).toHaveProperty("_coverageServiceProtection.days", expect.arrayContaining([{ date: "2026-12-07", sector: "Loja" }]));
      expect(input._coverageServiceProtection.days).not.toContainEqual(expect.objectContaining({ date: "2026-12-05" }));
      expect(input).toHaveProperty(
        "_coverageServiceProtection.bands",
        expect.arrayContaining([
          {
            sector: "Loja",
            role: "Repositor",
            scope: "HORIZON",
            start: 480,
            end: 720,
            minimum: 26,
          },
        ]),
      );
      expect(input).not.toHaveProperty("admittedDecemberOrigin");
      expect(input).not.toHaveProperty("_monthlyClockOptions");
      return Response.json({ status: "UNKNOWN", assignments: [], message: "Processador simulado", wallTimeSeconds: 1 });
    });
    vi.stubGlobal("fetch", worker);
    await expect(solveEscala(prepared, { admittedDecemberOrigin: origin })).resolves.toMatchObject({ status: "UNKNOWN" });
    const changed = { ...prepared, demands: [{ ...origin.demands[0], minimum: 3 }] };
    await expect(solveEscala(changed, { admittedDecemberOrigin: origin })).rejects.toMatchObject({ code: "ESCALA_CALENDAR_REFERENCE_MISMATCH" });
    expect(worker).toHaveBeenCalledTimes(1);
  });
});

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("isolated schedule processor client", { timeout: 30_000 }, () => {
  it.each([false, true])("protects hidden XLSX dates with nominal pins set to %s", async preserveImplicitLocks => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.assignments = completeAssignments().map(day => ({ ...day, locked: false }));
    input.scheduleWorkbookDates = input.assignments.slice(1).map(day => day.date);
    const history = input.assignments[0];
    const worker = vi.fn(async (_url: URL, options: RequestInit) => {
      const sent = JSON.parse(String(options.body)).input as EscalaInput;
      expect(sent.assignments.slice(0, 2).map(day => day.locked)).toEqual([true, false]);
      return Response.json({ status: "FEASIBLE", assignments: sent.assignments, message: "Synthetic", wallTimeSeconds: 1 });
    });
    vi.stubGlobal("fetch", worker);
    const result = await solveEscala(input, { preserveImplicitLocks });
    expect(result.assignments.find(day => day.date === history.date)).toEqual(history);
    expect(worker).toHaveBeenCalledOnce();
    await expect(solveEscala({ ...input, assignments: input.assignments.slice(1) }, { preserveImplicitLocks })).rejects.toMatchObject({
      code: "ESCALA_WORKBOOK_HISTORY_REQUIRED",
    });
    expect(worker).toHaveBeenCalledOnce();
  });

  it("pins nominal days with missing legacy flags and restores the original records", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.employees.push({ ...input.employees[0], id: "day-duty", registration: "02", scheduleMode: "UNTIMED", shiftIds: [] });
    const dutyDays = completeAssignments().map(({ shiftId: _shift, ...day }, index) => ({
      ...day,
      employeeId: "day-duty",
      kind: day.kind === "WORK" ? ("DUTY" as const) : day.kind,
      ...(index === 1 ? {} : { locked: false }),
    }));
    input.assignments = [...completeAssignments().map((day, index) => (index < 2 ? day : { ...day, locked: false })), ...dutyDays];
    const original = structuredClone(input);
    const worker = vi.fn(async (_url: URL, options: RequestInit) => {
      const sent = JSON.parse(String(options.body)).input as EscalaInput;
      expect(sent.assignments.slice(0, 3).map(day => day.locked)).toEqual([true, true, false]);
      expect(sent.assignments.find(day => day.employeeId === "day-duty" && day.date === "2026-11-03")).toMatchObject({ kind: "DUTY", locked: true });
      expect(sent).not.toHaveProperty("preserveImplicitLocks");
      return Response.json({ status: "FEASIBLE", assignments: sent.assignments, message: "Synthetic", wallTimeSeconds: 1 });
    });
    vi.stubGlobal("fetch", worker);
    const result = await solveEscala(input, { preserveImplicitLocks: true });
    expect(result.assignments).toEqual(original.assignments);
    expect(input).toEqual(original);
    expect(worker).toHaveBeenCalledTimes(1);
  });

  it.each(["changed", "removed", "unlocked"] as const)("rejects a %s implicitly protected day in the worker result", async change => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.assignments = completeAssignments().map((day, index) => (index === 0 ? day : { ...day, locked: false }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: URL, options: RequestInit) => {
        const result = (JSON.parse(String(options.body)).input as EscalaInput).assignments;
        const day = result[0];
        const assignments =
          change === "removed"
            ? result.slice(1)
            : [{ ...day, ...(change === "changed" ? { kind: "WORK", shiftId: "day" } : { locked: false }) }, ...result.slice(1)];
        return Response.json({ status: "FEASIBLE", assignments, message: "Synthetic", wallTimeSeconds: 1 });
      }),
    );
    await expect(solveEscala(input, { preserveImplicitLocks: true })).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
  });

  it("rejects preparation that already changed an implicitly protected day", async () => {
    const original = fixture();
    original.assignments = completeAssignments();
    const prepared = structuredClone(original);
    prepared.assignments[0] = { ...prepared.assignments[0], kind: "WORK", shiftId: "day" };
    const worker = vi.fn();
    vi.stubGlobal("fetch", worker);
    await expect(solveEscala(prepared, { qualityReference: original, preserveImplicitLocks: true })).rejects.toMatchObject({
      code: "SOLVER_PROTECTED_RECORD_CHANGED",
    });
    expect(worker).not.toHaveBeenCalled();
  });

  it("preserves an operator's legacy WORK clock when HOURS_ONLY uses a mixed global roster", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.branchCode = "02";
    input.generationMode = "HOURS_ONLY";
    input.shifts.push({
      id: "legacy",
      name: "Relógio legado",
      segments: input.shifts[0].segments.map(part => ({ ...part, start: part.start + 15, end: part.end + 15 })),
    });
    input.employees.push({ ...input.employees[0], id: "p2", registration: "02" });
    Object.assign(input.employees[0], {
      fixedImportedShiftId: "day",
      shiftIds: ["day", "legacy"],
      scheduleMode: "TIMED",
      sourceSchedule: {
        report: "FPRE136",
        code: "0042",
        description: "Jornada oficial",
        weekday: "08:00-12:00 / 13:00-17:24",
        saturday: "00:00-00:00 / 00:00-00:00",
      },
    });
    const legacy = { employeeId: "p1", date: "2026-11-03", kind: "WORK" as const, shiftId: "legacy" };
    input.assignments = [
      ...completeAssignments().map(day => (day.date === legacy.date ? legacy : { ...day, locked: false })),
      ...completeAssignments().map(day => ({ ...day, employeeId: "p2", locked: false })),
    ];
    const worker = vi.fn(async (_url: URL, options: RequestInit) => {
      const payload = JSON.parse(String(options.body)) as { input: EscalaInput };
      expect(payload).not.toHaveProperty("officialFpre136EmployeeIds");
      expect(payload.input).not.toHaveProperty("officialFpre136EmployeeIds");
      expect(payload.input.assignments).toContainEqual({ ...legacy, locked: true });
      return Response.json({ status: "FEASIBLE", assignments: payload.input.assignments, message: "Synthetic", wallTimeSeconds: 1 });
    });
    vi.stubGlobal("fetch", worker);
    const result = await solveEscala(input, { preserveImplicitLocks: true, officialFpre136EmployeeIds: ["p1"] });
    expect(result.status).toBe("FEASIBLE");
    expect(result.assignments).toEqual(input.assignments);
    expect(worker).toHaveBeenCalledOnce();
  });

  it("keeps legacy flags in the administrative solver payload", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.assignments = completeAssignments();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: URL, options: RequestInit) => {
        const sent = JSON.parse(String(options.body)).input as EscalaInput;
        expect(sent.assignments).toEqual(input.assignments);
        return Response.json({ status: "FEASIBLE", assignments: sent.assignments, message: "Synthetic", wallTimeSeconds: 1 });
      }),
    );
    expect((await solveEscala(input, { preserveImplicitLocks: false })).assignments).toEqual(input.assignments);
  });

  it("restores the original absence source and reason when the HOURS_ONLY worker echoes assignments", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.generationMode = "HOURS_ONLY";
    input.employees.push({ ...input.employees[0], id: "excluded", registration: "02", planningEnabled: false });
    const absence = { employeeId: "excluded", date: "2026-11-03", kind: "ABSENCE", absenceSource: "MANUAL", absenceReason: "VACATION", locked: true } as const;
    input.employees[1].history = [{ ...absence, date: "2026-11-01" }];
    input.employees[1].planningHistory = [{ ...absence, date: "2026-10-31" }];
    input.employees[1].planningFuture = [{ ...absence, date: "2026-11-09" }];
    input.assignments = [...completeAssignments(), absence];
    let sent: EscalaInput | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: URL, options: RequestInit) => {
        const payload = JSON.parse(String(options.body)).input as EscalaInput;
        sent = payload;
        return Response.json({ status: "FEASIBLE", assignments: payload.assignments, message: "Synthetic", wallTimeSeconds: 1 });
      }),
    );
    expect((await solveEscala(input, { preserveImplicitLocks: true })).assignments).toEqual(input.assignments);
    const sentPerson = sent?.employees[1];
    expect(sent?.assignments.at(-1)).toEqual({ employeeId: "excluded", date: "2026-11-03", kind: "ABSENCE", locked: true });
    for (const [days, date] of [
      [sentPerson?.history, "2026-11-01"],
      [sentPerson?.planningHistory, "2026-10-31"],
      [sentPerson?.planningFuture, "2026-11-09"],
    ] as const) {
      expect(days).toMatchObject([{ date, kind: "ABSENCE", locked: true }]);
      expect(days?.[0]).not.toHaveProperty("absenceSource");
      expect(days?.[0]).not.toHaveProperty("absenceReason");
    }
  });

  it.each(["absenceSource", "absenceReason"] as const)("excludes absence metadata from the optimizer seed and rejects a fallback without %s", async field => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.employees.push({ ...input.employees[0], id: "excluded", registration: "02", planningEnabled: false });
    input.assignments = [
      ...completeAssignments(),
      { employeeId: "excluded", date: "2026-11-03", kind: "ABSENCE", absenceSource: "MANUAL", absenceReason: "VACATION", locked: false },
    ];
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => ({ ...value, assignments: [...value.assignments] }));
    const select = vi
      .spyOn(rosterQuality, "selectVerifiedRoster")
      .mockImplementation((_old, candidate) => ({
        input: { ...candidate, assignments: candidate.assignments.map(({ [field]: _metadata, ...day }) => day) },
        retainedReference: true,
      }))
      .mockImplementationOnce((_old, proposal) => ({ input: proposal, retainedReference: false }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: URL, options: RequestInit) => {
        const sent = JSON.parse(String(options.body)).input as EscalaInput & { _initialAssignments: EscalaInput["assignments"] };
        expect(sent._initialAssignments.at(-1)).toMatchObject({ kind: "ABSENCE" });
        expect(sent._initialAssignments.at(-1)).not.toHaveProperty("absenceSource");
        expect(sent._initialAssignments.at(-1)).not.toHaveProperty("absenceReason");
        return Response.json({ status: "FEASIBLE", assignments: sent.assignments, message: "Synthetic", wallTimeSeconds: 1 });
      }),
    );
    try {
      await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
    } finally {
      select.mockRestore();
      refine.mockRestore();
    }
  });

  it("rejects absence metadata inserted in a worker response", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.assignments = completeAssignments();
    const first = input.assignments[0];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          status: "FEASIBLE",
          message: "Synthetic",
          wallTimeSeconds: 1,
          assignments: [{ employeeId: first.employeeId, date: first.date, kind: "ABSENCE", locked: false, absenceReason: "VACATION" }],
        }),
      ),
    );
    await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });

  it("keeps absence reason protected when recalculating hours on an unlocked roster", () => {
    const input = fixture();
    input.generationMode = "HOURS_ONLY";
    const absence = { employeeId: input.employees[0].id, date: input.startDate, kind: "ABSENCE", absenceReason: "VACATION", locked: false } as const;
    input.assignments = [absence];
    expect(matchesHoursOnlyAssignments(input, input)).toBe(true);
    expect(matchesHoursOnlyAssignments(input, { ...input, assignments: [{ ...absence, absenceReason: undefined }] })).toBe(false);
  });

  it("keeps the administrative sector off the private processor payload and restores unchanged saved records", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const data = fixture();
    data.employees.push({ ...structuredClone(data.employees[0]), id: "admin", registration: "02", sector: "afástados" });
    const administrativeDays: EscalaInput["assignments"] = [
      { employeeId: "admin", date: data.startDate, kind: "WORK", shiftId: "day", locked: true },
      { employeeId: "admin", date: "2026-11-03", kind: "ABSENCE" },
      { employeeId: "admin", date: "2026-11-04", kind: "WORK", shiftId: "day" },
    ];
    data.assignments = [...completeAssignments(), ...administrativeDays];
    data.demands = [{ id: "invalid-minimum", date: data.startDate, sector: " AFASTADOS ", start: 480, end: 600, minimum: 8 }];
    expect(validateEscala(data).valid).toBe(true);
    const worker = vi.fn(async (_url: URL, options: RequestInit) => {
      const { input } = JSON.parse(String(options.body)) as { input: EscalaInput };
      expect(input.employees.map(person => person.id)).toEqual(["p1"]);
      expect(input.assignments.every(day => day.employeeId === "p1")).toBe(true);
      expect(input.demands).toEqual([]);
      expect(input).not.toHaveProperty("_coverageComparison");
      expect(input).not.toHaveProperty("_coverageServiceProtection");
      return Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Synthetic", wallTimeSeconds: 1 });
    });
    vi.stubGlobal("fetch", worker);
    const result = await solveEscala(data);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(result.assignments.filter(day => day.employeeId === "admin")).toEqual(administrativeDays);
  });

  it.each(["FEASIBLE", "UNKNOWN"])("preserves a valid Python SUNDAY_PEAK phase with status %s after SUNDAY_COVERAGE", async status => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    expectViableWorkerResult(input);
    const optimization = {
      budgetSeconds: 12,
      phases: [
        { objective: "COVERAGE", status: "FEASIBLE", wallTimeSeconds: 0.8, budgetSeconds: 1, incumbentValue: 1200 },
        { objective: "SUNDAY_COVERAGE", status: "FEASIBLE", wallTimeSeconds: 0.6, budgetSeconds: 0.8, incumbentValue: 300 },
        {
          objective: "SUNDAY_PEAK",
          status,
          wallTimeSeconds: 0.2,
          budgetSeconds: 0.3,
          preparationSeconds: 0.02,
          initialValue: 5,
          incumbentValue: status === "FEASIBLE" ? 4 : 5,
          searchScope: "GLOBAL",
          workers: 1,
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Synthetic Python response", wallTimeSeconds: 1.7, optimization }),
      ),
    );
    const result = await solveEscala(input);
    expect(result.status).toBe("FEASIBLE");
    expect(result.assignments).toEqual(completeAssignments().map(day => ({ ...day, locked: false })));
    expect(result.optimization).toEqual(optimization);
    expect(result.optimization?.phases.map(phase => phase.objective)).toEqual(["COVERAGE", "SUNDAY_COVERAGE", "SUNDAY_PEAK"]);
  });
  it.each(["DEADLINE", "INSUFFICIENT_ALLOCATION", "PREPARATION_EXHAUSTED"])(
    "preserves skipped GLOBAL COVERAGE reason=%s and actual preparation through the real parser",
    async searchSkippedReason => {
      vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
      const input = fixture();
      expectViableWorkerResult(input);
      const optimization = {
        budgetSeconds: 12,
        phases: [
          {
            objective: "COVERAGE",
            searchScope: "GLOBAL",
            status: "UNKNOWN",
            wallTimeSeconds: 0,
            budgetSeconds: 0,
            preparationSeconds: 0.27,
            incumbentValue: 1200,
            searchSkippedReason,
            decisionHintStatus: searchSkippedReason === "PREPARATION_EXHAUSTED" ? "COMPLETE_DECISIONS" : "NO_TIME",
          },
        ],
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Synthetic candidate", wallTimeSeconds: 1, optimization }),
        ),
      );
      const result = await solveEscala(input);
      expect(result.status).toBe("FEASIBLE");
      expect(result.optimization).toEqual({ ...optimization, unattemptedObjectives: ["COVERAGE"] });
      expect(result.optimization?.phases[0].preparationSeconds).toBe(0.27);
      expect(result.assignments).toEqual(completeAssignments().map(day => ({ ...day, locked: false })));
    },
  );
  it("counts a local repair when global coverage search was skipped", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const phases = [
      { objective: "COVERAGE", searchScope: "SELECTED_PEOPLE", status: "FEASIBLE", wallTimeSeconds: 0.1, budgetSeconds: 0.4, incumbentValue: 900 },
      {
        objective: "COVERAGE",
        searchScope: "GLOBAL",
        status: "UNKNOWN",
        wallTimeSeconds: 0,
        budgetSeconds: 0,
        incumbentValue: 900,
        searchSkippedReason: "DEADLINE",
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          status: "FEASIBLE",
          assignments: completeAssignments(),
          message: "Synthetic",
          wallTimeSeconds: 1,
          optimization: { budgetSeconds: 12, phases, unattemptedObjectives: ["COVERAGE", "REST_SPACING"] },
        }),
      ),
    );
    expect((await solveEscala(fixture())).optimization).toMatchObject({ phases, unattemptedObjectives: ["REST_SPACING"] });
  });
  it.each([
    ["INPUT_CHECK", "PRECHECK"],
    ["COVERAGE_CHECK", "PRECHECK"],
    ["SEARCH", "MODEL_PROOF"],
    [undefined, undefined],
  ] as const)("accepts rejection stage %s and exposes only derived evidence", async (rejectionStage, evidence) => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const solverDiagnostics = [{ family: "COVERAGE", message: "Diagnóstico sintético" }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "INFEASIBLE", assignments: [], message: "Synthetic", wallTimeSeconds: 0, solverDiagnostics, rejectionStage })),
    );
    const result = await solveEscala(fixture());
    expect(result).toMatchObject({ status: "INFEASIBLE", solverDiagnostics });
    expect(result).not.toHaveProperty("rejectionStage");
    if (evidence) expect(result.rejectionEvidence).toBe(evidence);
    else expect(result).not.toHaveProperty("rejectionEvidence");
  });
  it.each([
    ["INFEASIBLE", "raw worker text"],
    ["INFEASIBLE", null],
    ["UNKNOWN", "INPUT_CHECK"],
    ["FEASIBLE", "SEARCH"],
  ])("rejects stage %s/%s outside the contract", async (status, rejectionStage) => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status, rejectionStage, assignments: [], wallTimeSeconds: 0, message: "Synthetic" })),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });
  it("accepts legacy omission of skipped GLOBAL COVERAGE reason without inferring a skip", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const optimization = {
      budgetSeconds: 12,
      phases: [{ objective: "COVERAGE", status: "FEASIBLE", wallTimeSeconds: 0.8, budgetSeconds: 1, preparationSeconds: 0.2, incumbentValue: 1200 }],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Legacy candidate", wallTimeSeconds: 1, optimization }),
      ),
    );
    const result = await solveEscala(fixture());
    expect(result.optimization).toEqual(optimization);
    expect(result.optimization?.phases[0]).not.toHaveProperty("searchSkippedReason");
  });
  it.each(["UNSUPPORTED", null, [], {}, 42, true].map(searchSkippedReason => ({ searchSkippedReason })))(
    "rejects invalid skipped GLOBAL COVERAGE reason=$searchSkippedReason",
    async ({ searchSkippedReason }) => {
      vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            status: "FEASIBLE",
            assignments: completeAssignments(),
            message: "Synthetic candidate",
            wallTimeSeconds: 1,
            optimization: {
              budgetSeconds: 12,
              phases: [
                {
                  objective: "COVERAGE",
                  searchScope: "GLOBAL",
                  status: "UNKNOWN",
                  wallTimeSeconds: 0,
                  budgetSeconds: 0,
                  preparationSeconds: 0.27,
                  incumbentValue: 1200,
                  searchSkippedReason,
                },
              ],
            },
          }),
        ),
      );
      await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
    },
  );
  it.each([
    { label: "successful status", override: { status: "FEASIBLE" } },
    { label: "different objective", override: { objective: "SUNDAY_COVERAGE" } },
    { label: "selected people scope", override: { searchScope: "SELECTED_PEOPLE" } },
    { label: "rolling scope", override: { searchScope: "ROLLING_WEEKS" } },
    { label: "omitted global scope", override: { searchScope: undefined } },
    { label: "positive search allocation", override: { budgetSeconds: 0.1 } },
    { label: "positive solve time despite separate preparation", override: { wallTimeSeconds: 0.01 } },
  ])("rejects incoherent skipped GLOBAL COVERAGE: $label", async ({ override }) => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          status: "FEASIBLE",
          assignments: completeAssignments(),
          message: "Synthetic candidate",
          wallTimeSeconds: 1,
          optimization: {
            budgetSeconds: 12,
            phases: [
              {
                objective: "COVERAGE",
                searchScope: "GLOBAL",
                status: "UNKNOWN",
                wallTimeSeconds: 0,
                budgetSeconds: 0,
                preparationSeconds: 0.27,
                incumbentValue: 1200,
                searchSkippedReason: "DEADLINE",
                ...override,
              },
            ],
          },
        }),
      ),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });
  it("still compares a complete valid incumbent through the real quality selector", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.assignments = completeAssignments();
    const selection = vi.spyOn(rosterQuality, "selectVerifiedRoster");
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: input.assignments, message: "Synthetic", wallTimeSeconds: 1 })),
    );
    try {
      expect((await solveEscala(input)).assignments).toStrictEqual(input.assignments);
      expect(selection).toHaveBeenCalled();
    } finally {
      selection.mockRestore();
      refine.mockRestore();
    }
  });
  it("never uses an incomplete absence draft as a verified incumbent over a complete worker result", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.needsRegeneration = true;
    input.employees[0].sourceSchedule = {
      report: "FPRE136",
      code: "ORIGINAL",
      description: "Synthetic source",
      weekday: "08:00-12:00 / 13:00-17:24",
      saturday: "08:00-12:00",
    };
    const absence = { employeeId: "p1", date: "2026-11-05", kind: "ABSENCE" as const };
    const locked = { employeeId: "p1", date: "2026-11-04", kind: "WORK" as const, shiftId: "day", locked: true };
    input.assignments = [locked, absence];
    const initial = validateEscala(input);
    expect(initial.valid).toBe(true);
    expect(initial.issues.some(issue => issue.code === "DAY_PENDING")).toBe(true);
    const complete: EscalaInput["assignments"] = [
      { employeeId: "p1", date: "2026-11-02", kind: "OFF" },
      { employeeId: "p1", date: "2026-11-03", kind: "OFF" },
      locked,
      absence,
      { employeeId: "p1", date: "2026-11-06", kind: "WORK", shiftId: "day" },
      { employeeId: "p1", date: "2026-11-07", kind: "WORK", shiftId: "day" },
      { employeeId: "p1", date: "2026-11-08", kind: "WORK", shiftId: "day" },
    ];
    expect(validateEscala({ ...input, assignments: complete }).valid).toBe(true);
    const before = structuredClone(input);
    const selection = vi.spyOn(rosterQuality, "selectVerifiedRoster");
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    let response = complete;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: response, message: "Synthetic", wallTimeSeconds: 1 })),
    );
    try {
      const result = await solveEscala(input);
      expect(result.assignments).toHaveLength(7);
      expect(result.assignments).toContainEqual(absence);
      expect(result.assignments).toContainEqual(locked);
      expect(result).toMatchObject({ restQuality: { search: { retainedReference: false } } });
      expect(selection).not.toHaveBeenCalled();
      expect(input).toStrictEqual(before);
      // A complete but invalid worker response still fails independent validation.
      response = complete.map(day => (day.kind === "OFF" ? { ...day, kind: "WORK" as const, shiftId: "day" } : day));
      await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_RULES_INVALID" });
    } finally {
      selection.mockRestore();
      refine.mockRestore();
    }
  });
  it("preserves established automatic provenance in HOURS_ONLY when Python omits false", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.generationMode = "HOURS_ONLY";
    input.assignments = completeAssignments().map(day => ({ ...day, locked: false }));
    const payload = completeAssignments();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: payload, message: "Synthetic", wallTimeSeconds: 1 })),
    );
    expect((await solveEscala(input)).assignments).toStrictEqual(input.assignments);
    expect(payload.every(day => !("locked" in day))).toBe(true);
  });
  it("keeps legacy/manual ambiguity and every disabled protected record exact", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.assignments = completeAssignments();
    const disabled = { ...structuredClone(input.employees[0]), id: "excluded", registration: "02", planningEnabled: false };
    input.employees.push(disabled);
    const protectedDays: EscalaInput["assignments"] = [
      { employeeId: disabled.id, date: "2026-11-02", kind: "ABSENCE" },
      { employeeId: disabled.id, date: "2026-11-03", kind: "HOLIDAY" },
      { employeeId: disabled.id, date: "2026-11-04", kind: "WORK", shiftId: "day", locked: true },
    ];
    input.assignments.push(...protectedDays);
    const before = structuredClone(input);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: input.assignments, message: "Synthetic", wallTimeSeconds: 1 })),
    );
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    try {
      expect((await solveEscala(input)).assignments).toStrictEqual(input.assignments);
      expect(input).toStrictEqual(before);
    } finally {
      refine.mockRestore();
    }
  });
  it.each(["inside", "outside", "outside-lock", "selector"] as const)("rejects a manual clock violation at %s", async boundary => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    let value = fixture();
    value.employees[0].sourceSchedule = { report: "FPRE136", code: "X", description: "CSV", weekday: "08:00-12:00 / 13:00-17:24", saturday: "08:00-12:00" };
    value.employees[0] = withManualShiftOverride(value.employees[0], {
      catalogCode: 1500,
      shiftId: "catalog-1500",
      markings: ["07:00", "11:00", "12:00", "16:24"],
      effectiveFrom: "2026-11-03",
      effectiveUntil: "2026-11-04",
    });
    value = materializeManualShiftOverrides(value);
    let assignments = completeAssignments().map(day =>
      day.kind === "WORK" && day.date >= "2026-11-03" && day.date <= "2026-11-04" ? { ...day, shiftId: "catalog-1500" } : day,
    );
    if (boundary === "selector") {
      value.assignments = structuredClone(assignments);
      expect(validateEscala(value).valid).toBe(true);
      expect(validateEscala(value).issues.some(issue => issue.code === "DAY_PENDING")).toBe(false);
    }
    if (boundary === "inside") assignments = assignments.map(day => (day.date === "2026-11-03" ? { ...day, shiftId: "day" } : day));
    if (boundary === "outside") assignments = assignments.map(day => (day.date === "2026-11-05" ? { ...day, shiftId: "catalog-1500" } : day));
    if (boundary === "outside-lock")
      assignments = assignments.map(day => (day.date === "2026-11-05" ? { ...day, shiftId: "catalog-1500", locked: true } : day));
    const refinement = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(input => input);
    const selection =
      boundary === "selector"
        ? vi
            .spyOn(rosterQuality, "selectVerifiedRoster")
            .mockImplementation((_old, proposal) => ({
              input: { ...proposal, assignments: proposal.assignments.map(day => (day.date === "2026-11-03" ? { ...day, shiftId: "day" } : day)) },
              retainedReference: false,
            }))
            .mockImplementationOnce((_reference, proposal) => ({ input: proposal, retainedReference: false }))
        : undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments, message: "Synthetic", wallTimeSeconds: 1 })),
    );
    try {
      await expect(solveEscala(value)).rejects.toMatchObject({
        code: boundary === "outside-lock" ? "SOLVER_PROTECTED_RECORD_CHANGED" : "SOLVER_RULES_INVALID",
      });
    } finally {
      selection?.mockRestore();
      refinement.mockRestore();
    }
  });
  it("rechecks disabled holidays after final roster selection", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const data = fixture();
    data.employees.push({ ...structuredClone(data.employees[0]), id: "excluded", registration: "02", planningEnabled: false });
    const holiday = { employeeId: "excluded", date: "2026-11-04", kind: "HOLIDAY" as const };
    data.assignments = [...completeAssignments(), holiday];
    expect(validateEscala(data).valid).toBe(true);
    expect(validateEscala(data).issues.some(issue => issue.code === "DAY_PENDING")).toBe(false);
    const response = [...completeAssignments(), holiday];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: response, message: "Ready", wallTimeSeconds: 1 })),
    );
    const selection = vi
      .spyOn(rosterQuality, "selectVerifiedRoster")
      .mockImplementation((_reference, proposal) => ({
        input: { ...proposal, assignments: proposal.assignments.filter(day => day.employeeId !== "excluded") },
        retainedReference: false,
      }))
      .mockImplementationOnce((_reference, proposal) => ({ input: proposal, retainedReference: false }));
    try {
      await expect(solveEscala(data)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
    } finally {
      selection.mockRestore();
    }
  });
  it.each(["DAYS_AND_HOURS", "HOURS_ONLY"] as const)("retains disabled protected records in %s and rejects a missing holiday", async mode => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const data = fixture();
    data.generationMode = mode;
    data.employees.push({ ...structuredClone(data.employees[0]), id: "excluded", registration: "02", planningEnabled: false });
    const retained: EscalaInput["assignments"] = [
      { employeeId: "excluded", date: "2026-11-02", kind: "ABSENCE" },
      { employeeId: "excluded", date: "2026-11-03", kind: "ABSENCE", locked: true },
      { employeeId: "excluded", date: "2026-11-04", kind: "HOLIDAY" },
      { employeeId: "excluded", date: "2026-11-05", kind: "HOLIDAY", locked: true },
      { employeeId: "excluded", date: "2026-11-06", kind: "WORK", shiftId: "day", locked: true },
    ];
    const ordinary = { employeeId: "excluded", date: "2026-11-07", kind: "WORK" as const, shiftId: "day" };
    data.assignments = mode === "HOURS_ONLY" ? [...completeAssignments(), ...retained, ordinary] : [...retained, ordinary];
    const expected = [...completeAssignments(), ...retained, ...(mode === "HOURS_ONLY" ? [ordinary] : [])];
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    let response = expected;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: response, message: "Ready", wallTimeSeconds: 1 })),
    );
    try {
      expect((await solveEscala(data)).assignments).toEqual(
        mode === "HOURS_ONLY" ? expected : [...completeAssignments().map(day => ({ ...day, locked: false })), ...retained],
      );
      response = expected.filter(day => day.employeeId !== "excluded" || day.date !== "2026-11-04");
      await expect(solveEscala(data)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
      response = expected.map(day => (day.employeeId === "excluded" && day.date === "2026-11-04" ? { ...day, kind: "OFF" as const } : day));
      await expect(solveEscala(data)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
      if (mode === "DAYS_AND_HOURS") {
        response = [...expected, ordinary];
        await expect(solveEscala(data)).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
      } else {
        response = expected.map(day => (day === ordinary ? { ...day, kind: "OFF" as const, shiftId: undefined } : day));
        await expect(solveEscala(data)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
      }
    } finally {
      refine.mockRestore();
    }
  });
  it.each(["json", "schema", "completeness", "preservation", "validation"] as const)(
    "logs a safe internal %s rejection with a stable public classification",
    async scenario => {
      vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
      const sentinel = "PRIVATE_DIAGNOSTIC_SENTINEL";
      const input = fixture();
      input.employees[0].name = sentinel;
      input.employees[0].registration = sentinel;
      if (scenario === "preservation") input.assignments = [{ employeeId: "p1", date: input.startDate, kind: "ABSENCE" }];
      const assignments =
        scenario === "completeness"
          ? []
          : scenario === "validation"
            ? completeAssignments().map(({ employeeId, date }) => ({ employeeId, date, kind: "OFF" }))
            : completeAssignments();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          scenario === "json"
            ? new Response(sentinel)
            : Response.json({ status: scenario === "schema" ? sentinel : "FEASIBLE", assignments, message: sentinel, wallTimeSeconds: 1 }),
        ),
      );
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const publicCodes = {
          json: "SOLVER_INVALID_RESPONSE",
          schema: "SOLVER_INVALID_RESPONSE",
          completeness: "SOLVER_RESPONSE_INCOMPLETE",
          preservation: "SOLVER_PROTECTED_RECORD_CHANGED",
          validation: "SOLVER_RULES_INVALID",
        };
        const failure = solveEscala(input);
        await expect(failure).rejects.toMatchObject({ code: publicCodes[scenario] });
        await expect(failure).rejects.not.toThrow(sentinel);
        const stages = {
          json: "transport-json",
          schema: "result-schema",
          completeness: "completeness",
          preservation: "preservation",
          validation: "independent-validation",
        };
        const codes = {
          json: "JSON_INVALID",
          schema: "SCHEMA_INVALID",
          completeness: "MISSING_ACTIVE_DATE",
          preservation: "ABSENCE_CHANGED",
          validation: "RULES_INVALID",
        };
        expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "escala_solver_rejected", stage: stages[scenario], code: codes[scenario] }));
        expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
      } finally {
        log.mockRestore();
      }
    },
  );
  it("does not emit rejection diagnostics for an unchanged successful response", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Valid", wallTimeSeconds: 1 })),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await solveEscala(fixture());
      expect(result.outcome).toEqual({ kind: "NEW_PROPOSAL" });
      expect(result.assignments).toEqual(completeAssignments().map(day => ({ ...day, locked: false })));
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
  it("keeps an established draft instead of replacing an unrepaired rest pattern with an unrestricted fallback", async () => {
    const input = fixture();
    input.restRulesVersion = 1;
    input.endDate = "2026-11-15";
    input.shifts[0].segments = [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 780, kind: "BREAK" },
      { start: 780, end: 1044, kind: "WORK" },
    ];
    input.assignments = Array.from({ length: 14 }, (_, index) => {
      const work = index < 5 || index >= 9;
      const date = new Date(Date.parse("2026-11-02T12:00:00Z") + index * 86400000).toISOString().slice(0, 10);
      return { employeeId: "p1", date, kind: work ? ("WORK" as const) : ("OFF" as const), ...(work ? { shiftId: "day" } : {}) };
    });
    const before = structuredClone(input),
      fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const errors = validateEscala(input).issues.filter(issue => issue.severity === "ERROR");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every(issue => issue.code === "CONSECUTIVE_REST_LIMIT")).toBe(true);
    await expect(solveEscala(input)).resolves.toMatchObject({
      status: "UNKNOWN",
      assignments: [],
      outcome: { kind: "SEARCH_UNFINISHED", reason: "LOCAL_REPAIR_EXHAUSTED" },
      message: expect.stringContaining("A busca global não foi executada"),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(input).toEqual(before);
  });
  it("runs the solver when local repair cannot separate a movable rest from a locked Saturday", async () => {
    const input: EscalaInput = { ...fixture(), branchCode: "08", branchName: "Filial de teste", restRulesVersion: 2, endDate: "2026-11-15" };
    const saturday = "2026-11-07";
    input.assignments = dateRange(input.startDate, input.endDate).map((date, index) => ({
      employeeId: "p1",
      date,
      ...(index < 5 || index >= 9 ? { kind: "WORK" as const, shiftId: "day" } : { kind: "OFF" as const }),
      locked: date === saturday,
    }));
    const candidate = input.assignments.map(day =>
      day.date === "2026-11-09" ? { ...day, kind: "WORK", shiftId: "day" } : day.date === "2026-11-12" ? { ...day, kind: "OFF", shiftId: undefined } : day,
    );
    expect(validateEscala(input).issues).toContainEqual(expect.objectContaining({ code: "CONSECUTIVE_REST_LIMIT", date: saturday }));
    const local = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const worker = vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: candidate, message: "Redistribuição de teste", wallTimeSeconds: 1 }));
    vi.stubGlobal("fetch", worker);
    try {
      const result = await solveEscala(input);
      expect(result.status).toBe("FEASIBLE");
      expect(result.assignments.find(day => day.date === saturday)).toMatchObject({ kind: "OFF", locked: true });
      expect(result.assignments.find(day => day.date === "2026-11-09")).toMatchObject({ kind: "WORK" });
      expect(worker).toHaveBeenCalledOnce();
    } finally {
      local.mockRestore();
    }
  });
  it("shares a confirmed closed-holiday rest with the worker and leaves the saved day untouched", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    const date = "2026-11-02";
    input.policy.holidayDates = [date];
    input.policy.closedDates = [date];
    input.policy.authorizedHolidayDates = [date];
    const holiday = { employeeId: "p1", date, kind: "HOLIDAY", holidayRestApproved: true, locked: true } as const;
    input.assignments = [holiday];
    let sent: EscalaInput | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: URL, options: RequestInit) => {
        sent = JSON.parse(String(options.body)).input;
        return Response.json({ status: "INFEASIBLE", assignments: [], message: "Synthetic", wallTimeSeconds: 1 });
      }),
    );
    await solveEscala(input);
    expect(sent?.assignments).toContainEqual(holiday);
    expect(input.assignments).toEqual([holiday]);
  });

  it("sends scoped history without repeating IDs and preserves every scheduling field", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    // Employment must include the locked planning day and actual work preceding the current horizon.
    input.employees[0].activeFrom = "2026-10-31";
    input.employees[0].history = [{ employeeId: "p1", date: "2026-11-01", kind: "WORK", shiftId: "day", locked: false }];
    input.employees[0].planningHistory = [{ employeeId: "p1", date: "2026-10-31", kind: "OFF", locked: true }];
    input.employees[0].planningFuture = [{ employeeId: "p1", date: "2026-11-09", kind: "ABSENCE" }];
    expect(validateEscala({ ...input, assignments: completeAssignments() }).valid).toBe(true);
    const original = structuredClone(input);
    const fetch = vi.fn(async (_url: unknown, options?: RequestInit) => {
      const sent = JSON.parse(String(options?.body)).input;
      expect(sent.employees[0].history).toEqual([{ date: "2026-11-01", kind: "WORK", shiftId: "day", locked: false }]);
      expect(sent.employees[0].planningHistory).toEqual([{ date: "2026-10-31", kind: "OFF", locked: true }]);
      expect(sent.employees[0].planningFuture).toEqual([{ date: "2026-11-09", kind: "ABSENCE" }]);
      const restored = {
        ...sent,
        employees: sent.employees.map((person: EscalaInput["employees"][number]) => ({
          ...person,
          ...Object.fromEntries(
            ["history", "planningHistory", "planningFuture"].map(key => [key, person[key as "history"].map(entry => ({ ...entry, employeeId: person.id }))]),
          ),
        })),
      };
      expect(restored).toEqual({ ...escalaInputSchema.parse(original), storeClosingMinutes: 1200 });
      return Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Pronto", wallTimeSeconds: 1 });
    });
    vi.stubGlobal("fetch", fetch);
    expect((await solveEscala(input)).status).toBe("FEASIBLE");
    expect(input).toEqual(original);
  });

  it.each([
    { branchCode: "018", storeClosingMinutes: undefined, expected: 1320 },
    { branchCode: "18", storeClosingMinutes: 1440, expected: 1440 },
  ])("sends effective closing for $branchCode and accepts a closing coverage phase", async ({ branchCode, storeClosingMinutes, expected }) => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = { ...fixture(), branchCode, storeClosingMinutes };
    expectViableWorkerResult(input);
    const optimization = {
      budgetSeconds: 12,
      phases: [
        {
          objective: "CLOSING_COVERAGE",
          status: "FEASIBLE",
          wallTimeSeconds: 0.2,
          budgetSeconds: 0.5,
          initialValue: 60,
          incumbentValue: 30,
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, options?: RequestInit) => {
        expect(JSON.parse(String(options?.body)).input.storeClosingMinutes).toBe(expected);
        return Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Pronto", wallTimeSeconds: 1, optimization });
      }),
    );
    expect((await solveEscala(input)).optimization).toEqual(optimization);
  });

  it("rejects an oversized valid schema before sending or waiting for the processor", async () => {
    const input = fixture();
    input.demands = Array.from({ length: 12000 }, (_, index) => ({
      id: String(index),
      date: input.startDate,
      sector: "漢".repeat(160),
      role: "字".repeat(160),
      start: 480,
      end: 600,
      minimum: 1,
    }));
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_INPUT_TOO_LARGE" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("classifies HTTP 413 as an input limit instead of a service outage", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 413 })),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INPUT_TOO_LARGE" });
  });

  it("reports invalid processor input without treating it as an outage or exposing the payload", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "INVALID_MODEL_INPUT", details: "private payload must not escape" }, { status: 400 })),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_INPUT" });
    await expect(solveEscala(fixture())).rejects.not.toThrow("private payload");
  });

  it("accepts bounded production timings and sufficient conflict families without inventing assignments", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const solverDiagnostics = [{ family: "WEEKLY_MINUTES", message: "Os horários permitidos não completam a jornada semanal." }];
    const optimization = { budgetSeconds: 12, constructionSeconds: 0.1, feasibilitySeconds: 0.2, refinementSeconds: 0, stopReason: "INFEASIBLE", phases: [] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ status: "INFEASIBLE", assignments: [], message: "Condições incompatíveis", wallTimeSeconds: 0.3, optimization, solverDiagnostics }),
      ),
    );
    const result = await solveEscala(fixture());
    expect(result.assignments).toEqual([]);
    expect(result.solverDiagnostics).toEqual(solverDiagnostics);
    expect(result.optimization).toEqual(optimization);
  });

  it("accepts one joint secondary phase with separate protected objective values", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    expectViableWorkerResult(fixture());
    const optimization = {
      budgetSeconds: 12,
      phases: [
        {
          objective: "SECONDARY_POLISH",
          status: "FEASIBLE",
          wallTimeSeconds: 1.2,
          budgetSeconds: 1.5,
          initialValue: 1200,
          incumbentValue: 900,
          searchScope: "SELECTED_PEOPLE",
          members: [
            { objective: "STABILITY", initialValue: 20, incumbentValue: 18 },
            { objective: "REST_ROTATION", initialValue: -2, incumbentValue: -3 },
          ],
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Pronto", wallTimeSeconds: 12, optimization })),
    );
    expect((await solveEscala(fixture())).optimization).toEqual(optimization);
  });

  it.each([
    { objective: "SECONDARY_POLISH" },
    { objective: "SECONDARY_POLISH", members: [{ objective: "STABILITY", initialValue: 5, incumbentValue: 6 }] },
    {
      objective: "SECONDARY_POLISH",
      members: [
        { objective: "STABILITY", initialValue: 5, incumbentValue: 4 },
        { objective: "STABILITY", initialValue: 5, incumbentValue: 4 },
      ],
    },
    { objective: "SECONDARY_POLISH", members: [{ objective: "SECONDARY_POLISH", initialValue: 5, incumbentValue: 4 }] },
    { objective: "STABILITY", members: [{ objective: "STABILITY", initialValue: 5, incumbentValue: 4 }] },
  ])("rejects invalid or worsening joint phase diagnostics: %j", async details => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          status: "FEASIBLE",
          assignments: completeAssignments(),
          message: "Pronto",
          wallTimeSeconds: 12,
          optimization: {
            budgetSeconds: 12,
            phases: [{ status: "FEASIBLE", wallTimeSeconds: 1, budgetSeconds: 1.5, initialValue: 10, incumbentValue: 9, ...details }],
          },
        }),
      ),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });

  it("reports an unexpected refinement failure without sending, changing or logging personal data", async () => {
    const input = fixture(),
      original = structuredClone(input);
    const failure = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(() => {
      throw new Error("private payload");
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_REFINEMENT_FAILED" });
      expect(input).toEqual(original);
      expect(fetch).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "escala_solver_rejected", stage: "refinement", code: "REFINEMENT_FAILED" }));
      expect(JSON.stringify(log.mock.calls)).not.toContain("private payload");
    } finally {
      failure.mockRestore();
      log.mockRestore();
    }
  });

  it("sends a verified better seed with the same demand and preserves the caller's saved roster", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.shifts[0].segments = [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 840, kind: "BREAK" },
      { start: 840, end: 1104, kind: "WORK" },
    ];
    input.employees.push({ ...structuredClone(input.employees[0]), id: "p2", registration: "02", name: "Outra pessoa" });
    input.assignments = input.employees.flatMap(person =>
      Array.from({ length: 7 }, (_, index) => ({
        employeeId: person.id,
        date: `2026-11-0${index + 2}`,
        kind: (index === 6 || index === (person.id === "p1" ? 3 : 5) ? "OFF" : "WORK") as "WORK" | "OFF",
        ...(index === 6 || index === (person.id === "p1" ? 3 : 5) ? {} : { shiftId: "day" }),
      })),
    );
    input.demands = [
      { id: "morning", date: "2026-11-05", sector: "Loja", start: 480, end: 720, minimum: 2, estimated: true },
      { id: "afternoon", date: "2026-11-05", sector: "Loja", start: 840, end: 1104, minimum: 2, estimated: true },
    ];
    expect(validateEscala(input).valid).toBe(true);
    const original = structuredClone(input);
    let sent: EscalaInput | undefined;
    let seed: EscalaInput["assignments"] | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, options?: RequestInit) => {
        sent = JSON.parse(String(options?.body)).input;
        seed = (sent as EscalaInput & { _initialAssignments?: EscalaInput["assignments"] })._initialAssignments;
        return Response.json({ status: "FEASIBLE", assignments: seed, message: "Pronto", wallTimeSeconds: 1 });
      }),
    );
    const result = await solveEscala(input);
    expect(input).toEqual(original);
    expect(sent?.demands).toEqual(input.demands);
    expect(sent?.assignments).toEqual(input.assignments);
    expect(seed).not.toEqual(input.assignments);
    expect(seed?.filter((entry, index) => entry.kind !== input.assignments[index]?.kind)).toHaveLength(4);
    expect(seed?.find(a => a.employeeId === "p1" && a.date === "2026-11-05")?.kind).toBe("WORK");
    expect(result.assignments).toEqual(seed);
    expect(validateEscala({ ...input, assignments: result.assignments }).valid).toBe(true);
  });

  it.each([20, 21])("validates the bounded diagnostic contract with %i phases", async count => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    expectViableWorkerResult(fixture());
    const names = [
      "COVERAGE",
      "MOVEMENT_COVERAGE",
      "COVERAGE",
      "COVERAGE",
      "COVERAGE",
      "SUNDAY_COVERAGE",
      "CLOSING_COVERAGE",
      "SUNDAY_BALANCE",
      "LEADERSHIP",
      "REST_SPACING",
      "UNTIMED_ROTATION",
      "SATURDAY_BALANCE",
      "REST_DISTRIBUTION",
      "REST_ROTATION",
      "PEOPLE_CHANGED",
      "STABILITY",
      "PREFERENCES",
      "TIE_BREAK",
      "TIE_BREAK",
      "TIE_BREAK",
      "TIE_BREAK",
    ];
    const optimization = {
      budgetSeconds: 12,
      phases: names
        .slice(0, count)
        .map(objective => ({ objective, status: "FEASIBLE", wallTimeSeconds: 0.1, budgetSeconds: 0.2, initialValue: 500, incumbentValue: 400 })),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Pronto", wallTimeSeconds: 2, optimization })),
    );
    if (count === 20) {
      const result = await solveEscala(fixture());
      expect(result.optimization).toEqual(optimization);
      expect(result.assignments).toEqual(completeAssignments().map(day => ({ ...day, locked: false })));
    } else await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });

  it("accepts all eleven active objectives including Sunday and closing coverage without losing assignments", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    expectViableWorkerResult(fixture());
    const objectives = [
      "COVERAGE",
      "SUNDAY_COVERAGE",
      "CLOSING_COVERAGE",
      "SUNDAY_BALANCE",
      "SATURDAY_BALANCE",
      "REST_DISTRIBUTION",
      "REST_ROTATION",
      "PEOPLE_CHANGED",
      "STABILITY",
      "PREFERENCES",
      "TIE_BREAK",
    ];
    const optimization = {
      budgetSeconds: 12,
      unattemptedObjectives: [],
      phases: objectives.map(objective => ({
        objective,
        status: "FEASIBLE",
        wallTimeSeconds: 0.1,
        budgetSeconds: 0.2,
        initialValue: 500,
        incumbentValue: 400,
        searchScope: "GLOBAL",
      })),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          status: "FEASIBLE",
          assignments: completeAssignments(),
          message: "Pronto",
          wallTimeSeconds: 2,
          optimization,
        }),
      ),
    );
    const result = await solveEscala(fixture());
    expect(result.optimization).toEqual(optimization);
    expect(result.assignments).toEqual(completeAssignments().map(day => ({ ...day, locked: false })));
    expect(result.optimization?.phases[1].objective).toBe("SUNDAY_COVERAGE");
  });

  it("accepts the maximum assignment count with Unicode IDs without narrowing the data contract", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const data = fixture();
    data.endDate = "2026-12-13";
    data.shifts[0].id = "字".repeat(100);
    data.employees = Array.from({ length: 250 }, (_, index) => ({
      ...data.employees[0],
      id: "漢".repeat(97) + String(index).padStart(3, "0"),
      registration: String(index + 1).padStart(6, "0"),
      shiftIds: [data.shifts[0].id],
    }));
    const assignments = data.employees.flatMap(person =>
      Array.from({ length: 42 }, (_, day) => ({
        employeeId: person.id,
        date: new Date(Date.UTC(2026, 10, 2 + day)).toISOString().slice(0, 10),
        ...(day % 7 < 5 ? { kind: "WORK", shiftId: data.shifts[0].id } : { kind: "OFF" }),
      })),
    );
    const body = JSON.stringify({ status: "FEASIBLE", assignments, message: "Pronto", wallTimeSeconds: 12 });
    expect(Buffer.byteLength(body)).toBeGreaterThan(4 * 1024 * 1024);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { headers: { "content-type": "application/json" } })),
    );
    expect((await solveEscala(data)).assignments).toHaveLength(10500);
  });

  it("rejects an insecure secret file before making an internal request", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubEnv("ESCALAS_SOLVER_SECRET_FILE", join(secretDirectory, "missing"));
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_AUTH_FAILED" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cancels independently when the signal aborts while consuming the result body", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const controller = new AbortController();
    const fetch = vi.fn(async (url: URL) => {
      if (url.pathname === "/cancel") return Response.json({ state: "CANCELLED" });
      return new Response(
        new ReadableStream({
          start(stream) {
            controller.abort();
            stream.error(new DOMException("Aborted", "AbortError"));
          },
        }),
      );
    });
    vi.stubGlobal("fetch", fetch);
    await expect(solveEscala(fixture(), { signal: controller.signal })).rejects.toMatchObject({ code: "SOLVER_CANCELLED" });
    expect(fetch.mock.calls.some(([url]) => url.pathname === "/cancel")).toBe(true);
  });

  it("authenticates internal requests and identifies the exact operation", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const fetch = vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Pronto", wallTimeSeconds: 1 }));
    vi.stubGlobal("fetch", fetch);
    await solveEscala(fixture());
    expect(fetch.mock.calls[0]).toBeDefined();
    const init = (fetch.mock.calls as unknown[][])[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${"s".repeat(64)}`);
    expect(headers.get("X-Request-ID")).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.get("X-Cancel-Token")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("never starts an already cancelled calculation", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const fetch = vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Pronto", wallTimeSeconds: 1 }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    controller.abort();
    await expect(solveEscala(fixture(), { signal: controller.signal })).rejects.toMatchObject({ code: "SOLVER_CANCELLED" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects a pending excessive meal interval instead of reusing it as a successful calculated roster", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.simulation = true;
    input.assignments = completeAssignments();
    input.shifts[0].segments[1].end = 900;
    input.shifts[0].segments[2].start = 900;
    input.shifts[0].segments[2].end = 1164;
    const validation = validateEscala(input);
    expect(validation.valid).toBe(true);
    expect(validation.readyToPublish).toBe(false);
    expect(validation.issues).toContainEqual(expect.objectContaining({ code: "MEAL_INTERVAL_EXCESSIVE", severity: "PENDING" }));
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "OPTIMAL", assignments: input.assignments, message: "Unresolved meal", wallTimeSeconds: 1 })),
    );
    try {
      await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_RULES_INVALID" });
    } finally {
      refine.mockRestore();
    }
  });

  function fixedClockFixture(mode: "DAYS_AND_HOURS" | "REST_ONLY") {
    const input = fixture();
    input.generationMode = mode;
    input.shifts = [
      { ...input.shifts[0], id: "early" },
      {
        id: "late",
        name: "Tarde",
        segments: [
          { start: 600, end: 840, kind: "WORK" },
          { start: 840, end: 900, kind: "BREAK" },
          { start: 900, end: 1164, kind: "WORK" },
        ],
      },
    ];
    input.employees[0].shiftIds = ["early", "late"];
    input.employees[0].fixedImportedShiftId = "early";
    return input;
  }
  it.each(["DAYS_AND_HOURS", "REST_ONLY"] as const)("rejects a final non-fixed clock with both options registered in %s", async mode => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixedClockFixture(mode);
    const assignments = completeAssignments().map(day => (day.kind === "WORK" ? { ...day, shiftId: "late" } : day));
    expect(validateEscala({ ...input, assignments }).valid).toBe(true);
    expect(matchesRestOnlyReferences(input, assignments)).toBe(false);
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "OPTIMAL", assignments, message: "Wrong current clock", wallTimeSeconds: 1 })),
    );
    try {
      await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
    } finally {
      refine.mockRestore();
    }
  });
  it.each(["DAYS_AND_HOURS", "REST_ONLY"] as const)("preserves a dated manual clock and an existing locked exception in %s", async mode => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    let input = fixedClockFixture(mode);
    input.shifts.push({ ...structuredClone(input.shifts[1]), id: "locked-clock" });
    input.employees[0].shiftIds.push("locked-clock");
    input.employees[0].sourceSchedule = {
      report: "FPRE136",
      code: "X",
      description: "Original",
      weekday: "08:00-12:00 / 13:00-17:24",
      saturday: "08:00-12:00",
    };
    input.employees[0] = withManualShiftOverride(input.employees[0], {
      catalogCode: 1500,
      shiftId: "late",
      markings: ["10:00", "14:00", "15:00", "19:24"],
      effectiveFrom: "2026-11-03",
      effectiveUntil: "2026-11-03",
    });
    input = materializeManualShiftOverrides(input);
    input.employees[0].fixedImportedShiftId = "early";
    input.assignments = completeAssignments().map(day =>
      day.kind !== "WORK"
        ? day
        : {
            ...day,
            shiftId: day.date === "2026-11-03" ? "late" : day.date === "2026-11-05" ? "locked-clock" : "early",
            ...(day.date === "2026-11-05" ? { locked: true } : {}),
          },
    );
    expect(validateEscala(input).valid).toBe(true);
    expect(matchesRestOnlyReferences(input, input.assignments)).toBe(true);
    const before = structuredClone(input),
      refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: input.assignments, message: "Explicit exceptions", wallTimeSeconds: 1 })),
    );
    try {
      const result = await solveEscala(input);
      expect(result.assignments).toEqual(input.assignments);
      expect(result.assignments.find(day => day.date === "2026-11-05")).toMatchObject({ kind: "WORK", shiftId: "locked-clock", locked: true });
      expect(input).toEqual(before);
    } finally {
      refine.mockRestore();
    }
  });
  it.each(["DAYS_AND_HOURS", "REST_ONLY"] as const)("preserves explicit mixed 42h clocks and their authorized long interval in %s", async mode => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.generationMode = mode;
    input.simulation = true;
    input.mixed42Sectors = ["Loja"];
    input.shifts = [
      {
        id: "short",
        name: "8h",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1020, kind: "WORK" },
        ],
      },
      {
        id: "long",
        name: "9h misto",
        segments: [
          { start: 420, end: 690, kind: "WORK" },
          { start: 690, end: 870, kind: "BREAK" },
          { start: 870, end: 1140, kind: "WORK" },
        ],
      },
    ];
    input.employees[0].shiftIds = ["short", "long"];
    input.assignments = completeAssignments().map(day =>
      day.kind === "WORK" ? { ...day, shiftId: ["2026-11-03", "2026-11-06"].includes(day.date) ? "long" : "short" } : day,
    );
    const validation = validateEscala(input);
    expect(validation.valid).toBe(true);
    expect(validation.summaries[0].workedMinutes).toBe(2520);
    expect(validation.issues.some(issue => issue.code === "MEAL_INTERVAL_EXCESSIVE")).toBe(false);
    expect(matchesRestOnlyReferences(input, input.assignments)).toBe(true);
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: input.assignments, message: "Explicit mixed", wallTimeSeconds: 1 })),
    );
    try {
      expect((await solveEscala(input)).assignments).toEqual(input.assignments);
    } finally {
      refine.mockRestore();
    }
  });

  it("honors the shared precomputed operational verdict at the independent final boundary", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    expectViableWorkerResult(input);
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    const verdict = vi.spyOn(rosterQuality, "isOperationallyReusable").mockReturnValue(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Candidate", wallTimeSeconds: 1 })),
    );
    try {
      await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_RULES_INVALID" });
      expect(verdict).toHaveBeenCalledTimes(1);
      expect(verdict).toHaveBeenCalledWith(expect.objectContaining({ valid: true, summaries: [expect.objectContaining({ workedMinutes: 2520 })] }));
    } finally {
      verdict.mockRestore();
      refine.mockRestore();
    }
  });

  it("accepts a successful response and sends only validated inputs", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    expectViableWorkerResult(fixture());
    const fetch = vi.fn(async (_url: URL, _init?: RequestInit) =>
      Response.json({ status: "OPTIMAL", assignments: completeAssignments(), message: "Concluído", wallTimeSeconds: 0.1 }),
    );
    vi.stubGlobal("fetch", fetch);
    expect((await solveEscala(fixture())).status).toBe("OPTIMAL");
    expect(fetch).toHaveBeenCalledWith(new URL("http://escalas-solver:8080/solve"), expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual({ input: { ...fixture(), storeClosingMinutes: 1200 } });
  });
  it.each(
    ["NO_TIME", "DEADLINE", "INCOMPLETE", "EMPTY", "INVALID", "COMPLETE_DECISIONS", "FAILED", undefined].flatMap(decisionHintStatus =>
      ["FEASIBLE", "UNKNOWN"].map(status => ({ decisionHintStatus, status })),
    ),
  )("accepts decision hint status=$decisionHintStatus with phase $status through the real parser", async ({ decisionHintStatus, status }) => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    expectViableWorkerResult(input);
    const phase = {
      objective: "COVERAGE",
      status,
      wallTimeSeconds: 0.8,
      budgetSeconds: 1,
      initialValue: 1200,
      incumbentValue: 1200,
      ...(decisionHintStatus === undefined ? {} : { decisionHintStatus }),
    };
    const optimization = { budgetSeconds: 12, phases: [phase] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Synthetic candidate", wallTimeSeconds: 1, optimization }),
      ),
    );
    const result = await solveEscala(input);
    expect(result.status).toBe("FEASIBLE");
    expect(result.assignments).toEqual(completeAssignments().map(day => ({ ...day, locked: false })));
    expect(result.optimization).toEqual(optimization);
    if (decisionHintStatus === undefined) expect(result.optimization?.phases[0]).not.toHaveProperty("decisionHintStatus");
    else expect(result.optimization?.phases[0].decisionHintStatus).toBe(decisionHintStatus);
  });
  it.each(["UNSUPPORTED", "failed", null, 42, true, [], {}].map(decisionHintStatus => ({ decisionHintStatus })))(
    "rejects invalid decision hint status=$decisionHintStatus through the real parser",
    async ({ decisionHintStatus }) => {
      vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            status: "FEASIBLE",
            assignments: completeAssignments(),
            message: "Synthetic candidate",
            wallTimeSeconds: 1,
            optimization: {
              budgetSeconds: 12,
              phases: [{ objective: "COVERAGE", status: "UNKNOWN", wallTimeSeconds: 0.8, budgetSeconds: 1, incumbentValue: 1200, decisionHintStatus }],
            },
          }),
        ),
      );
      await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
    },
  );
  it("rejects another unknown property alongside a valid decision hint status", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          status: "FEASIBLE",
          assignments: completeAssignments(),
          message: "Synthetic candidate",
          wallTimeSeconds: 1,
          optimization: {
            budgetSeconds: 12,
            phases: [
              {
                objective: "COVERAGE",
                status: "UNKNOWN",
                wallTimeSeconds: 0.8,
                budgetSeconds: 1,
                incumbentValue: 1200,
                decisionHintStatus: "COMPLETE_DECISIONS",
                unknownHintMetric: 1,
              },
            ],
          },
        }),
      ),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });
  it("omits decision hint telemetry when the real client retains another verified roster", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const input = fixture();
    input.employees = ["a", "b"].map(id => ({ ...input.employees[0], id, registration: id, name: "Synthetic", role: id === "a" ? "Fiscal" : "Zelador" }));
    input.assignments = input.employees.flatMap(person =>
      Array.from({ length: 7 }, (_, day) => {
        const off = (person.id === "a" ? [1, 6] : [2, 6]).includes(day);
        return { employeeId: person.id, date: `2026-11-0${day + 2}`, kind: off ? ("OFF" as const) : ("WORK" as const), ...(!off ? { shiftId: "day" } : {}) };
      }),
    );
    input.demands = [
      { id: "fiscal", date: "2026-11-03", sector: "Loja", role: "Fiscal", start: 480, end: 720, minimum: 2, estimated: true },
      { id: "zelador", date: "2026-11-03", sector: "Loja", role: "Zelador", start: 480, end: 540, minimum: 1, estimated: true },
    ];
    const changed = input.assignments.map((day): EscalaInput["assignments"][number] => {
      if (day.date === "2026-11-03")
        return day.employeeId === "a" ? { ...day, kind: "WORK", shiftId: "day" } : { employeeId: day.employeeId, date: day.date, kind: "OFF" };
      if (day.date === "2026-11-04")
        return day.employeeId === "b" ? { ...day, kind: "WORK", shiftId: "day" } : { employeeId: day.employeeId, date: day.date, kind: "OFF" };
      return day;
    });
    expect(validateEscala(input).valid).toBe(true);
    expect(validateEscala({ ...input, assignments: changed }).valid).toBe(true);
    const refine = vi.spyOn(rosterRefinement, "refineRoster").mockImplementation(value => value);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          status: "FEASIBLE",
          assignments: changed,
          message: "Discarded candidate",
          wallTimeSeconds: 1,
          optimization: {
            budgetSeconds: 12,
            phases: [
              {
                objective: "COVERAGE",
                status: "FEASIBLE",
                wallTimeSeconds: 0.8,
                budgetSeconds: 1,
                incumbentValue: 300,
                decisionHintStatus: "COMPLETE_DECISIONS",
              },
            ],
          },
        }),
      ),
    );
    try {
      const result = await solveEscala(input);
      expect(result.assignments).toEqual(input.assignments);
      expect(result.restQuality?.search).toMatchObject({ retainedReference: true, retentionReason: "ROLE_TIME_COVERAGE" });
      expect(result).not.toHaveProperty("optimization");
    } finally {
      refine.mockRestore();
    }
  });
  it.each(["FEASIBLE", "UNKNOWN"].flatMap(status => [undefined, 0, 0.24, 60].map(preparationSeconds => ({ status, preparationSeconds }))))(
    "accepts optional phase preparationSeconds=$preparationSeconds with $status through the real result parser",
    async ({ status, preparationSeconds }) => {
      vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
      const input = fixture();
      expectViableWorkerResult(input);
      const optimization = {
        budgetSeconds: 12,
        phases: [
          {
            objective: "SUNDAY_COVERAGE",
            status,
            wallTimeSeconds: 0.8,
            budgetSeconds: 0.8,
            initialValue: 1200,
            incumbentValue: 1200,
            searchScope: "SELECTED_PEOPLE",
            movablePeople: 2,
            workers: 1,
            linearizationLevel: 0,
            symmetryLevel: 0,
            ...(preparationSeconds === undefined ? {} : { preparationSeconds }),
          },
          { objective: "SUNDAY_BALANCE", status: "OPTIMAL", wallTimeSeconds: 0, budgetSeconds: 0, initialValue: 0, incumbentValue: 0, bestBound: 0 },
        ],
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Proposta", wallTimeSeconds: 1.5, optimization })),
      );
      const result = await solveEscala(input);
      expect(result.status).toBe("FEASIBLE");
      expect(result.assignments).toEqual(completeAssignments().map(day => ({ ...day, locked: false })));
      expect(result.optimization).toEqual(optimization);
      expect(result.optimization?.phases[0].preparationSeconds).toBe(preparationSeconds);
      expect(result.optimization?.phases[0]).not.toHaveProperty("bestBound");
      expect(result.optimization?.phases[1]).not.toHaveProperty("preparationSeconds");
    },
  );
  it.each([-0.001, 60.001, null, "0.24"])("rejects invalid phase preparationSeconds=%s through the real result parser", async preparationSeconds => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          status: "FEASIBLE",
          assignments: completeAssignments(),
          message: "Proposta",
          wallTimeSeconds: 1.5,
          optimization: {
            budgetSeconds: 12,
            phases: [{ objective: "SUNDAY_COVERAGE", status: "UNKNOWN", wallTimeSeconds: 0.8, budgetSeconds: 0.8, incumbentValue: 1200, preparationSeconds }],
          },
        }),
      ),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });
  it.each(["1e400", "-1e400"])("rejects non-finite phase preparationSeconds encoded as %s in JSON", async numericToken => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const body = JSON.stringify({
      status: "FEASIBLE",
      assignments: completeAssignments(),
      message: "Proposta",
      wallTimeSeconds: 1.5,
      optimization: {
        budgetSeconds: 12,
        phases: [
          { objective: "SUNDAY_COVERAGE", status: "UNKNOWN", wallTimeSeconds: 0.8, budgetSeconds: 0.8, incumbentValue: 1200, preparationSeconds: "NON_FINITE" },
        ],
      },
    }).replace('"NON_FINITE"', numericToken);
    expect(Number.isFinite(JSON.parse(body).optimization.phases[0].preparationSeconds)).toBe(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { headers: { "content-type": "application/json" } })),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });
  it("keeps rejecting unknown phase properties alongside valid preparation telemetry", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          status: "FEASIBLE",
          assignments: completeAssignments(),
          message: "Proposta",
          wallTimeSeconds: 1.5,
          optimization: {
            budgetSeconds: 12,
            phases: [
              {
                objective: "SUNDAY_COVERAGE",
                status: "UNKNOWN",
                wallTimeSeconds: 0.8,
                budgetSeconds: 0.8,
                incumbentValue: 1200,
                preparationSeconds: 0.24,
                unexpectedTelemetry: true,
              },
            ],
          },
        }),
      ),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });
  it("preserves bounded numeric phase diagnostics on a real-shaped success response", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    expectViableWorkerResult(fixture());
    const optimization = {
      budgetSeconds: 12,
      phases: [
        { objective: "COVERAGE", status: "UNKNOWN", wallTimeSeconds: 6, budgetSeconds: 6, incumbentValue: 1200 },
        { objective: "PREFERENCES", status: "OPTIMAL", wallTimeSeconds: 0.1, budgetSeconds: 0.2, incumbentValue: -2, bestBound: -2 },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: completeAssignments(), message: "Proposta", wallTimeSeconds: 6.5, optimization })),
    );
    expect((await solveEscala(fixture())).optimization).toEqual(optimization);
    optimization.phases[0].incumbentValue = Number.POSITIVE_INFINITY;
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });
  it.each(["Repositor", "AUX. DE SERVIÇOS EM SUPER"])("retains only protected records of a disabled %s", async role => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const data = fixture();
    data.employees.push({ ...data.employees[0], id: "learner", registration: "02", role, planningEnabled: false });
    const absence = { employeeId: "learner", date: "2026-11-02", kind: "ABSENCE" as const };
    const locked = { employeeId: "learner", date: "2026-11-03", kind: "WORK" as const, shiftId: "day", locked: true };
    data.assignments.push(absence, locked);
    const assignments = [...completeAssignments(), absence, locked];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments, message: "Pronto", wallTimeSeconds: 1 })),
    );
    expect((await solveEscala(data)).assignments).toEqual([...completeAssignments().map(day => ({ ...day, locked: false })), absence, locked]);
    assignments.push({ employeeId: "learner", date: "2026-11-04", kind: "OFF" });
    await expect(solveEscala(data)).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });
  it("preserves unavailability and busy as separate conditions", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 429 })),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_BUSY" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network");
      }),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_UNAVAILABLE" });
  });
  it("rejects forged employee references in a nominal success", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ status: "FEASIBLE", assignments: [{ employeeId: "other", date: "2026-11-02", kind: "OFF" }], message: "Pronto", wallTimeSeconds: 1 }),
      ),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_INVALID_RESPONSE" });
  });
  it("does not call the processor for an invalid model", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(solveEscala({ ...fixture(), endDate: "2026-11-99" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects a structurally complete all-OFF response with missing weekly work", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const assignments = completeAssignments().map(({ employeeId, date }) => ({ employeeId, date, kind: "OFF" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments, message: "Invalid claim", wallTimeSeconds: 1 })),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_RULES_INVALID" });
  });
  it("rejects a success with missing active dates instead of replacing the roster", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments: [], message: "Pronto", wallTimeSeconds: 12 })),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_RESPONSE_INCOMPLETE" });
  });
  it.each([0, 1])("rejects a complete result that invented an absence (day %s)", async index => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    const assignments = completeAssignments().map((day, position) =>
      position === index ? { employeeId: day.employeeId, date: day.date, kind: "ABSENCE" as const } : day,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "FEASIBLE", assignments, message: "Pronto", wallTimeSeconds: 1 })),
    );
    await expect(solveEscala(fixture())).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
  });
  it("rejects a complete result that removed an absence", async () => {
    vi.stubEnv("ESCALAS_SOLVER_URL", "http://escalas-solver:8080");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ status: "OPTIMAL", assignments: completeAssignments(), message: "Pronto", wallTimeSeconds: 1 })),
    );
    const input = fixture();
    input.assignments = [{ employeeId: "p1", date: "2026-11-02", kind: "ABSENCE" }];
    await expect(solveEscala(input)).rejects.toMatchObject({ code: "SOLVER_PROTECTED_RECORD_CHANGED" });
  });
});
