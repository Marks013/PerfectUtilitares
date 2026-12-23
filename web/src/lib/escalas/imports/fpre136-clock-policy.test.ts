import { describe, expect, it } from "vitest";
import { newInput } from "@/components/escalas/workspace/workspace-model";
import { fpre136ClockPolicy } from "./fpre136-clock-policy";
import { prepareGeneration } from "../generation/generation";
import { paidMinutes } from "../generation/generation-references";
import { adaptCompatibleSchedules } from "../schedule-adaptation";
import type { EscalaEmployee, WeeklyHours } from "../types";

const source = {
  report: "FPRE136",
  code: "001",
  description: "Horário oficial",
  weekday: "08:00-12:00 / 13:00-17:24",
  saturday: "00:00-00:00 / 00:00-00:00",
} as const;

function person(id: string, patch: Partial<EscalaEmployee> = {}): EscalaEmployee {
  return {
    id,
    registration: id,
    name: "Pessoa sintética",
    sector: "Loja",
    role: "Operador",
    weeklyHours: 42,
    weeklyHoursMode: "BRANCH",
    shiftIds: ["oficial"],
    scheduleMode: "TIMED",
    sourceSchedule: source,
    activeFrom: "2026-01-01",
    offMode: "VARIABLE",
    fixedOffDays: [],
    offPattern: "ANY",
    maxConsecutiveSundays: 1,
    preferredOffDays: [],
    historyKnown: false,
    history: [],
    ...patch,
  };
}

const policy = (employees: EscalaEmployee[], defaultWeeklyHours: WeeklyHours = 42) =>
  fpre136ClockPolicy(
    { employees, defaultWeeklyHours },
    employees.map(employee => employee.id),
  );

