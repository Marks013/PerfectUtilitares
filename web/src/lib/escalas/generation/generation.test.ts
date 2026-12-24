import { vi, describe, expect, it, beforeEach } from "vitest";
import { addDays, dateRange, monthBounds } from "../dates";
import { matchesRestOnlyReferences, prepareGeneration } from "./generation";
import { assertGenerationRosterReady } from "./generation-readiness";
import { prepareRoster } from "./preparation";
import { escalaInputSchema } from "../schema";
import { isMixed42LongShift } from "../validation/labor-rules";
import { generationScenarioBasis, matchesHoursOnlyAssignments } from "../hours/hours-reference";
import { manualCatalogShift, withManualShiftOverride } from "../shift-catalog/manual-override";
import { validateEscala } from "../validation/validation";
import type { EscalaInput } from "../types";
import { adaptCompatibleSchedules } from "../roster/schedule-adaptation";

function input(): EscalaInput {
  return {
    schemaVersion: 1,
    branchCode: "08",
    branchName: "Filial de teste",
    startDate: "2026-10-26",
    endDate: "2026-11-01",
    defaultWeeklyHours: 42,
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "",
      validFrom: "2026-01-01",
      validUntil: "2028-12-31",
      reviewed: false,
      reviewedBy: "",
      weeklyLimit: 44,
      dailyLimitMinutes: 600,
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
        id: "p1",
        registration: "0001",
        name: "Pessoa de teste",
        sector: "Setor",
        role: "Cargo",
        weeklyHours: 42,
        shiftIds: ["source"],
        activeFrom: "",
        planningEnabled: true,
        scheduleMode: "TIMED",
        sourceSchedule: { report: "FPRE136", code: "0026", description: "Referência", weekday: "07:00-11:00 / 13:00-16:20", saturday: "07:00-11:00" },
        offMode: "MIXED",
        fixedOffDays: [2],
        offPattern: "PREFER_CONSECUTIVE",
        maxConsecutiveSundays: 2,
        sundayRestRule: "COMMERCE",
        preferredOffDays: [3],
        historyKnown: false,
        history: [],
      },
    ],
    shifts: [
      {
        id: "source",
        name: "Referência original",
        segments: [
          { start: 420, end: 660, kind: "WORK" },
          { start: 660, end: 780, kind: "BREAK" },
          { start: 780, end: 980, kind: "WORK" },
        ],
      },
    ],
    demands: [],
    assignments: [],
  };
}

const minutes = (value: EscalaInput, id: string) =>
  value.shifts.find(shift => shift.id === id)?.segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);

function official42(): EscalaInput {
  const raw = input(),
    person = raw.employees[0];
  raw.policy.compensationAuthorized = true;
  person.sourceSchedule = {
    report: "FPRE136",
    code: "0042",
    description: "Horário de 42 horas",
    weekday: "08:00-12:00 / 14:00-18:24",
    saturday: "00:00-00:00 / 00:00-00:00",
  };
  person.weeklyHoursMode = "BRANCH";
  return raw;
}

const officialFpre136EmployeeIds = ["p1"] as const;
const officialWorkforce = { officialFpre136EmployeeIds };

// These cases exercise the optional coverage advisories, which production keeps off by default.
vi.stubEnv("NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES", "1");

