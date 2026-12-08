import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import { newEmployee } from "@/components/escalas/workspace-model";
import { dayOfWeek, visibleDates } from "./dates";
import { prepareGeneration } from "./generation";
import { allowsSingleRestDecemberTransition } from "./labor-rules";
import { carryMonthlyConfiguration, precedesMonthlyPeriod, precedingMonth } from "./monthly-creation";
import { inheritMonthlyCatalogClocks, precedingSchedules } from "./monthly-creation.server";
import { planningWeeks } from "./planning-calendar";
import { scopedMonthDraft } from "./scoped-month-draft";
import { escalaInputSchema } from "./schema";
import type { EscalaInput } from "./types";

const mocks = vi.hoisted(() => ({ validator: vi.fn(), global: vi.fn(), globalLock: vi.fn() }));
vi.mock("./shift-catalog/validator-registered-clocks", () => ({ getValidatorTurnoClock: mocks.validator }));
vi.mock("./shift-catalog/catalog", () => ({ getActiveTurnoCatalogEntry: mocks.global, lockGlobalTurnoCatalog: mocks.globalLock }));

const actor = { userId: "admin", tenantId: "tenant", admin: true };
const tx = { $executeRaw: vi.fn() };
const db = tx as unknown as Prisma.TransactionClient;
const baseClock = {
  id: "short-base", name: "6h da origem", segments: [
    { start: 420, end: 600, kind: "WORK" as const }, { start: 600, end: 615, kind: "BREAK" as const },
    { start: 615, end: 795, kind: "WORK" as const },
  ],
};
const alternate = { code: 1160, fromValidator: true, name: "08:00 11:00 11:15 14:15",
  markings: ["08:00", "11:00", "11:15", "14:15"] as const };

function draft(month: string): EscalaInput {
  const input = scopedMonthDraft("06", month);
  input.shifts = [baseClock];
  input.employees = [{ ...newEmployee(42, baseClock.id), id: "short", registration: "0006", name: "Pessoa sintética",
    sector: "Loja", role: "Atendente", activeFrom: "2026-12-01",
    scheduleMode: "TIMED", sourceSchedule: { report: "FPRE136", code: "16", description: "Parcial",
      weekday: "07:00-10:00 / 10:15-13:15", saturday: "00:00-00:00" } }];
  return input;
}

function previousWithValidatorClock(month: string): EscalaInput {
  const source = draft(month), person = source.employees[0];
  person.manualShiftOverrides = [{ catalogCode: alternate.code, shiftId: "validator-1160", markings: alternate.markings,
    effectiveFrom: source.startDate, effectiveUntil: source.endDate, continues: true }];
  return source;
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
    const target = draft(month), prior = draft(precedingMonth(month));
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
    expect(carried).toMatchObject({ startDate: `${month}-01`, endDate: `${month}-${days}`,
      planningWeekStartsOn: "SUNDAY", generationMode: "REST_ONLY", storeClosingMinutes: 1200, assignments: [] });
    expect(planningWeeks(carried).flatMap(week => week.dates)).toEqual(visibleDates(carried));
    expect(planningWeeks(carried).slice(1).every(week => dayOfWeek(week.startDate) === 6)).toBe(true);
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
    vi.stubEnv("ESCALAS_VALIDATOR_SHIFT_WRITES", "1");
    vi.resetAllMocks();
    mocks.validator.mockResolvedValue(alternate);
    tx.$executeRaw.mockResolvedValue(0);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("não grava códigos de outro catálogo antes da liberação da escrita", async () => {
    vi.stubEnv("ESCALAS_VALIDATOR_SHIFT_WRITES", "0");
    const result = await inheritMonthlyCatalogClocks(db, actor, draft("2027-01"), previousWithValidatorClock("2026-12"));
    expect(result.employees[0].manualShiftOverrides).toBeUndefined();
    expect(mocks.validator).not.toHaveBeenCalled();
  });

  it("herda a escolha confirmada até o fim do próximo mês, sem copiar presença e sem usar catálogo 1500+", async () => {
    const input = draft("2027-01");
    const result = await inheritMonthlyCatalogClocks(db, actor, input, previousWithValidatorClock("2026-12"));
    expect(result.employees[0].manualShiftOverrides).toEqual([{ catalogCode: 1160, shiftId: "validator-1160",
      markings: alternate.markings, effectiveFrom: "2027-01-01", effectiveUntil: "2027-01-31", continues: true }]);
    expect(result.assignments).toEqual([]);
    expect(escalaInputSchema.safeParse(result).success).toBe(true);
    expect(mocks.validator).toHaveBeenCalledWith(1160, db);
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    expect(mocks.global).not.toHaveBeenCalled();
  });

  it.each(["modified-registration", "wrong-duration", "changed-marks", "removed-code"] as const)("não herda vínculo incompatível: %s", async scenario => {
    const input = draft("2027-01"), previous = previousWithValidatorClock("2026-12");
    if (scenario === "modified-registration") {
      const record = input.employees[0].sourceSchedule;
      if (!record) throw new Error("fixture");
      record.weekday = "08:00-11:00 / 11:15-14:15";
    }
    if (scenario === "wrong-duration") {
      const person = input.employees[0];
      person.sourceSchedule = undefined;
      previous.employees[0].sourceSchedule = undefined;
      input.shifts = [{ id: baseClock.id, name: "Jornada de 4h", segments: [{ start: 420, end: 660, kind: "WORK" }] }];
    }
    if (scenario === "changed-marks") mocks.validator.mockResolvedValue({ ...alternate, markings: ["08:30", "11:30", "11:45", "14:45"] });
    if (scenario === "removed-code") mocks.validator.mockResolvedValue(null);
    expect(await inheritMonthlyCatalogClocks(db, actor, input, previous)).toEqual(input);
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
    const published = completed("2026-12-17"), current = completed("2026-12-18");
    const findMany = vi.fn().mockResolvedValue([{ id: "month", revision: 4, status: "DRAFT", revisions: [{ revision: 3,
      approvedPolicyVersionId: "published-policy", input: published, createdAt: new Date("2026-12-19") }] }]);
    const findUnique = vi.fn().mockResolvedValue({ input: current, approvedPolicyVersionId: "draft-policy" });
    const db = { escalaWorkspace: { findMany }, escalaRevision: { findUnique } } as unknown as Prisma.TransactionClient;
    const inherited = await precedingSchedules(db, actor, january());
    expect(inherited).toMatchObject({
      configuration: { revision: 4 }, clockSource: { revision: 3 },
      publishedPattern: { revision: 3 }, pattern: { assignments: published.assignments },
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tenantId: actor.tenantId, branchCode: "06" }),
      select: expect.objectContaining({ revisions: expect.objectContaining({ where: { tenantId: actor.tenantId, status: "PUBLISHED" }, take: 1 }) }),
    }));
  });

  it("ainda aceita o rascunho anterior quando nunca houve publicação", async () => {
    const previous = completed("2026-12-18");
    const db = { escalaWorkspace: { findMany: vi.fn().mockResolvedValue([{ id: "month", revision: 2, status: "DRAFT", revisions: [] }]) },
      escalaRevision: { findUnique: vi.fn().mockResolvedValue({ input: previous, approvedPolicyVersionId: null }) } } as unknown as Prisma.TransactionClient;
    expect(await precedingSchedules(db, actor, january())).toMatchObject({
      clockSource: { revision: 2 }, publishedPattern: undefined, pattern: { assignments: previous.assignments },
    });
  });
});