describe("proteção de horários oficiais do FPRE136", () => {
  it("exige origem global confirmada, mesmo com os mesmos registros FPRE136", () => {
    const input = { employees: [person("001")], defaultWeeklyHours: 42 as const };
    expect(fpre136ClockPolicy(input)).toEqual({ matchingEmployeeIds: new Set(), preserveAll: false });
    expect(fpre136ClockPolicy(input, [])).toEqual({ matchingEmployeeIds: new Set(), preserveAll: false });
    expect(fpre136ClockPolicy(input, ["001"])).toEqual({ matchingEmployeeIds: new Set(["001"]), preserveAll: true });
  });

  it("mantém a sugestão para a referência legada mesmo quando outro colaborador tem fonte oficial", () => {
    const input = { employees: [person("001"), person("legado")], defaultWeeklyHours: 42 as const };
    expect(fpre136ClockPolicy(input, ["001"])).toEqual({ matchingEmployeeIds: new Set(["001"]), preserveAll: false });
  });

  it("preserva carga legada individual e respeita a seleção para modo de filial explícito", () => {
    expect(
      policy([
        person("legado-40", { weeklyHoursMode: undefined, weeklyHours: 40 }),
        person("legado-42", { weeklyHoursMode: undefined }),
        person("filial", { weeklyHoursMode: "BRANCH", weeklyHours: 40 }),
      ]),
    ).toEqual({ matchingEmployeeIds: new Set(["legado-42", "filial"]), preserveAll: false });
  });

  it("confirma 42 horas com sábado explicitamente zerado", () => {
    expect(policy([person("001")])).toEqual({ matchingEmployeeIds: new Set(["001"]), preserveAll: true });
    expect(policy([person("001")], 44).preserveAll).toBe(false);
  });

  it.each(["REST_ONLY", "DAYS_AND_HOURS"] as const)("usa a referência reduzida escolhida na equipe em %s", generationMode => {
    const input = newInput("06", "Filial sintética", "2027-01", 42);
    input.generationMode = generationMode;
    const configured = {
      id: "global-clock-reduzido",
      name: "Horário escolhido",
      segments: [
        { start: 540, end: 780, kind: "WORK" as const },
        { start: 780, end: 795, kind: "BREAK" as const },
        { start: 795, end: 915, kind: "WORK" as const },
      ],
    };
    input.shifts = [configured];
    input.employees = [
      person("001", {
        shiftIds: [configured.id],
        originalShiftIds: [configured.id],
        fixedImportedShiftId: configured.id,
      }),
    ];

    const { input: prepared } = prepareGeneration(input, { officialFpre136EmployeeIds: ["001"] });

    expect(prepared.employees[0]).toMatchObject({
      shiftIds: [configured.id],
      fixedImportedShiftId: configured.id,
      simulationDailyMinutes: 360,
      weeklyHours: 42,
      sourceSchedule: source,
    });
    expect(prepared.shifts).toEqual([configured]);
    expect(fpre136ClockPolicy(input, ["001"])).toEqual({ matchingEmployeeIds: new Set(), preserveAll: false });
  });

  it("mantém disponível o ajuste explícito de 42h oficiais distribuídas em seis dias", () => {
    const timetable = { ...source, weekday: "08:00-12:00 / 13:00-17:00" };
    const old = person("44", { sourceSchedule: { ...timetable, saturday: "08:00-12:00 / 00:00-00:00" } });
    const next = person("42", { sourceSchedule: { ...timetable, saturday: "08:00-10:00 / 00:00-00:00" } });
    expect(policy([old], 42)).toEqual({ matchingEmployeeIds: new Set(), preserveAll: false });
    expect(policy([old], 44)).toEqual({ matchingEmployeeIds: new Set(), preserveAll: false });
    expect(policy([next], 42)).toEqual({ matchingEmployeeIds: new Set(), preserveAll: false });

    const input = newInput("06", "Loja sintética", "2027-01", 42);
    input.policy.compensationAuthorized = true;
    input.employees = [next];
    input.shifts = [
      {
        id: "oficial",
        name: "Horário importado",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1020, kind: "WORK" },
        ],
      },
    ];
    const options = { officialFpre136EmployeeIds: [next.id] };
    expect(() => prepareGeneration({ ...input, generationMode: "REST_ONLY" }, options)).toThrow(
      expect.objectContaining({ code: "ESCALA_REST_ONLY_CLOCK_REQUIRED" }),
    );
    for (const proposed of [
      adaptCompatibleSchedules(input, "BOTH", [next.id]).input,
      prepareGeneration({ ...input, generationMode: "DAYS_AND_HOURS" }, options).input,
      prepareGeneration({ ...input, generationMode: "HOURS_ONLY" }, options).input,
    ]) {
      expect(proposed.employees[0].sourceSchedule).toEqual(next.sourceSchedule);
      expect(proposed.shifts.filter(shift => proposed.employees[0].shiftIds.includes(shift.id)).map(paidMinutes)).toEqual([504]);
    }

    const confirmed = {
      ...input.shifts[0],
      id: "global-clock-escolha",
      segments: input.shifts[0].segments.map((segment, index) => (index === 2 ? { ...segment, end: 1044 } : segment)),
    };
    const withChoice = {
      ...input,
      shifts: [confirmed],
      employees: [{ ...next, shiftIds: [confirmed.id], originalShiftIds: [confirmed.id], fixedImportedShiftId: confirmed.id }],
    };
    expect(fpre136ClockPolicy(withChoice, [next.id]).preserveAll).toBe(true);
    expect(() => prepareGeneration({ ...withChoice, generationMode: "REST_ONLY" }, options)).toThrow(
      expect.objectContaining({ code: "ESCALA_IMPORTED_CLOCK_CONFLICT" }),
    );
    withChoice.policy = {
      ...input.policy,
      collectiveAgreement: {
        source: "Acordo sintético",
        validFrom: "2027-01-01",
        validUntil: "2027-01-31",
        reviewed: true,
        reviewedBy: "Teste",
      },
    };
    expect(prepareGeneration({ ...withChoice, generationMode: "REST_ONLY" }, options).input.employees[0].fixedImportedShiftId).toBe(confirmed.id);
  });

  it.each(["", "08:00-00:00 / 00:00-00:00", "00:00-00:00 / 00:00-00:00 / 00:00-00:00"])("mantém a sugestão disponível com sábado desconhecido %j", saturday => {
    const outcome = policy([person("001", { sourceSchedule: { ...source, saturday } })]);
    expect(outcome).toEqual({ matchingEmployeeIds: new Set(), preserveAll: false });
  });

  it("protege somente os horários confirmados quando a equipe tem origens diferentes", () => {
    const invalid = person("004", { sourceSchedule: { ...source, weekday: "08:00-12:00 / 11:00-16:00" } });
    expect(
      policy([
        person("001"),
        person("002", { sourceSchedule: undefined }),
        person("003", { scheduleMode: "MISSING" }),
        invalid,
        person("005", { weeklyHoursMode: "INDIVIDUAL", weeklyHours: 44 }),
        person("006", { weeklyHoursMode: "INDIVIDUAL" }),
      ]),
    ).toEqual({ matchingEmployeeIds: new Set(["001", "006"]), preserveAll: false });
  });

  it("desconsidera quem já está fora das sugestões de horários", () => {
    const outside = [
      person("002", { planningEnabled: false, sourceSchedule: undefined }),
      person("003", { sector: "Afastados", sourceSchedule: undefined }),
      person("004", { scheduleMode: "UNTIMED", sourceSchedule: undefined }),
      person("005", { role: "Jovem aprendiz", sourceSchedule: undefined }),
      person("006", { sourceSchedule: { ...source, weekday: "08:00-12:00 / 00:00-00:00" } }),
      person("007", { sourceSchedule: undefined, simulationDailyMinutes: 360 }),
    ];
    expect(policy(outside).preserveAll).toBe(false);
    expect(policy([...outside, person("001")]).preserveAll).toBe(true);
  });

  it("considera somente vínculos que cruzam o período do rascunho", () => {
    const employees = [
      person("001"),
      person("002", { activeUntil: "2026-01-31", sourceSchedule: undefined }),
      person("003", { activeFrom: "2026-03-01", sourceSchedule: undefined }),
    ];
    expect(fpre136ClockPolicy({ employees, defaultWeeklyHours: 42, startDate: "2026-02-01", endDate: "2026-02-28" }, ["001"])).toEqual({
      matchingEmployeeIds: new Set(["001"]),
      preserveAll: true,
    });
  });

  it("confirma 42h em janeiro de 2027 conforme as semanas do mês", () => {
    const input = {
      employees: [person("001")],
      defaultWeeklyHours: 42 as const,
      startDate: "2027-01-01",
      endDate: "2027-01-31",
      planningWeekStartsOn: "SUNDAY" as const,
    };
    expect(fpre136ClockPolicy(input, ["001"])).toEqual({ matchingEmployeeIds: new Set(["001"]), preserveAll: true });
  });

  it.each([
    ["2027-12", [480, 504]],
    ["2028-01", [480]],
  ])("prepara as durações efetivas quando há semanas de 40h em %s", (month, expected) => {
    const input = newInput("06", "Filial sintética", month, 42);
    input.generationMode = "DAYS_AND_HOURS";
    input.employees = [person("001", { shiftIds: [] })];
    expect(fpre136ClockPolicy(input, ["001"])).toEqual({ matchingEmployeeIds: new Set(), preserveAll: false });
    const { input: proposal } = prepareGeneration(input, { officialFpre136EmployeeIds: ["001"] });
    const clocks = new Set(proposal.employees[0].shiftIds);
    const minutes = proposal.shifts.filter(shift => clocks.has(shift.id)).map(paidMinutes);
    expect([...new Set(minutes)].sort((a, b) => a - b)).toEqual(expected);
  });

  it("mantém a referência de quem encerra o vínculo antes da primeira semana mais curta", () => {
    const input = {
      employees: [person("short", { activeUntil: "2027-12-11" }), person("whole")],
      defaultWeeklyHours: 42 as const,
      startDate: "2027-12-01",
      endDate: "2027-12-31",
      planningWeekStartsOn: "SUNDAY" as const,
    };
    expect(fpre136ClockPolicy(input, ["short", "whole"])).toEqual({ matchingEmployeeIds: new Set(["short"]), preserveAll: false });
  });
});