describe("horário oficial do FPRE136 com a mesma jornada escolhida", () => {
  it.each(["DAYS_AND_HOURS", "REST_ONLY"] as const)("mantém geometria, proteção e modo %s", mode => {
    const raw = official42(),
      person = raw.employees[0];
    raw.generationMode = mode;
    const saved = { employeeId: person.id, date: "2026-10-27", kind: "WORK" as const, shiftId: "source", locked: true };
    raw.assignments = [saved];
    const before = structuredClone(raw);
    const { input: prepared } = prepareGeneration(raw, officialWorkforce);
    const fixed = prepared.employees[0].fixedImportedShiftId;
    expect(prepared.generationMode).toBe(mode);
    expect(prepared.shifts.find(shift => shift.id === fixed)?.segments).toEqual([
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 840, kind: "BREAK" },
      { start: 840, end: 1104, kind: "WORK" },
    ]);
    expect(prepared.assignments).toEqual([saved]);
    expect(matchesRestOnlyReferences(prepared, [saved, { ...saved, date: "2026-10-29", locked: false }], undefined, officialFpre136EmployeeIds)).toBe(false);
    expect(
      matchesRestOnlyReferences(prepared, [saved, { ...saved, date: "2026-10-29", shiftId: fixed, locked: false }], undefined, officialFpre136EmployeeIds),
    ).toBe(true);
    expect(raw).toEqual(before);
  });

  it.each([
    ["01", "Matriz"],
    ["10", "Atacado"],
  ])("preserva as marcações oficiais e a folga individual sem impor fim de semana na filial %s", (branchCode, branchName) => {
    const raw = { ...official42(), branchCode, branchName };
    raw.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    const before = structuredClone(raw);
    const prepared = prepareGeneration(raw, officialWorkforce).input;
    const fixed = prepared.employees[0].fixedImportedShiftId;
    expect(prepared.shifts.find(shift => shift.id === fixed)?.segments).toEqual([
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 840, kind: "BREAK" },
      { start: 840, end: 1104, kind: "WORK" },
    ]);
    expect(prepared.employees[0]).toMatchObject({ offMode: "MIXED", fixedOffDays: [2] });
    expect(raw).toEqual(before);
  });

  it("bloqueia Só horários na reserva e na preparação quando a base inteira coincide", () => {
    const raw = { ...official42(), generationMode: "HOURS_ONLY" as const };
    const error = expect.objectContaining({ code: "ESCALA_IMPORTED_CLOCKS_ACTIVE" });
    expect(() => assertGenerationRosterReady(raw, officialFpre136EmployeeIds)).toThrow(error);
    expect(() => prepareGeneration(raw, officialWorkforce)).toThrow(error);
  });

  it("permite Só horários quando a equipe tem cadastro local legado com as mesmas 42 horas", () => {
    const raw = { ...official42(), generationMode: "HOURS_ONLY" as const };
    raw.employees.push({ ...raw.employees[0], id: "p2", registration: "0002" });
    expect(() => assertGenerationRosterReady(raw, officialFpre136EmployeeIds)).not.toThrow();
    expect(() => prepareGeneration(raw, officialWorkforce)).not.toThrow();
    expect(() => assertGenerationRosterReady(raw, ["p1", "p2"])).toThrow(expect.objectContaining({ code: "ESCALA_IMPORTED_CLOCKS_ACTIVE" }));
  });

  it.each(["DAYS_AND_HOURS", "REST_ONLY"] as const)("prioriza o horário padrão escolhido na base global em %s", mode => {
    const raw = official42(),
      person = raw.employees[0];
    raw.generationMode = mode;
    const selected = manualCatalogShift({
      shiftId: "global-clock-9h",
      markings: ["09:00", "13:00", "14:00", "18:24"],
      catalogCode: 1500,
      effectiveFrom: raw.startDate,
      effectiveUntil: raw.endDate,
    });
    raw.shifts.push(selected);
    person.shiftIds = person.originalShiftIds = [selected.id];
    person.fixedImportedShiftId = selected.id;
    const date = "2026-10-29";
    const manual = {
      shiftId: "catalog-1501",
      markings: ["08:15", "12:15", "14:15", "18:39"] as const,
      catalogCode: 1501,
      effectiveFrom: date,
      effectiveUntil: date,
    };
    raw.employees[0] = withManualShiftOverride(person, manual);
    const saved = { employeeId: person.id, date, kind: "WORK" as const, shiftId: manual.shiftId, locked: false };
    raw.assignments = [saved];

    const prepared = prepareGeneration(raw, officialWorkforce).input;
    expect(prepared.employees[0]).toMatchObject({
      fixedImportedShiftId: selected.id,
      sourceSchedule: person.sourceSchedule,
      shiftIds: [selected.id, manual.shiftId],
      manualShiftByDate: { [date]: manual.shiftId },
    });
    expect(prepared.shifts.find(shift => shift.id === selected.id)).toEqual(selected);
    expect(prepared.assignments).toEqual([saved]);
  });

  it("respeita a escolha manual só na data definida", () => {
    const raw = official42(),
      person = raw.employees[0];
    const date = "2026-10-29";
    const choice = {
      shiftId: "catalog-1501",
      markings: ["08:15", "12:15", "14:15", "18:39"] as const,
      catalogCode: 1501,
      effectiveFrom: date,
      effectiveUntil: date,
    };
    raw.employees[0] = withManualShiftOverride(person, choice);
    raw.shifts.push(manualCatalogShift(choice));
    const existing = { employeeId: person.id, date, kind: "WORK" as const, shiftId: choice.shiftId, locked: false };
    raw.assignments = [existing];
    const prepared = prepareGeneration(raw, officialWorkforce).input;
    const fixed = prepared.employees[0].fixedImportedShiftId;
    expect(prepared.assignments).toContainEqual(existing);
    expect(matchesRestOnlyReferences(prepared, [existing, { ...existing, date: "2026-10-30", shiftId: fixed }], undefined, officialFpre136EmployeeIds)).toBe(
      true,
    );
    expect(matchesRestOnlyReferences(prepared, [existing, { ...existing, date: "2026-10-30" }], undefined, officialFpre136EmployeeIds)).toBe(false);
  });

  it("mantém as marcações oficiais na base mista e adapta só a jornada divergente", () => {
    const raw = { ...official42(), generationMode: "HOURS_ONLY" as const };
    raw.employees.push({ ...input().employees[0], id: "p2", registration: "0002", weeklyHoursMode: "BRANCH" });
    expect(() => assertGenerationRosterReady(raw, officialFpre136EmployeeIds)).not.toThrow();
    const prepared = prepareGeneration(raw, officialWorkforce).input;
    const [official, other] = prepared.employees;
    expect(prepared.shifts.find(shift => shift.id === official.fixedImportedShiftId)?.segments.at(-1)?.end).toBe(1104);
    expect(other.shiftIds.every(id => minutes(prepared, id) === 504)).toBe(true);
    expect(other.shiftIds).not.toContain(official.fixedImportedShiftId);
    const bulk = adaptCompatibleSchedules(raw, "PRESERVE_START", officialFpre136EmployeeIds);
    expect(bulk.input.employees[0]).toBe(raw.employees[0]);
    expect(bulk.input.employees[1].shiftIds).not.toEqual(raw.employees[1].shiftIds);
  });

  it("aceita nomes e IDs diferentes para as mesmas marcações na base mista", () => {
    const raw = { ...official42(), generationMode: "HOURS_ONLY" as const };
    raw.employees.push({ ...input().employees[0], id: "p2", registration: "0002", weeklyHoursMode: "BRANCH" });
    const clock = manualCatalogShift({
      shiftId: "official",
      markings: ["08:00", "12:00", "14:00", "18:24"],
      catalogCode: 1500,
      effectiveFrom: raw.startDate,
      effectiveUntil: raw.endDate,
    });
    raw.shifts.push(clock, { ...clock, id: "alias", name: "Código alternativo" });
    raw.employees[0].shiftIds = ["official", "alias", "source"];
    raw.assignments = [{ employeeId: "p1", date: "2026-10-29", kind: "WORK", shiftId: "alias", locked: false }];
    const prepared = prepareGeneration(raw, officialWorkforce).input;
    expect(prepared.employees[0].fixedImportedShiftId).toBe("official");
    expect(prepared.assignments).toEqual(raw.assignments);
    expect(matchesRestOnlyReferences(prepared, prepared.assignments, undefined, officialFpre136EmployeeIds)).toBe(true);
    expect(matchesHoursOnlyAssignments(raw, prepared, officialWorkforce)).toBe(true);
    const changed = [{ ...prepared.assignments[0], shiftId: "source" }];
    expect(matchesRestOnlyReferences(prepared, changed, undefined, officialFpre136EmployeeIds)).toBe(false);
    expect(matchesHoursOnlyAssignments(raw, { ...prepared, assignments: changed }, officialWorkforce)).toBe(false);
  });

  it("preserva horário diferente sem flag para operador e identifica o conflito editável para administração", () => {
    const raw = { ...official42(), generationMode: "HOURS_ONLY" as const };
    raw.employees.push({ ...input().employees[0], id: "p2", registration: "0002", weeklyHoursMode: "BRANCH" });
    const work = { employeeId: "p1", date: "2026-10-29", kind: "WORK" as const, shiftId: "source" };
    raw.assignments = [work];
    const conflict = expect.objectContaining({ code: "ESCALA_IMPORTED_CLOCK_CONFLICT" });
    const prepared = prepareGeneration(raw, { ...officialWorkforce, preserveImplicitLocks: true }).input;
    expect(prepared.assignments).toEqual([work]);
    expect(prepared.employees[0].shiftIds).toContain(work.shiftId);
    expect(() => prepareGeneration(raw, officialWorkforce)).toThrow(conflict);
    raw.assignments = [{ ...work, locked: false }];
    expect(() => prepareGeneration(raw, { ...officialWorkforce, preserveImplicitLocks: true })).toThrow(conflict);
  });

  it("abre lugar para o horário oficial entre doze opções e preserva os horários usados em dias protegidos", () => {
    const raw = { ...official42(), generationMode: "DAYS_AND_HOURS" as const },
      person = raw.employees[0];
    const old = raw.shifts[0];
    const alternatives = Array.from({ length: 12 }, (_, index) => ({ ...old, id: `old-${index}` }));
    raw.shifts.push(...alternatives);
    person.shiftIds = alternatives.map(shift => shift.id);
    person.originalShiftIds = [old.id];
    person.history = [{ employeeId: person.id, date: "2026-10-24", kind: "WORK", shiftId: old.id }];
    const protectedDay = { employeeId: person.id, date: "2026-10-29", kind: "WORK" as const, shiftId: "old-11", locked: true };
    raw.assignments = [protectedDay];
    const prepared = prepareGeneration(raw, officialWorkforce).input,
      next = prepared.employees[0];
    expect(next.fixedImportedShiftId).toBeTruthy();
    expect(next.shiftIds).toHaveLength(12);
    expect(next.shiftIds).toContain(next.fixedImportedShiftId);
    expect(next.shiftIds).toContain(protectedDay.shiftId);
    expect(next.shiftIds).not.toContain("old-10");
    expect(next.originalShiftIds).toEqual([old.id]);
    expect(next.history).toEqual(person.history);
    expect(prepared.shifts).toContainEqual(old);
    expect(prepared.assignments).toEqual([protectedDay]);
  });

  it("adapta as 42h oficiais com sábado pago apenas no modo que permite mudar horários", () => {
    const raw = official42();
    const source = {
      report: "FPRE136" as const,
      code: "0042",
      description: "Horário de 42 horas com sábado",
      weekday: "07:00-11:00 / 13:00-16:30",
      saturday: "07:00-11:30 / 00:00-00:00",
    };
    raw.employees[0].sourceSchedule = { ...source };
    const { input: proposed } = prepareGeneration({ ...raw, generationMode: "DAYS_AND_HOURS" }, officialWorkforce);
    expect(proposed.employees[0].sourceSchedule).toEqual(source);
    expect(proposed.employees[0].shiftIds.length).toBeGreaterThan(0);
  });
  it.each(["8h e 9h", "fechamento"] as const)("orienta conferência sem adaptar a base no conflito com %s", scenario => {
    const raw = official42();
    if (scenario === "8h e 9h") raw.mixed42Sectors = [raw.employees[0].sector];
    if (scenario === "fechamento") raw.storeClosingMinutes = 1080;
    expect(() => prepareGeneration(raw, officialWorkforce)).toThrow(expect.objectContaining({ code: "ESCALA_IMPORTED_CLOCK_CONFLICT" }));
  });
});

function automaticClockId(segments: EscalaInput["shifts"][number]["segments"], prefix = "prep"): string {
  let hash = 2166136261;
  for (const character of JSON.stringify(segments)) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return `${prefix}-${(hash >>> 0).toString(16)}`;
}

function legacyContinuousReference(hours: 40 | 42, blocks: boolean): EscalaInput {
  const value = input();
  value.generationMode = "HOURS_ONLY";
  value.defaultWeeklyHours = hours;
  value.storeClosingMinutes = 1080;
  value.policy.normativeProfile = "CUSTOM";
  value.policy.limitContinuousWorkBlocks = blocks;
  value.policy.allowShortMealSimulation = false;
  value.employees[0].weeklyHours = hours;
  value.employees[0].weeklyHoursMode = "BRANCH";
  const segments: EscalaInput["shifts"][number]["segments"] = [{ start: 420, end: 420 + hours * 12, kind: "WORK" }];
  value.shifts.push({ id: automaticClockId(segments), name: "Legacy automatic", segments });
  value.employees[0].shiftIds = [value.shifts[1].id];
  value.employees[0].originalShiftIds = ["source"];
  return value;
}

it.each(["DAYS_AND_HOURS", "REST_ONLY"] as const)("uses the branch's new default clock in %s without rewriting FPRE136 evidence", mode => {
  const raw = input();
  raw.generationMode = mode;
  const person = raw.employees[0];
  const evidence = structuredClone(person.sourceSchedule);
  const shift = {
    id: "base-global-dia",
    name: "Horário padrão da filial",
    segments: [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 840, kind: "BREAK" },
      { start: 840, end: 1104, kind: "WORK" },
    ],
  } as const;
  raw.shifts.push({ ...shift, segments: [...shift.segments] });
  person.shiftIds = person.originalShiftIds = [shift.id];
  person.fixedImportedShiftId = shift.id;
  const prepared = prepareGeneration(raw).input;
  expect(prepared.employees[0]).toMatchObject({ fixedImportedShiftId: shift.id, shiftIds: [shift.id], sourceSchedule: evidence, weeklyHours: 42 });
  expect(minutes(prepared, shift.id)).toBe(504);
});

