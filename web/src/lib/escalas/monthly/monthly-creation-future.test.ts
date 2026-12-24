import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import { newEmployee } from "@/components/escalas/workspace/workspace-model";
import { dayOfWeek, visibleDates } from "../dates";
import { prepareGeneration } from "../generation/generation";
import { allowsSingleRestDecemberTransition } from "../validation/labor-rules";
import { carryMonthlyConfiguration, precedesMonthlyPeriod, precedingMonth } from "./monthly-creation";
import type { EscalaNotInheritedClock } from "../access/access-contracts";
import { inheritMonthlyCatalogClocks, precedingSchedules } from "./monthly-creation.server";
import { planningWeeks } from "../calendar/planning-calendar";
import { scopedMonthDraft } from "../workspace/scoped-month-draft";
import { escalaInputSchema } from "../schema";
import { materializeManualShiftOverrides } from "../shift-catalog/manual-override";
import type { EscalaInput } from "../types";

const mocks = vi.hoisted(() => ({ validator: vi.fn(), global: vi.fn(), globalLock: vi.fn() }));
vi.mock("../shift-catalog/validator-registered-clocks", () => ({ getValidatorTurnoClock: mocks.validator }));
vi.mock("../shift-catalog/catalog", () => ({ getActiveTurnoCatalogEntry: mocks.global, lockGlobalTurnoCatalog: mocks.globalLock }));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const actor = { userId: "admin", tenantId: "tenant", admin: true };
/** The transaction handed to the catalog shares the fake's models. */
const transaction = expect.objectContaining({ orm: dbFake.db.orm });
type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;
const inherit = (...[who, input, previous, approved, published, notInherited]: Tail<Parameters<typeof inheritMonthlyCatalogClocks>>) =>
  db.transaction(tx => inheritMonthlyCatalogClocks(tx, who, input, previous, approved, published, notInherited));
const baseClock = {
  id: "short-base",
  name: "6h da origem",
  segments: [
    { start: 420, end: 600, kind: "WORK" as const },
    { start: 600, end: 615, kind: "BREAK" as const },
    { start: 615, end: 795, kind: "WORK" as const },
  ],
};
const alternate = { code: 1160, fromValidator: true, name: "08:00 11:00 11:15 14:15", markings: ["08:00", "11:00", "11:15", "14:15"] as const };

function draft(month: string): EscalaInput {
  const input = scopedMonthDraft("06", month);
  input.shifts = [baseClock];
  input.employees = [
    {
      ...newEmployee(42, baseClock.id),
      id: "short",
      registration: "0006",
      name: "Pessoa sintética",
      sector: "Loja",
      role: "Atendente",
      activeFrom: "2026-12-01",
      scheduleMode: "TIMED",
      sourceSchedule: { report: "FPRE136", code: "16", description: "Parcial", weekday: "07:00-10:00 / 10:15-13:15", saturday: "00:00-00:00" },
    },
  ];
  return input;
}

function previousWithValidatorClock(month: string): EscalaInput {
  const source = draft(month),
    person = source.employees[0];
  person.manualShiftOverrides = [
    {
      catalogCode: alternate.code,
      shiftId: "validator-1160",
      markings: alternate.markings,
      effectiveFrom: source.startDate,
      effectiveUntil: source.endDate,
      continues: true,
    },
  ];
  return materializeManualShiftOverrides(source);
}

describe("criação e preparo das próximas competências civis", () => {
  it.each([
    ["2027-01", 31, ["2027-01-01"]],
    ["2027-02", 28, []],
    ["2027-03", 31, ["2027-03-26"]],
    ["2027-04", 30, ["2027-04-21"]],
    ["2027-05", 31, ["2027-05-01", "2027-05-27"]],
    ["2027-06", 30, ["2027-06-26"]],
    ["2028-02", 29, []],
    ["2034-09", 30, ["2034-09-07"]],
  ] as const)("abre %s, confere calendário e mantém jornada parcial no preparo", (month, days, holidays) => {
    const target = draft(month),
      prior = draft(precedingMonth(month));
    prior.policy.reviewed = true;
    prior.policy.reviewedBy = "Pessoa autorizada";
    prior.policy.holidayDates = [prior.startDate];
    prior.policy.closedDates = [prior.startDate];
    prior.policy.authorizedHolidayDates = [prior.startDate];
    prior.policy.allowSingleRestDec2026Transition = true;
    prior.defaultWeeklyHours = 42;
    prior.storeClosingMinutes = 1200;
    prior.generationMode = "REST_ONLY";
    prior.assignments = [{ employeeId: "short", date: prior.startDate, kind: "OFF", locked: true }];

    expect(precedesMonthlyPeriod(prior, target)).toBe(true);
    const carried = carryMonthlyConfiguration(target, prior);
    expect(escalaInputSchema.safeParse(carried).success).toBe(true);
    expect(carried).toMatchObject({
      startDate: `${month}-01`,
      endDate: `${month}-${days}`,
      planningWeekStartsOn: "SUNDAY",
      generationMode: "REST_ONLY",
      storeClosingMinutes: 1200,
      assignments: [],
    });
    expect(planningWeeks(carried).flatMap(week => week.dates)).toEqual(visibleDates(carried));
    expect(
      planningWeeks(carried)
        .slice(1)
        .every(week => dayOfWeek(week.startDate) === 6),
    ).toBe(true);
    expect(carried.policy.holidayDates).toEqual(holidays);
    expect(carried.policy.closedDates).toEqual(holidays.filter(date => /-(01-01|05-01)$/.test(date)));
    expect(carried.policy.authorizedHolidayDates).toEqual([]);
    expect(carried.policy).toMatchObject({ reviewed: false, reviewedBy: "", validFrom: carried.startDate, validUntil: carried.endDate });
    expect(carried.policy.allowSingleRestDec2026Transition).toBeUndefined();
    expect(allowsSingleRestDecemberTransition(carried, carried.startDate)).toBe(false);

    const prepared = prepareGeneration(carried).input;
    expect(prepared.employees[0]).toMatchObject({ simulationDailyMinutes: 360, fixedImportedShiftId: baseClock.id, shiftIds: [baseClock.id] });
    expect(prepared.assignments.every(day => day.kind === "HOLIDAY" && carried.policy.closedDates.includes(day.date))).toBe(true);
  });
});