it.each(["2027-01", "2027-02"])("never exchanges the confirmed clock for another registered option in REST_ONLY for %s", month => {
  const raw = input(),
    bounds = monthBounds(month),
    person = raw.employees[0];
  Object.assign(raw, bounds, { visibleMonth: month, planningWeekStartsOn: "SUNDAY", generationMode: "REST_ONLY", storeClosingMinutes: 1140 });
  const final = {
    id: "global-clock-definitivo",
    name: "Horário definitivo",
    segments: [
      { start: 510, end: 750, kind: "WORK" as const },
      { start: 750, end: 870, kind: "BREAK" as const },
      { start: 870, end: 1134, kind: "WORK" as const },
    ],
  };
  const earlier = { ...final, id: "historico", segments: final.segments.map(part => ({ ...part, start: part.start - 60, end: part.end - 60 })) };
  raw.shifts = [earlier, final];
  person.shiftIds = [earlier.id, final.id];
  person.originalShiftIds = [final.id];
  person.fixedImportedShiftId = final.id;
  const before = structuredClone(raw);
  const prepared = prepareGeneration(raw).input;
  expect(prepared.employees[0].fixedImportedShiftId).toBe(final.id);
  expect(() => prepareGeneration({ ...raw, storeClosingMinutes: 1080 })).toThrow(
    expect.objectContaining({ code: "ESCALA_REST_ONLY_CONFIRMED_CLOCK_CONFLICT" }),
  );
  expect(raw).toEqual(before);
});

it("preserves the explicit base clock through adaptation, saved work, and a new calculation", () => {
  const raw = input();
  raw.generationMode = "DAYS_AND_HOURS";
  raw.policy.limitContinuousWorkBlocks = true;
  raw.storeClosingMinutes = 1200;
  const person = raw.employees[0];
  const evidence = structuredClone(person.sourceSchedule);
  const configured = {
    id: "base-global-dia",
    name: "Padrão 08:00",
    segments: [
      { start: 480, end: 720, kind: "WORK" as const },
      { start: 720, end: 840, kind: "BREAK" as const },
      { start: 840, end: 1080, kind: "WORK" as const },
    ],
  };
  raw.shifts.push(configured);
  Object.assign(person, { shiftIds: [configured.id], originalShiftIds: [configured.id], fixedImportedShiftId: configured.id, weeklyHoursMode: "BRANCH" });
  const adapted = prepareGeneration(raw).input;
  const adaptedId = adapted.employees[0].fixedImportedShiftId;
  expect(adaptedId).toMatch(/^prep-/);
  expect(adapted.employees[0].originalShiftIds).toEqual([configured.id]);
  expect(minutes(adapted, adaptedId ?? "")).toBe(504);
  const saved = escalaInputSchema.parse(
    JSON.parse(
      JSON.stringify({
        ...adapted,
        needsRegeneration: false,
        assignments: dateRange(adapted.startDate, adapted.endDate)
          .filter((_, i) => i !== 2 && i !== 6)
          .map(date => ({ employeeId: person.id, date, kind: "WORK" as const, shiftId: adaptedId, locked: false })),
      }),
    ),
  );

  const again = prepareGeneration(saved).input;
  expect(again.employees[0].fixedImportedShiftId).toBe(adaptedId);
  expect(again.employees[0].originalShiftIds).toEqual([configured.id]);
  const changedRegime = prepareGeneration({ ...saved, defaultWeeklyHours: 40 }).input;
  expect(changedRegime.employees[0]).toMatchObject({ originalShiftIds: [configured.id], sourceSchedule: evidence, weeklyHours: 40 });
  const chosen = changedRegime.shifts.find(shift => shift.id === changedRegime.employees[0].fixedImportedShiftId);
  expect(chosen?.segments).toEqual(configured.segments);
  expect(minutes(changedRegime, chosen?.id ?? "")).toBe(480);
});

describe("legacy automatic meal repair and excluded-record retention", () => {
  it("does not reuse an 08:24 suggestion with only 00:30 of lunch even if the saved policy allows it", () => {
    const value = legacyContinuousReference(42, false);
    value.generationMode = "DAYS_AND_HOURS";
    value.policy.minMealMinutes = 30;
    value.storeClosingMinutes = 1200;
    const segments: EscalaInput["shifts"][number]["segments"] = [
      { start: 420, end: 654, kind: "WORK" },
      { start: 654, end: 684, kind: "BREAK" },
      { start: 684, end: 954, kind: "WORK" },
    ];
    const oldId = automaticClockId(segments, "flex");
    value.shifts[1] = { id: oldId, name: "Horário automático antigo", segments };
    value.employees[0].shiftIds = [oldId];
    value.assignments = [{ employeeId: "p1", date: value.startDate, kind: "WORK", shiftId: oldId }];

    const prepared = prepareGeneration(value).input;
    const repaired = prepared.shifts.find(shift => shift.id === prepared.assignments[0]?.shiftId);
    expect(repaired?.id).not.toBe(oldId);
    expect(repaired?.segments.find(segment => segment.kind === "BREAK")).toEqual(
      expect.objectContaining({
        start: expect.any(Number),
        end: expect.any(Number),
      }),
    );
    expect(repaired?.segments.filter(segment => segment.kind === "BREAK").map(segment => segment.end - segment.start)).toEqual([60]);
    expect(repaired && minutes(prepared, repaired.id)).toBe(504);
    expect(value.assignments[0].shiftId).toBe(oldId);
  });

  it("excludes the administrative sector without altering its staffing records or operational minimum", () => {
    const value = input();
    value.storeClosingMinutes = 1200;
    value.employees[0].role = "AFASTADOS"; // A role label never classifies an employee.
    const admin = {
      ...structuredClone(value.employees[0]),
      id: "admin",
      registration: "admin",
      sector: "  afástados  ",
      shiftIds: ["after-close"],
      planningEnabled: true,
    };
    value.employees.push(admin);
    value.shifts.push({ id: "after-close", name: "Referência administrativa", segments: [{ start: 1170, end: 1290, kind: "WORK" }] });
    value.demands = [
      { id: "real", date: value.startDate, sector: "Setor", start: 480, end: 600, minimum: 1 },
      { id: "admin", date: value.startDate, sector: "AFASTADOS", start: 480, end: 600, minimum: 10 },
    ];
    value.movementPriorities = [
      { startDate: value.startDate, endDate: value.startDate, sector: "AFASTADOS", level: "HIGH" },
      { startDate: value.startDate, endDate: value.startDate, sector: "Setor", level: "HIGH" },
    ];
    value.assignments = [
      { employeeId: "admin", date: value.startDate, kind: "WORK", shiftId: "after-close", locked: true },
      { employeeId: "admin", date: addDays(value.startDate, 1), kind: "ABSENCE" },
      { employeeId: "admin", date: addDays(value.startDate, 2), kind: "WORK", shiftId: "after-close" },
    ];
    const original = structuredClone(value),
      { input: prepared, preparation } = prepareGeneration(value);
    expect(preparation.includedEmployees).toBe(1);
    expect(prepared.employees[1]).toEqual(admin);
    expect(prepared.assignments).toEqual(original.assignments);
    expect(prepared.demands.filter(d => !d.estimated)).toEqual([original.demands[0]]);
    expect(prepared.demands.every(d => d.sector === "Setor")).toBe(true);
    expect(prepared.movementPriorities).toEqual([original.movementPriorities?.[1]]);
    expect(validateEscala(prepared).issues.every(issue => issue.employeeId !== admin.id)).toBe(true);
    expect(value).toEqual(original);
  });

  it.each([
    ["flex", 450, 750, 930, 1134],
    ["prep", 561, 771, 906, 1200],
  ] as const)("repairs a legacy %s meal without dropping its editable WORK date", (prefix, start, mealStart, mealEnd, end) => {
    const value = legacyContinuousReference(42, true);
    value.generationMode = "DAYS_AND_HOURS";
    value.storeClosingMinutes = 1200;
    const segments: EscalaInput["shifts"][number]["segments"] = [
      { start, end: mealStart, kind: "WORK" },
      { start: mealStart, end: mealEnd, kind: "BREAK" },
      { start: mealEnd, end, kind: "WORK" },
    ];
    const id = automaticClockId(segments, prefix);
    value.shifts[1] = { id, name: "Legacy automatic meal", segments };
    value.employees[0].shiftIds = [id];
    value.assignments = [
      { employeeId: "p1", date: value.startDate, kind: "WORK", shiftId: id },
      { employeeId: "p1", date: addDays(value.startDate, 1), kind: "OFF" },
      { employeeId: "p1", date: addDays(value.startDate, 2), kind: "ABSENCE", locked: true },
    ];
    const original = structuredClone(value),
      prepared = prepareGeneration(value).input;
    const repaired = prepared.shifts.find(shift => shift.id === prepared.assignments[0]?.shiftId);
    const lastSegment = repaired?.segments.at(-1);
    if (!repaired || !lastSegment) throw new Error("Missing the repaired work shift.");
    expect(repaired.id).not.toBe(id);
    expect(prepared.employees[0].fixedImportedShiftId).toBe(repaired.id);
    expect(minutes(prepared, repaired.id)).toBe(504);
    expect(repaired.segments.filter(s => s.kind === "BREAK").map(s => s.end - s.start)).toEqual([120]);
    expect(lastSegment.end).toBeLessThanOrEqual(1200);
    expect(prepared.assignments).toEqual([{ ...original.assignments[0], shiftId: repaired.id }, ...original.assignments.slice(1)]);
    expect(prepared.shifts.find(shift => shift.id === "source")).toEqual(original.shifts[0]);
    expect(prepared.employees[0].sourceSchedule).toEqual(original.employees[0].sourceSchedule);
    expect(value).toEqual(original);
  });

  it("uses the single compatible automatic clock actually worked instead of an unused nearer alternative", () => {
    const value = legacyContinuousReference(42, true);
    value.generationMode = "DAYS_AND_HOURS";
    const segments = (start: number): EscalaInput["shifts"][number]["segments"] => [
      { start, end: start + 250, kind: "WORK" },
      { start: start + 250, end: start + 370, kind: "BREAK" },
      { start: start + 370, end: start + 624, kind: "WORK" },
    ];
    const worked = { id: automaticClockId(segments(450), "flex"), name: "Worked", segments: segments(450) };
    const unused = { id: automaticClockId(segments(420)), name: "Unused", segments: segments(420) };
    value.shifts = [value.shifts[0], worked, unused];
    value.employees[0].shiftIds = [worked.id, unused.id];
    value.assignments = [{ employeeId: "p1", date: value.startDate, kind: "WORK", shiftId: worked.id }];
    const prepared = prepareGeneration(value).input;
    expect(prepared.employees[0]).toMatchObject({ shiftIds: [worked.id], fixedImportedShiftId: worked.id });
    expect(prepared.assignments).toEqual(value.assignments);
  });

  it.each(["DAYS_AND_HOURS", "HOURS_ONLY"] as const)("preserves locked legacy work while keeping the six-hour clock for new work in %s", mode => {
    const value = legacyContinuousReference(42, false);
    value.generationMode = mode;
    value.policy.minMealMinutes = 90;
    (value.employees[0].sourceSchedule as NonNullable<(typeof value.employees)[0]["sourceSchedule"]>).weekday = "07:00-13:00 / 00:00-00:00";
    value.assignments = [
      { employeeId: "p1", date: value.startDate, kind: "WORK", shiftId: value.shifts[1].id, locked: true },
      { employeeId: "p1", date: addDays(value.startDate, 1), kind: "ABSENCE" },
      { employeeId: "p1", date: addDays(value.startDate, 2), kind: "HOLIDAY", locked: true },
    ];
    const original = structuredClone(value),
      result = prepareGeneration(value),
      prepared = result.input;
    expect(prepared.employees[0]).toMatchObject({ simulationDailyMinutes: 360, sourceSchedule: original.employees[0].sourceSchedule });
    expect(prepared.employees[0].planningEnabled).not.toBe(false);
    expect(result.preparation.excludedEmployeeIds).toEqual([]);
    expect(result.preparation.includedEmployees).toBe(1);
    expect(prepared.shifts).toContainEqual(original.shifts[1]);
    expect(prepared.assignments).toEqual(original.assignments);
    expect(value).toEqual(original);
  });
  it("uses the configured meal instead of a hidden default", () => {
    const value = legacyContinuousReference(42, false);
    value.policy.minMealMinutes = 90;
    const prepared = prepareGeneration(value).input;
    expect(prepared.policy.minMealMinutes).toBe(90);
    for (const shift of prepared.shifts.filter(s => prepared.employees[0].shiftIds.includes(s.id))) {
      expect(Math.max(...shift.segments.filter(s => s.kind === "BREAK").map(s => s.end - s.start))).toBeGreaterThanOrEqual(90);
    }
  });
  it("does not restore a continuous import over its repaired automatic reference on a second preparation", () => {
    const value = legacyContinuousReference(42, false);
    (value.employees[0].sourceSchedule as NonNullable<(typeof value.employees)[0]["sourceSchedule"]>).weekday = "07:00-15:24";
    value.shifts[0].segments = structuredClone(value.shifts[1].segments);
    const original = structuredClone(value);
    const prepared = prepareGeneration(value).input;
    expect(prepareGeneration(prepared).input).toEqual(prepared);
    expect(prepared.shifts.find(s => s.id === "source")).toEqual(value.shifts[0]);
    expect(value).toEqual(original);
  });
  it.each([
    [42, true],
    [42, false],
    [40, true],
    [40, false],
  ] as const)("repairs %ih references with block preference %s without attendance", (hours, blocks) => {
    const value = legacyContinuousReference(hours, blocks),
      original = structuredClone(value);
    const prepared = prepareGeneration(value).input;
    expect(prepared.assignments).toEqual([]);
    expect(prepared.storeClosingMinutes).toBe(value.storeClosingMinutes);
    expect(prepared.policy.minMealMinutes).toBe(value.policy.minMealMinutes);
    expect(prepared.policy.compensationAuthorized).toBe(false);
    expect(prepared.policy.limitContinuousWorkBlocks).toBe(blocks);
    expect(prepared.employees[0].sourceSchedule).toEqual(value.employees[0].sourceSchedule);
    expect(prepared.shifts.find(s => s.id === "source")).toEqual(value.shifts[0]);
    const allowed = prepared.shifts.filter(s => prepared.employees[0].shiftIds.includes(s.id));
    expect(allowed.length).toBeGreaterThan(0);
    for (const shift of allowed) {
      expect(minutes(prepared, shift.id)).toBe(hours * 12);
      expect(Math.max(0, ...shift.segments.filter(s => s.kind === "BREAK").map(s => s.end - s.start))).toBeGreaterThanOrEqual(60);
      expect(Math.max(...shift.segments.map(s => s.end))).toBeLessThanOrEqual(1080);
    }
    const ready = { ...prepared, needsRegeneration: false, generationBasis: generationScenarioBasis(prepared) };
    expect(validateEscala(ready).valid).toBe(true);
    expect(prepareGeneration(prepared).input).toEqual(prepared);
    expect(value).toEqual(original);
  });

  it("fits a repaired reference to closing and rejects an impossible meal without mutating input", () => {
    const value = legacyContinuousReference(42, false);
    value.storeClosingMinutes = 900;
    const prepared = prepareGeneration(value).input;
    expect(
      prepared.shifts.filter(s => prepared.employees[0].shiftIds.includes(s.id)).every(s => (s.segments.at(-1) as (typeof s.segments)[number]).end <= 900),
    ).toBe(true);
    value.storeClosingMinutes = 540;
    const original = structuredClone(value);
    expect(() => prepareGeneration(value)).toThrow(expect.objectContaining({ code: "ESCALA_MEAL_REFERENCE_CONFLICT" }));
    expect(value).toEqual(original);
  });

  it("keeps manual clocks and refuses to change an invalid locked automatic clock", () => {
    const manual = legacyContinuousReference(42, false);
    manual.shifts[1].id = "manual-clock";
    manual.employees[0].shiftIds = ["manual-clock"];
    manual.shifts[1].segments = [
      { start: 420, end: 690, kind: "WORK" },
      { start: 690, end: 750, kind: "BREAK" },
      { start: 750, end: 984, kind: "WORK" },
    ];
    const prepared = prepareGeneration(manual).input;
    expect(prepared.employees[0].shiftIds).toEqual(["manual-clock"]);
    expect(prepared.shifts.find(s => s.id === "manual-clock")).toEqual(manual.shifts[1]);
    const value = legacyContinuousReference(42, false);
    value.assignments = [{ employeeId: "p1", date: value.startDate, kind: "WORK", shiftId: value.shifts[1].id, locked: true }];
    const original = structuredClone(value);
    expect(() => prepareGeneration(value)).toThrow(expect.objectContaining({ code: "ESCALA_MEAL_LOCK_CONFLICT" }));
    expect(value).toEqual(original);
  });

  it.each(["DAYS_AND_HOURS", "HOURS_ONLY"] as const)("retains excluded absences/holidays/locks in %s", mode => {
    const value = input();
    value.generationMode = mode;
    value.employees[0].planningEnabled = false;
    value.assignments = [
      { employeeId: "p1", date: value.startDate, kind: "ABSENCE" },
      { employeeId: "p1", date: addDays(value.startDate, 1), kind: "ABSENCE", locked: true },
      { employeeId: "p1", date: addDays(value.startDate, 2), kind: "HOLIDAY" },
      { employeeId: "p1", date: addDays(value.startDate, 3), kind: "HOLIDAY", locked: true },
      { employeeId: "p1", date: addDays(value.startDate, 4), kind: "WORK", shiftId: "source" },
      { employeeId: "p1", date: addDays(value.startDate, 5), kind: "WORK", shiftId: "source", locked: true },
    ];
    const original = structuredClone(value);
    const prepared = prepareGeneration(value).input;
    expect(prepared.assignments).toEqual(value.assignments.filter(day => mode === "HOURS_ONLY" || day.kind !== "WORK" || day.locked));
    expect(prepared.shifts.find(s => s.id === "source")).toEqual(value.shifts[0]);
    expect(value).toEqual(original);
  });
});