describe("herança mensal de um código do Validador", () => {
  beforeEach(() => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "0");
    vi.resetAllMocks();
    dbFake.reset();
    mocks.validator.mockResolvedValue(alternate);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["0", "1"])("herda a escolha persistida com flag %s, sem copiar presença nem usar catálogo 1500+", async flag => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", flag);
    const input = draft("2027-01");
    const result = await inherit(actor, input, previousWithValidatorClock("2026-12"));
    expect(result.employees[0].manualShiftOverrides).toEqual([
      {
        catalogCode: 1160,
        shiftId: "validator-1160",
        markings: alternate.markings,
        effectiveFrom: "2027-01-01",
        effectiveUntil: "2027-01-31",
        continues: true,
      },
    ]);
    expect(result.assignments).toEqual([]);
    expect(escalaInputSchema.safeParse(result).success).toBe(true);
    expect(mocks.validator).toHaveBeenCalledWith(1160, transaction);
    expect(dbFake.execute).toHaveBeenCalledOnce();
    expect(dbFake.execute.mock.invocationCallOrder[0]).toBeLessThan(mocks.validator.mock.invocationCallOrder[0]);
    expect(mocks.global).not.toHaveBeenCalled();
    const february = await inherit(actor, draft("2027-02"), escalaInputSchema.parse(result));
    expect(february.employees[0].manualShiftOverrides).toMatchObject([
      { catalogCode: 1160, effectiveFrom: "2027-02-01", effectiveUntil: "2027-02-28", continues: true },
    ]);
  });

  it.each([
    ["modified-registration", "VALIDATOR_CONTINUITY"],
    ["wrong-duration", "VALIDATOR_CONTINUITY"],
    ["changed-source-shift", "VALIDATOR_CONTINUITY"],
    ["target-closing", "RULES"],
    ["changed-marks", "VALIDATOR_CHANGED"],
    ["removed-code", "VALIDATOR_CHANGED"],
  ] as const)("não aborta o mês por vínculo incompatível e lista a pessoa: %s", async (scenario, reason) => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "1");
    const input = draft("2027-01"),
      previous = previousWithValidatorClock("2026-12");
    if (scenario === "modified-registration") {
      const record = input.employees[0].sourceSchedule;
      if (!record) throw new Error("fixture");
      record.weekday = "08:00-11:00 / 11:15-14:15";
      for (const person of [input.employees[0], previous.employees[0]]) {
        person.originalShiftIds = [baseClock.id];
        person.fixedImportedShiftId = baseClock.id;
      }
    }
    if (scenario === "changed-source-shift") previous.shifts = previous.shifts.filter(shift => shift.id !== "validator-1160");
    if (scenario === "target-closing") input.storeClosingMinutes = 14 * 60;
    if (scenario === "wrong-duration") {
      const person = input.employees[0];
      person.sourceSchedule = undefined;
      previous.employees[0].sourceSchedule = undefined;
      input.shifts = [{ id: baseClock.id, name: "Jornada de 4h", segments: [{ start: 420, end: 660, kind: "WORK" }] }];
    }
    if (scenario === "changed-marks") mocks.validator.mockResolvedValue({ ...alternate, markings: ["08:30", "11:30", "11:45", "14:45"] });
    if (scenario === "removed-code") mocks.validator.mockResolvedValue(null);
    const notInherited: EscalaNotInheritedClock[] = [];
    await expect(inherit(actor, input, previous, undefined, false, notInherited)).resolves.toBe(input);
    expect(notInherited).toEqual([{ registration: input.employees[0].registration, name: input.employees[0].name, reason }]);
    expect(input.employees[0].manualShiftOverrides).toBeUndefined();
  });

  it("uma pessoa incompatível não impede a herança das demais", async () => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "1");
    const input = draft("2027-01"),
      previous = previousWithValidatorClock("2026-12");
    const second = { ...structuredClone(previous.employees[0]), id: "short-2", registration: "0007", name: "Segunda pessoa" };
    previous.employees.push(second);
    input.employees.push({ ...structuredClone(input.employees[0]), id: "short-2", registration: "0007", name: "Segunda pessoa" });
    const changed = input.employees[0];
    if (!changed.sourceSchedule) throw new Error("fixture");
    changed.sourceSchedule = { ...changed.sourceSchedule, code: "99", weekday: "09:00-12:00 / 12:15-15:15" };
    const notInherited: EscalaNotInheritedClock[] = [];
    const result = await inherit(actor, input, previous, undefined, false, notInherited);
    expect(notInherited).toEqual([{ registration: "0006", name: "Pessoa sintética", reason: "VALIDATOR_CONTINUITY" }]);
    expect(result.employees.find(person => person.id === "short")?.manualShiftOverrides).toBeUndefined();
    expect(result.employees.find(person => person.id === "short-2")?.manualShiftOverrides).toMatchObject([
      { catalogCode: 1160, effectiveFrom: "2027-01-01", effectiveUntil: "2027-01-31", continues: true },
    ]);
    expect(escalaInputSchema.safeParse(result).success).toBe(true);
  });

  it("não herda de outra filial, de competência não adjacente nem sem aprovação nominal", async () => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "1");
    const input = draft("2027-01"),
      previous = previousWithValidatorClock("2026-12");
    await expect(inherit(actor, input, { ...previous, branchCode: "07" })).resolves.toBe(input);
    await expect(inherit(actor, input, previousWithValidatorClock("2026-11"))).resolves.toBe(input);
    await expect(inherit({ ...actor, admin: false }, input, previous)).resolves.toBe(input);
    expect(mocks.validator).not.toHaveBeenCalled();
  });

  it.each(["explicit-default", "updated-fpre136"] as const)("preserva a nova base confirmada sem herdar o código anterior: %s", async scenario => {
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "1");
    const input = draft("2027-01"),
      previous = previousWithValidatorClock("2026-12");
    for (const person of [input.employees[0], previous.employees[0]]) {
      person.originalShiftIds = [baseClock.id];
      person.fixedImportedShiftId = baseClock.id;
    }
    if (scenario === "explicit-default") {
      input.employees[0].sourceSchedule = undefined;
      previous.employees[0].sourceSchedule = undefined;
      input.shifts = [
        {
          ...baseClock,
          segments: baseClock.segments.map(segment => ({ ...segment, start: segment.start + 30, end: segment.end + 30 })),
        },
      ];
    }
    if (scenario === "updated-fpre136" && input.employees[0].sourceSchedule) input.employees[0].sourceSchedule.code = "17";
    await expect(inherit(actor, input, previous)).resolves.toBe(input);
    expect(mocks.validator).not.toHaveBeenCalled();
  });
});