describe("42h mixed distribution for selected sectors", () => {
  it("suggests grid-aligned lunches for new 8h and 9h clocks without losing the existing mixed option", () => {
    const value = input();
    value.mixed42Sectors = ["Setor"];
    value.storeClosingMinutes = 1247;
    value.employees[0].sourceSchedule = { report: "FPRE136", code: "X", description: "Synthetic", weekday: "08:32-12:31 / 14:31-17:52", saturday: "" };
    const prepared = prepareGeneration(value).input;
    const clocks = prepared.employees[0].shiftIds.map(id => prepared.shifts.find(shift => shift.id === id));
    expect(clocks.map(clock => minutes(prepared, clock?.id ?? "")).sort()).toEqual([480, 540]);
    for (const clock of clocks) {
      expect(clock?.segments.filter(s => s.kind === "BREAK").map(s => [s.start % 5, s.end % 5])).toEqual([[0, 0]]);
      expect(clock?.segments.at(-1)?.end).toBeLessThanOrEqual(1247);
    }
    const long = clocks.find(s => s && isMixed42LongShift(s));
    expect(long?.segments.map(s => s.end - s.start)).toEqual([270, 180, 270]);
  });

  it("regenerates and adapts a saved mixed roster with JSONB segment key ordering", () => {
    const raw = input();
    raw.mixed42Sectors = ["Setor"];
    const saved = prepareGeneration(raw).input;
    saved.shifts = saved.shifts.map(shift => ({ ...shift, segments: shift.segments.map(({ start, end, kind }) => ({ end, kind, start })) }));
    const shiftId = saved.employees[0].shiftIds[0];
    saved.assignments = [{ employeeId: "p1", date: saved.startDate, kind: "WORK", shiftId, locked: true }];
    const regenerated = prepareGeneration(saved);
    expect(regenerated.input.assignments).toEqual(saved.assignments);
    expect(regenerated.input.employees[0].shiftIds).toEqual(saved.employees[0].shiftIds);
    expect(adaptCompatibleSchedules(saved, "PRESERVE_START").exceptions).toEqual([]);
    saved.policy.limitContinuousWorkBlocks = true;
    const adjusted = prepareGeneration(saved).input;
    expect(adjusted.assignments).toEqual(saved.assignments);
    expect(escalaInputSchema.safeParse(adjusted).success).toBe(true);
  });

  it("prepares two durations, preserves references, and estimates both durations without changing explicit minima", () => {
    const raw = input();
    raw.mixed42Sectors = ["Setor"];
    raw.policy.dailyLimitMinutes = 528;
    raw.employees.push({ ...raw.employees[0], id: "p2", registration: "0002", sector: "Outro setor" });
    const explicit = { id: "required", sector: "Setor", date: raw.startDate, start: 420, end: 480, minimum: 1 };
    raw.demands.push(explicit);
    raw.assignments.push({ employeeId: "p1", date: raw.startDate, kind: "ABSENCE", locked: true });
    const original = structuredClone(raw);
    const { input: prepared } = prepareGeneration(raw);
    const [mixed, ordinary] = prepared.employees;
    expect(new Set(mixed.shiftIds.map(id => minutes(prepared, id)))).toEqual(new Set([480, 540]));
    expect(new Set(ordinary.shiftIds.map(id => minutes(prepared, id)))).toEqual(new Set([504]));
    expect(prepared.shifts.filter(shift => minutes(prepared, shift.id) === 540).every(isMixed42LongShift)).toBe(true);
    expect(prepared.assignments).toEqual(raw.assignments);
    expect(prepared.demands).toContainEqual(explicit);
    expect(prepared.demands.some(demand => demand.estimated && demand.sector === "Setor")).toBe(true);
    expect(prepared.policy.dailyLimitMinutes).toBe(528);
    expect(prepared.policy.collectiveAgreement).toBeUndefined();
    expect(prepared.policy.mealIntervalAgreement).toBeUndefined();
    expect(mixed.sourceSchedule).toEqual(raw.employees[0].sourceSchedule);
    expect(escalaInputSchema.safeParse(prepared).success).toBe(true);
    expect(raw).toEqual(original);
  });

  it("validates the explicit mixed distribution for internal use and rejects malformed long shifts", () => {
    const raw = input();
    raw.startDate = "2027-01-04";
    raw.endDate = "2027-01-10";
    raw.mixed42Sectors = ["Setor"];
    raw.policy.dailyLimitMinutes = 528;
    const { input: prepared } = prepareGeneration(raw);
    const short = prepared.shifts.find(shift => minutes(prepared, shift.id) === 480);
    const long = prepared.shifts.find(isMixed42LongShift);
    if (!short || !long) throw new Error("Os dois horários devem estar disponíveis.");
    prepared.demands = [];
    prepared.assignments = dateRange(prepared.startDate, prepared.endDate).map((date, index) =>
      index === 2 || index === 6
        ? { employeeId: "p1", date, kind: "OFF" }
        : { employeeId: "p1", date, kind: "WORK", shiftId: index === 0 || index === 1 ? long.id : short.id },
    );
    const result = validateEscala(prepared);
    expect(result.valid).toBe(true);
    expect(result.readyToPublish).toBe(true);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "COVERAGE_PENDING", severity: "WARNING" }));
    expect(result.summaries[0].workedMinutes).toBe(2520);
    expect(result.issues.filter(issue => issue.code === "MIXED_42_SIMULATION")).toHaveLength(1);
    expect(validateEscala({ ...prepared, simulation: false }).issues.some(issue => issue.code === "DISTRIBUTION_DAILY_LIMIT")).toBe(false);
    const corrupted = structuredClone(prepared);
    const bad = corrupted.shifts.find(shift => shift.id === long.id);
    if (!bad) throw new Error("Horário de 9h ausente.");
    bad.segments[1].end -= 1;
    bad.segments[2].start -= 1;
    bad.segments[2].end -= 1;
    expect(validateEscala(corrupted).issues.some(issue => issue.code === "MIXED_42_SHIFT")).toBe(true);
    const excessive = structuredClone(prepared);
    excessive.assignments[3] = { employeeId: "p1", date: "2027-01-07", kind: "ABSENCE" };
    excessive.assignments[4].shiftId = long.id;
    expect(validateEscala(excessive).issues.some(issue => issue.code === "MIXED_42_WEEK")).toBe(true);
  });

  it("returns to 8h24 when deselected and never creates 9h options in the 40h phase", () => {
    const raw = input();
    raw.mixed42Sectors = ["Setor"];
    const mixed = prepareGeneration(raw).input;
    const uniform = prepareGeneration({ ...mixed, mixed42Sectors: [] }).input;
    expect(new Set(uniform.employees[0].shiftIds.map(id => minutes(uniform, id)))).toEqual(new Set([504]));
    raw.startDate = "2027-12-20";
    raw.endDate = "2027-12-26";
    const forty = prepareGeneration(raw).input;
    expect(new Set(forty.employees[0].shiftIds.map(id => minutes(forty, id)))).toEqual(new Set([480]));
  });

  it("keeps a reduced clock out of the automatic 8h/9h distribution", () => {
    const raw = input();
    raw.mixed42Sectors = ["Setor"];
    const source = raw.employees[0].sourceSchedule;
    if (!source) throw new Error("Referência importada ausente.");
    source.weekday = "07:00-12:00";
    raw.shifts[0].segments = [{ kind: "WORK", start: 420, end: 720 }];
    const { input: prepared } = prepareGeneration(raw);
    expect(prepared.employees[0]).toMatchObject({ planningEnabled: true, simulationDailyMinutes: 300 });
    expect(prepared.employees[0].sourceSchedule).toEqual(source);
    expect(prepared.shifts).toEqual(raw.shifts);
  });

  it("restores exact manual options after a persisted mixed draft without exposing originals to the solver", () => {
    const raw = input();
    raw.employees[0].sourceSchedule = undefined;
    raw.shifts[0].segments[2].end = 1044;
    raw.shifts[0].name = "Horário manual escolhido";
    raw.mixed42Sectors = ["Setor"];
    const original = structuredClone(raw.shifts[0]);
    const mixed = prepareGeneration(raw).input;
    expect(mixed.employees[0].originalShiftIds).toEqual(["source"]);
    expect(mixed.employees[0].shiftIds).not.toContain("source");
    expect(mixed.shifts).toContainEqual(original);
    const saved = escalaInputSchema.parse(JSON.parse(JSON.stringify(mixed)));
    const adapted = adaptCompatibleSchedules(saved, "BOTH").input;
    expect(adapted.employees[0].originalShiftIds).toEqual(["source"]);
    expect(escalaInputSchema.safeParse(adapted).success).toBe(true);
    const restored = prepareGeneration({ ...adapted, mixed42Sectors: [] }).input;
    expect(restored.employees[0].shiftIds).toEqual(["source"]);
    expect(restored.employees[0].originalShiftIds).toBeUndefined();
    expect(restored.shifts).toEqual([original]);
    expect(escalaInputSchema.safeParse(restored).success).toBe(true);
  });

  it("retains historical and locked turns while restoring the manual reference", () => {
    const raw = input();
    raw.employees[0].sourceSchedule = undefined;
    raw.shifts[0].segments[2].end = 1044;
    raw.mixed42Sectors = ["Setor"];
    const mixed = prepareGeneration(raw).input;
    const long = mixed.shifts.find(isMixed42LongShift);
    if (!long) throw new Error("Horário de 9h ausente.");
    const lock = { employeeId: "p1", date: raw.startDate, kind: "WORK" as const, shiftId: long.id, locked: true };
    mixed.assignments = [lock];
    mixed.employees[0].history = [{ employeeId: "p1", date: "2026-10-25", kind: "WORK", shiftId: long.id }];
    const restored = prepareGeneration({ ...mixed, mixed42Sectors: [] }).input;
    expect(restored.assignments).toContainEqual(lock);
    expect(restored.employees[0].shiftIds).toEqual(["source", long.id]);
    expect(restored.shifts.some(shift => shift.id === long.id)).toBe(true);
    expect(escalaInputSchema.safeParse(restored).success).toBe(true);
  });

  it("does not fabricate references for older mixed drafts and rejects unresolved original IDs", () => {
    const raw = input();
    raw.employees[0].sourceSchedule = undefined;
    raw.mixed42Sectors = ["Setor"];
    const mixed = prepareGeneration(raw).input;
    delete mixed.employees[0].originalShiftIds;
    const older = prepareRoster(mixed, 42);
    expect(older.employees[0].originalShiftIds).toBeUndefined();
    older.employees[0].originalShiftIds = ["missing"];
    expect(escalaInputSchema.safeParse(older).success).toBe(false);
  });
});

describe("whole-branch generation preparation", () => {
  it("preserves an existing irregular lunch even without workdays or a regeneration cache", () => {
    const value = input();
    value.needsRegeneration = true;
    value.employees[0].sourceSchedule = { report: "FPRE136", code: "X", description: "Synthetic", weekday: "07:30-11:54 / 13:54-17:00", saturday: "" };
    const segments: EscalaInput["shifts"][number]["segments"] = [
      { start: 450, end: 714, kind: "WORK" },
      { start: 714, end: 834, kind: "BREAK" },
      { start: 834, end: 1074, kind: "WORK" },
    ];
    const legacy = { id: automaticClockId(segments), name: "Legacy", segments };
    value.shifts = [legacy];
    value.employees[0].shiftIds = [legacy.id];
    value.employees[0].fixedImportedShiftId = legacy.id;
    const generated = prepareGeneration(value).input;
    expect(generated.shifts).toEqual([legacy]);
    expect(generated.employees[0].fixedImportedShiftId).toBe(legacy.id);
    const adapted = adaptCompatibleSchedules(value, "PRESERVE_START");
    expect(adapted.input.shifts).toEqual([legacy]);
    expect(adapted.exceptions).toEqual([]);
  });
  it("keeps a saved short-reference roster eligible while retaining its records and original input", () => {
    const value = input();
    value.startDate = "2026-10-26";
    value.endDate = "2026-12-06";
    value.simulation = true;
    const reference = value.employees[0].sourceSchedule;
    if (!reference) throw new Error("Referência ausente");
    reference.weekday = "07:00-10:00 / 12:00-14:50";
    value.shifts[0].segments = [
      { start: 420, end: 600, kind: "WORK" },
      { start: 600, end: 720, kind: "BREAK" },
      { start: 720, end: 890, kind: "WORK" },
    ];
    const prepared = prepareRoster(value, 42, "EXCLUDE", "PRESERVE_START");
    const shiftId = prepared.employees[0].shiftIds[0];
    const days = dateRange(prepared.startDate, prepared.endDate);
    prepared.assignments = days.map((date, index) => ({ employeeId: "p1", date, kind: index % 7 < 5 ? "WORK" : "OFF", ...(index % 7 < 5 ? { shiftId } : {}) }));
    prepared.assignments[0].locked = true;
    prepared.assignments[1] = { employeeId: "p1", date: days[1], kind: "ABSENCE" };
    const original = structuredClone(prepared);
    const result = prepareGeneration(prepared);
    expect(result.preparation.adjustedEmployeeIds).toEqual([]);
    expect(result.preparation.excludedEmployeeIds).toEqual([]);
    expect(result.input.assignments).toEqual(original.assignments);
    expect(result.input.employees[0]).toMatchObject({ simulationDailyMinutes: 350, planningEnabled: true });
    expect(result.input.employees[0].sourceSchedule).toEqual(original.employees[0].sourceSchedule);
    expect(result.input.employees[0].weeklyHours).toBe(42);
    expect(result.input.shifts).toEqual(original.shifts);
    expect(prepared).toEqual(original);
  });

  it("does not overwrite a manually edited proposal that retained its old identifier", () => {
    const value = input();
    const reference = value.employees[0].sourceSchedule;
    if (!reference) throw new Error("Referência ausente");
    reference.weekday = "07:00-11:20 / 14:00-16:20";
    value.policy.limitContinuousWorkBlocks = false;
    const selected = prepareRoster(value, 42, "EXCLUDE", "PRESERVE_START");
    selected.shifts[0].segments[0].end += 5;
    selected.shifts[0].segments[1].start += 5;
    selected.shifts[0].segments[1].end += 5;
    selected.shifts[0].segments[2].start += 5;
    selected.policy.limitContinuousWorkBlocks = true;
    const result = prepareGeneration(selected);
    expect(result.preparation.adjustedEmployeeIds).toEqual([]);
    expect(result.input.shifts).toEqual(selected.shifts);
  });
  it.each(["PRESERVE_START", "PRESERVE_END"] as const)("never generates unbalanced %s proposals, even with a legacy disabled preference", strategy => {
    const value = input();
    const reference = value.employees[0].sourceSchedule;
    if (!reference) throw new Error("Referência ausente");
    reference.weekday = "07:00-12:00 / 14:00-16:20";
    value.policy.limitContinuousWorkBlocks = false;
    const original = prepareRoster(value, 42, "EXCLUDE", strategy);
    const sourceShift = original.shifts.find(shift => shift.id === original.employees[0].shiftIds[0]);
    if (!sourceShift) throw new Error("Proposta original ausente");
    original.policy.limitContinuousWorkBlocks = true;
    const balanced = prepareGeneration(original);
    const shift = balanced.input.shifts.find(item => item.id === balanced.input.employees[0].shiftIds[0]);
    if (!shift) throw new Error("Proposta equilibrada ausente");
    expect(shift.segments[0].start).toBe(sourceShift.segments[0].start);
    expect(shift.segments.at(-1)?.end).toBe(sourceShift.segments.at(-1)?.end);
    expect(Math.max(...shift.segments.filter(segment => segment.kind === "WORK").map(segment => segment.end - segment.start))).toBeLessThanOrEqual(300);
    balanced.input.policy.limitContinuousWorkBlocks = false;
    const restored = prepareGeneration(balanced.input);
    expect(restored.input.shifts.find(item => item.id === restored.input.employees[0].shiftIds[0])).toEqual(sourceShift);
    expect(restored.input.employees[0].sourceSchedule).toEqual(value.employees[0].sourceSchedule);
  });
  it("updates old automatic proposals but retains a locked long block and all protected records", () => {
    const value = input();
    const reference = value.employees[0].sourceSchedule;
    if (!reference) throw new Error("Referência ausente");
    reference.weekday = "07:00-10:20 / 12:20-16:20";
    value.policy.limitContinuousWorkBlocks = false;
    const original = prepareRoster(value, 42, "EXCLUDE", "PRESERVE_START");
    const segments = [
      { start: 420, end: 620, kind: "WORK" },
      { start: 620, end: 740, kind: "BREAK" },
      { start: 740, end: 1044, kind: "WORK" },
    ] as const;
    const oldShift = { ...original.shifts[0], segments: segments.map(part => ({ ...part })), id: automaticClockId(segments.map(part => ({ ...part }))) };
    original.shifts = [oldShift];
    original.employees[0].shiftIds = [oldShift.id];
    original.employees[0].fixedImportedShiftId = oldShift.id;
    expect(Math.max(...oldShift.segments.filter(segment => segment.kind === "WORK").map(segment => segment.end - segment.start))).toBeGreaterThan(300);
    original.policy.limitContinuousWorkBlocks = true;
    original.assignments = [
      { employeeId: "p1", date: original.startDate, kind: "WORK", shiftId: oldShift.id, locked: true },
      { employeeId: "p1", date: "2026-10-27", kind: "ABSENCE" },
      { employeeId: "p1", date: "2026-10-28", kind: "OFF" },
    ];
    const prepared = prepareGeneration(original);
    expect(prepared.input.assignments).toEqual(original.assignments);
    expect(prepared.input.shifts.find(shift => shift.id === oldShift.id)).toEqual(oldShift);
    expect(prepared.input.employees[0].shiftIds).toContain(oldShift.id);
    expect(prepared.input.employees[0].shiftIds.some(id => id !== oldShift.id)).toBe(true);
    const normalShift = prepared.input.shifts.find(shift => shift.id === prepared.input.employees[0].fixedImportedShiftId);
    if (!normalShift) throw new Error("Referência normal equilibrada ausente");
    expect(normalShift?.id).not.toBe(oldShift.id);
    expect(
      Math.max(...(normalShift?.segments ?? []).filter(segment => segment.kind === "WORK").map(segment => segment.end - segment.start)),
    ).toBeLessThanOrEqual(300);
  });

  it("excludes company-confirmed apprentices without deleting protected absence or locked records", () => {
    const value = input();
    value.employees[0].role = "AUX. DE SERVIÇOS EM SUPER";
    value.assignments = [
      { employeeId: "p1", date: value.startDate, kind: "WORK", shiftId: "source", locked: true },
      { employeeId: "p1", date: "2026-10-27", kind: "ABSENCE" },
      { employeeId: "p1", date: "2026-10-28", kind: "OFF" },
    ];
    const before = JSON.stringify(value);
    const result = prepareGeneration(value);
    expect(result.input.employees[0].planningEnabled).toBe(false);
    expect(result.preparation.excludedEmployeeIds).toEqual(["p1"]);
    expect(result.input.assignments).toEqual(value.assignments.slice(0, 2));
    expect(result.preparation.includedEmployees).toBe(0);
    expect(JSON.stringify(value)).toBe(before);
  });
  it("adapts a branch-managed reference without FPRE metadata to the single selected workload", () => {
    const value = input();
    value.employees[0].sourceSchedule = undefined;
    value.employees[0].weeklyHoursMode = "BRANCH";
    const prepared = prepareGeneration(value);
    expect(prepared.input.employees[0].shiftIds.every(id => minutes(prepared.input, id) === 504)).toBe(true);
    expect(prepared.input.employees[0].weeklyHours).toBe(42);
  });
  it("adapts an imported 6x1 reference and supplies provisional coverage without approving any rule", () => {
    const value = input();
    const original = structuredClone(value);
    const prepared = prepareGeneration(value);
    expect(prepared.preparation).toMatchObject({ adjustedEmployeeIds: ["p1"], excludedEmployeeIds: [], includedEmployees: 1, untimedEmployees: 0 });
    expect(prepared.preparation.generatedCoverageSlots).toBeGreaterThan(0);
    expect(prepared.input.employees[0].shiftIds).toHaveLength(1);
    expect(prepared.input.employees[0].fixedImportedShiftId).toBe(prepared.input.employees[0].shiftIds[0]);
    expect(prepared.input.employees[0].shiftIds.every(id => minutes(prepared.input, id) === 504)).toBe(true);
    expect(prepared.input.shifts[0].segments[0].start).toBe(420);
    expect(prepared.input.policy).toEqual({ ...value.policy, coverageReview: "SUGGESTED" });
    expect(prepared.input.employees[0]).toMatchObject({
      offMode: "MIXED",
      fixedOffDays: [2],
      offPattern: "PREFER_CONSECUTIVE",
      maxConsecutiveSundays: 2,
      sundayRestRule: "COMMERCE",
      preferredOffDays: [3],
      historyKnown: false,
    });
    expect(escalaInputSchema.safeParse(prepared.input).success).toBe(true);
    expect(value).toEqual(original);
  });

  it("honors an explicitly selected shorter branch target without increasing a shorter contract", () => {
    const value = input();
    value.defaultWeeklyHours = 40;
    value.employees[0].weeklyHoursMode = "BRANCH";
    const prepared = prepareGeneration(value).input;
    expect(prepared.employees[0].weeklyHours).toBe(40);
    expect(prepared.employees[0].shiftIds.every(id => minutes(prepared, id) === 480)).toBe(true);
    prepared.defaultWeeklyHours = 44;
    prepared.employees[0].weeklyHoursMode = "INDIVIDUAL";
    expect(prepareGeneration(prepared).input.employees[0].weeklyHours).toBe(40);
  });
  it("preserves the selected start-preserving shift proposal instead of restoring every alternative", () => {
    const selected = prepareRoster(input(), 42, "EXCLUDE", "PRESERVE_START");
    expect(selected.employees[0].shiftIds).toHaveLength(1);
    const prepared = prepareGeneration(selected);
    expect(prepared.preparation.adjustedEmployeeIds).toEqual([]);
    expect(prepared.input.employees[0].shiftIds).toEqual(selected.employees[0].shiftIds);
    expect(prepared.input.shifts).toEqual(selected.shifts);
  });

  it("keeps a late reference included by fitting its exact daily target before store closing", () => {
    const value = input();
    const original = value.employees[0].sourceSchedule;
    if (!original) throw new Error("Missing fixture reference");
    value.employees[0].sourceSchedule = { ...original, weekday: "12:10-16:10 / 18:10-21:30" };
    value.shifts[0].segments = [
      { start: 730, end: 970, kind: "WORK" },
      { start: 970, end: 1090, kind: "BREAK" },
      { start: 1090, end: 1290, kind: "WORK" },
    ];
    const prepared = prepareGeneration(value);
    const selected = prepared.input.shifts.find(shift => shift.id === prepared.input.employees[0].shiftIds[0]);
    expect(prepared.preparation.excludedEmployeeIds).toEqual([]);
    expect(selected?.segments[0].start).toBe(576);
    expect(selected?.segments.at(-1)?.end).toBe(1200);
    expect(minutes(prepared.input, selected?.id ?? "")).toBe(504);
  });

  it("respects the dated ceiling without rewriting the contract reference or approving transition terms", () => {
    const value = input();
    value.startDate = "2028-01-03";
    value.endDate = "2028-01-09";
    const prepared = prepareGeneration(value).input;
    expect(prepared.employees[0].weeklyHours).toBe(42);
    expect(prepared.employees[0].shiftIds.every(id => minutes(prepared, id) === 480)).toBe(true);
    expect(prepared.policy.compensationAuthorized).toBe(false);
    expect(prepared.policy.transitionWeekAccepted).toBeUndefined();
  });

  it("keeps only the original ten night minutes when a later closing is explicitly configured", () => {
    const value = input();
    value.storeClosingMinutes = 1330;
    const source = value.employees[0].sourceSchedule;
    if (!source) throw new Error("Referência de teste ausente");
    source.weekday = "12:50-16:30 / 18:30-22:10";
    value.shifts[0].segments = [
      { start: 770, end: 990, kind: "WORK" },
      { start: 990, end: 1110, kind: "BREAK" },
      { start: 1110, end: 1330, kind: "WORK" },
    ];
    value.assignments = [
      { employeeId: "p1", date: value.startDate, kind: "WORK", shiftId: "source", locked: true },
      { employeeId: "p1", date: "2026-10-27", kind: "ABSENCE" },
    ];
    const original = structuredClone(value);
    const prepared = prepareGeneration(value).input;
    const selected = prepared.shifts.find(shift => shift.id === prepared.employees[0].shiftIds[0]);
    expect(selected?.segments).toEqual([
      { start: 706, end: 925, kind: "WORK" },
      { start: 925, end: 1045, kind: "BREAK" },
      { start: 1045, end: 1330, kind: "WORK" },
    ]);
    expect(minutes(prepared, selected?.id ?? "")).toBe(504);
    expect(prepared.assignments).toEqual(original.assignments);
    expect(prepared.shifts.find(shift => shift.id === "source")).toEqual(original.shifts[0]);
    expect(prepared.employees[0].sourceSchedule).toEqual(source);
    expect(escalaInputSchema.safeParse(prepared).success).toBe(true);
    const night = { ...prepared, assignments: [{ employeeId: "p1", date: value.startDate, kind: "WORK" as const, shiftId: selected?.id }] };
    expect(validateEscala(night).issues.some(issue => issue.code === "NIGHT_CREDIT_PENDING")).toBe(true);
    expect(value).toEqual(original);
  });

  it("preserves arrival when keeping an early departure would add more work before 05h", () => {
    const value = input();
    const source = value.employees[0].sourceSchedule;
    if (!source) throw new Error("Referência de teste ausente");
    source.weekday = "03:50-07:30 / 09:30-13:10";
    value.shifts[0].segments = [
      { start: 230, end: 450, kind: "WORK" },
      { start: 450, end: 570, kind: "BREAK" },
      { start: 570, end: 790, kind: "WORK" },
    ];
    const prepared = prepareGeneration(value).input;
    const selected = prepared.shifts.find(shift => shift.id === prepared.employees[0].shiftIds[0]);
    expect(selected?.segments[0].start).toBe(230);
    expect(selected?.segments.at(-1)?.end).toBe(854);
    expect(minutes(prepared, selected?.id ?? "")).toBe(504);
  });

  it("moves an imported overnight reference before closing without counting its unpaid meal", () => {
    const value = input();
    const source = value.employees[0].sourceSchedule;
    if (!source) throw new Error("Referência de teste ausente");
    source.weekday = "20:50-00:30 / 02:30-06:10";
    value.shifts[0].segments = [
      { start: 1250, end: 1470, kind: "WORK" },
      { start: 1470, end: 1590, kind: "BREAK" },
      { start: 1590, end: 1810, kind: "WORK" },
    ];
    const prepared = prepareGeneration(value).input;
    const selected = prepared.shifts.find(shift => shift.id === prepared.employees[0].shiftIds[0]);
    expect(selected?.segments[0].start).toBe(576);
    expect(selected?.segments.at(-1)?.end).toBe(1200);
    expect(minutes(prepared, selected?.id ?? "")).toBe(504);
    expect(escalaInputSchema.safeParse(prepared).success).toBe(true);
  });

  it("preserves manual night geometries while selecting one stable reference without adding night work", () => {
    const value = input();
    value.storeClosingMinutes = 1410;
    const source = value.employees[0].sourceSchedule;
    if (!source) throw new Error("Referência de teste ausente");
    source.weekday = "12:50-16:30 / 18:30-22:10";
    value.shifts = [
      {
        id: "manual-late",
        name: "Horário manual",
        segments: [
          { start: 770, end: 1024, kind: "WORK" },
          { start: 1024, end: 1144, kind: "BREAK" },
          { start: 1144, end: 1394, kind: "WORK" },
        ],
      },
      {
        id: "manual-early",
        name: "Alternativa manual",
        segments: [
          { start: 706, end: 960, kind: "WORK" },
          { start: 960, end: 1080, kind: "BREAK" },
          { start: 1080, end: 1330, kind: "WORK" },
        ],
      },
    ];
    value.employees[0].shiftIds = value.shifts.map(shift => shift.id);
    const original = structuredClone(value);
    const prepared = prepareGeneration(value);
    expect(prepared.preparation.adjustedEmployeeIds).toEqual([]);
    expect(prepared.input.shifts).toEqual(value.shifts);
    expect(prepared.input.employees[0].shiftIds).toEqual(["manual-early", "manual-late"]);
    expect(prepared.input.employees[0].fixedImportedShiftId).toBe("manual-early");
    expect(prepared.input.employees[0].originalShiftIds).toEqual(value.employees[0].shiftIds);
    expect(matchesRestOnlyReferences(prepared.input, [{ employeeId: "p1", date: value.startDate, kind: "WORK", shiftId: "manual-late" }])).toBe(false);
    expect(value).toEqual(original);
  });

  it("does not reinclude excluded people, invent manager hours or alter custom distributions", () => {
    const value = input();
    value.employees[0].planningEnabled = false;
    value.employees.push({
      ...structuredClone(value.employees[0]),
      id: "manager",
      registration: "0002",
      planningEnabled: true,
      scheduleMode: "UNTIMED",
      shiftIds: [],
    });
    value.employees.push({ ...structuredClone(value.employees[0]), id: "custom", registration: "0003", planningEnabled: true, sourceSchedule: undefined });
    const prepared = prepareGeneration(value);
    expect(prepared.input.employees).toEqual(value.employees);
    expect(prepared.preparation).toMatchObject({ adjustedEmployeeIds: [], excludedEmployeeIds: [], includedEmployees: 2, untimedEmployees: 1 });
    expect(prepared.input.employees[1].shiftIds).toEqual([]);
  });

  it("includes a short principal imported journey without expanding its hours", () => {
    const value = input();
    const source = value.employees[0].sourceSchedule;
    if (!source) throw new Error("Referência de teste ausente");
    value.employees[0].sourceSchedule = { ...source, weekday: "07:00-11:00" };
    value.shifts[0].segments = [{ start: 420, end: 660, kind: "WORK" }];
    const prepared = prepareGeneration(value);
    expect(prepared.preparation.excludedEmployeeIds).toEqual([]);
    expect(prepared.input.employees[0]).toMatchObject({ planningEnabled: true, weeklyHours: 42, simulationDailyMinutes: 240 });
    expect(prepared.preparation.includedEmployees).toBe(1);
    expect(prepared.input.shifts).toEqual(value.shifts);
    expect(prepared.input.employees).toHaveLength(1);
  });

  it("preserves locked work, its exact shift definition, absences and actual history during adaptation", () => {
    const value = input();
    value.assignments = [
      { employeeId: "p1", date: value.startDate, kind: "WORK", shiftId: "source", locked: true },
      { employeeId: "p1", date: "2026-10-27", kind: "ABSENCE" },
      { employeeId: "p1", date: "2026-10-28", kind: "WORK", shiftId: "source" },
    ];
    value.employees[0].history = [{ employeeId: "p1", date: "2026-10-25", kind: "WORK", shiftId: "source" }];
    const prepared = prepareGeneration(value).input;
    expect(prepared.assignments).toEqual(value.assignments.slice(0, 2));
    expect(prepared.employees[0].shiftIds).toContain("source");
    expect(prepared.shifts.find(shift => shift.id === "source")).toEqual(value.shifts[0]);
    expect(prepared.employees[0].history).toEqual(value.employees[0].history);
    expect(escalaInputSchema.safeParse(prepared).success).toBe(true);
  });

  it.each(["ABSENCE", "OFF"] as const)("keeps a short principal reference and its %s commitment", kind => {
    const value = input();
    const source = value.employees[0].sourceSchedule;
    if (!source) throw new Error("Referência de teste ausente");
    value.employees[0].sourceSchedule = { ...source, weekday: "07:00-11:00" };
    value.assignments = [{ employeeId: "p1", date: value.startDate, kind, locked: kind === "OFF" }];
    const prepared = prepareGeneration(value);
    expect(prepared.preparation.excludedEmployeeIds).toEqual([]);
    expect(prepared.input.assignments).toEqual(value.assignments);
    expect(prepared.input.employees[0].planningEnabled).toBe(true);
    expect(value.employees[0].planningEnabled).toBe(true);
  });

  it("recalculates estimates without turning a legacy global review into confirmed operational minima", () => {
    const value = prepareGeneration(input()).input;
    value.policy.coverageReview = "CONFIRMED";
    const explicit = { ...value.demands[0], id: "manual-zero", minimum: 0, estimated: false };
    value.demands = [explicit, ...value.demands.slice(1)];
    const repeated = prepareGeneration(value);
    expect(repeated.preparation.adjustedEmployeeIds).toEqual([]);
    expect(repeated.preparation.generatedCoverageSlots).toBeGreaterThan(0);
    expect(repeated.input.demands.find(demand => demand.id === explicit.id)).toEqual(explicit);
    expect(repeated.input.demands.filter(demand => demand.id !== explicit.id).every(demand => demand.estimated === true)).toBe(true);
    expect(repeated.input.policy.coverageReview).toBe("SUGGESTED");
  });

  it("keeps a complete custom coverage declaration, including zero minimums, byte-for-byte", () => {
    const value = input();
    value.employees[0].sourceSchedule = undefined;
    value.demands = dateRange(value.startDate, value.endDate).map(date => ({ id: `manual-${date}`, date, sector: "Setor", start: 420, end: 980, minimum: 0 }));
    value.policy.coverageReview = "CONFIRMED";
    expect(prepareGeneration(value).input).toEqual({ ...value, restRulesVersion: 3, simulation: true });
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => {
  vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1");
});