describe("precedência da versão publicada ao abrir outra competência", () => {
  const january = () => draft("2027-01");
  const completed = (date: string) => {
    const input = draft("2026-12");
    input.needsRegeneration = false;
    input.assignments = [{ employeeId: "short", date, kind: "OFF" }];
    return input;
  };

  it("usa a publicação preservada para turnos e sugestões, mesmo quando o rascunho está mais atualizado", async () => {
    const published = completed("2026-12-17"),
      current = completed("2026-12-18");
    dbFake.reset();
    dbFake.models.EscalaWorkspace.all.mockResolvedValue([
      {
        id: "month",
        revision: 4,
        status: "DRAFT",
        revisions: [{ revision: 3, approvedPolicyVersionId: "published-policy", input: published, createdAt: new Date("2026-12-19") }],
      },
    ]);
    dbFake.models.EscalaRevision.first.mockResolvedValue({ input: current, approvedPolicyVersionId: "draft-policy" });
    const inherited = await precedingSchedules(db, actor, january());
    expect(inherited).toMatchObject({
      configuration: { revision: 4 },
      clockSource: { revision: 3 },
      patternSource: { revision: 3, status: "PUBLISHED", input: { assignments: published.assignments } },
    });
    expect(dbFake.models.EscalaWorkspace.all).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: actor.tenantId, branchCode: "06" }),
        select: expect.objectContaining({ revisions: expect.objectContaining({ where: { tenantId: actor.tenantId, status: "PUBLISHED" }, take: 1 }) }),
      }),
    );
  });

  it("ainda aceita o rascunho anterior quando nunca houve publicação", async () => {
    const previous = completed("2026-12-18");
    dbFake.reset();
    dbFake.models.EscalaWorkspace.all.mockResolvedValue([{ id: "month", revision: 2, status: "DRAFT", revisions: [] }]);
    dbFake.models.EscalaRevision.first.mockResolvedValue({ input: previous, approvedPolicyVersionId: null });
    expect(await precedingSchedules(db, actor, january())).toMatchObject({
      clockSource: { revision: 2 },
      patternSource: { revision: 2, status: "DRAFT", input: { assignments: previous.assignments } },
    });
  });
});
