import { describe, expect, it } from "vitest";
import { coverageBasis, proposeAutomaticCoverage } from "../generation/automatic-coverage";
import { competingRestCoverageZeros } from "../rest/competing-rest-coverage";
import { analyzeCoverage } from "../staffing/coverage-analysis";
import { buildCoveragePresence, coverageAt } from "../staffing/coverage-presence";
import { dateRange } from "../dates";
import { findGenerationConflicts } from "../generation/generation-conflicts";
import { newLegacyInput } from "../calendar/legacy-calendar-test-fixture";
import { analyzeOperational } from "../staffing/operational-analysis";
import { trainingCoverageExclusions } from "./training-coverage";
import type { EscalaInput, EscalaTrainingTransfer } from "../types";
import { validateEscala } from "../validation/validation";
import { validateCoverage } from "../validation/validation-coverage";

const first = "2026-11-02";
const next = "2026-11-03";
const end = "2026-11-08";
function training(direction: EscalaTrainingTransfer["direction"] = "OUTBOUND"): EscalaTrainingTransfer {
  return {
    id: "training-1",
    direction,
    peerWorkspaceId: "destino",
    peerBranchCode: "02",
    employeeId: "e1",
    registration: "0001",
    employeeName: "Pessoa teste",
    startDate: first,
    endDate: first,
    days: [{ date: first, kind: "WORK", clockLabel: "08:00–17:00", paidMinutes: 480 }],
  };
}

function fixture(): EscalaInput {
  const input = newLegacyInput("01", "Origem", "2026-11", 40);
  Object.assign(input, { startDate: first, endDate: end, visibleMonth: undefined, defaultWeeklyHours: 40 });
  input.policy.closedDates = [];
  input.shifts = [
    {
      id: "day",
      name: "Turno teste",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1020, kind: "WORK" },
      ],
    },
  ];
  input.employees = [
    {
      id: "e1",
      registration: "0001",
      name: "Pessoa teste",
      sector: "Loja",
      role: "Cargo teste",
      weeklyHours: 40,
      shiftIds: ["day"],
      activeFrom: "2020-01-01",
      offMode: "VARIABLE",
      fixedOffDays: [],
      offPattern: "ANY",
      maxConsecutiveSundays: 2,
      preferredOffDays: [],
      historyKnown: false,
      history: [],
    },
  ];
  input.assignments = dateRange(first, end).map((date, index) =>
    index < 5 ? { employeeId: "e1", date, locked: true, kind: "WORK", shiftId: "day" } : { employeeId: "e1", date, kind: "OFF" },
  );
  input.demands = [];
  return input;
}

describe("treinamento não fornece cobertura, mas conserva jornada na grade", () => {
  it("envia somente trabalho de saída, deduplica e não exclui espelho ou folga", () => {
    const outbound = { ...training(), endDate: next, days: [...training().days, { date: next, kind: "OFF" as const }] };
    const duty = { ...training(), employeeId: "e2", startDate: next, endDate: next, days: [{ date: next, kind: "DUTY" as const }] };
    expect(trainingCoverageExclusions({ trainingTransfers: [outbound, outbound, training("INBOUND"), duty] })).toEqual([
      { employeeId: "e1", date: first },
      { employeeId: "e2", date: next },
    ]);
    expect(trainingCoverageExclusions({})).toEqual([]);
  });

  it("não credita o turno de treino nem a sua madrugada; a escala original continua intacta", () => {
    const input = fixture();
    input.shifts.push({ id: "night", name: "Virada", segments: [{ start: 1200, end: 1560, kind: "WORK" }] });
    input.assignments[0].shiftId = "night";
    const reference = buildCoveragePresence(input);
    expect(coverageAt(reference, first, "Loja", 1200)).toHaveLength(1);
    expect(coverageAt(reference, next, "Loja", 0)).toHaveLength(1);
    const trained = {
      ...input,
      trainingTransfers: [
        {
          ...training(),
          endDate: next,
          days: [
            { ...training().days[0], clockLabel: "20:00–02:00", paidMinutes: 360 },
            { ...training().days[0], date: next },
          ],
        },
      ],
    };
    const presence = buildCoveragePresence(trained);
    expect(coverageAt(presence, first, "Loja", 1200)).toHaveLength(0);
    expect(coverageAt(presence, next, "Loja", 0)).toHaveLength(0);
    expect(coverageAt(presence, next, "Loja", 480)).toHaveLength(0);
    expect(coverageAt(presence, "2026-11-04", "Loja", 480)).toHaveLength(1);
    const day = analyzeOperational(trained, { dates: [first] }).days[0];
    expect(day).toMatchObject({ knownWorkPersonMinutes: 0, counts: { workTimed: 0, presentTimed: 0, off: 0, absence: 0 }, shiftGroups: [] });
    expect(trained.assignments[0]).toEqual({ employeeId: "e1", date: first, locked: true, kind: "WORK", shiftId: "night" });
  });

  it("aponta o desfalque confirmado semanal sem criar uma folga", () => {
    const input = fixture();
    input.demands = input.assignments.slice(0, 5).flatMap(({ date }, index) =>
      [
        [480, 720],
        [780, 1020],
      ].map(([start, end]) => ({
        id: `demanda-${index}-${start}`,
        date,
        sector: "Loja",
        role: "Cargo teste",
        start,
        end,
        minimum: 1,
      })),
    );
    expect(findGenerationConflicts(input)).toEqual([]);
    const trained = { ...input, trainingTransfers: [training()] };
    expect(findGenerationConflicts(trained)).toEqual([
      expect.objectContaining({
        code: "COVERAGE_WEEKLY_CAPACITY",
        message: expect.stringContaining("32h00"),
      }),
    ]);
    expect(validateCoverage(trained).issues).toContainEqual(expect.objectContaining({ code: "COVERAGE_DEFICIT", date: first }));
    const result = analyzeCoverage(trained, trained, { dates: [first] });
    expect(result.sectors[0]).toMatchObject({ status: "READY", knownWorkPersonMinutes: 0, confirmed: { deficitPersonMinutes: 480 } });
    expect(validateEscala(trained).summaries[0]).toMatchObject({ workedMinutes: 2400, workDays: 5, offDays: 2 });
    expect(trained.assignments).toEqual(input.assignments);
  });

  it("tira uma oportunidade da estimação da semana e invalida o fingerprint gravado", () => {
    const input = fixture(),
      prior = proposeAutomaticCoverage(input);
    const trained = { ...prior, trainingTransfers: [training()] };
    const after = proposeAutomaticCoverage(trained);
    expect(coverageBasis(input)).not.toBe(coverageBasis(trained));
    expect(after.demands.find(demand => demand.date === first)?.minimum).toBe(0);
    expect(after.demands.reduce((sum, demand) => sum + demand.minimum * (demand.end - demand.start), 0)).toBe(4 * 480);
    expect(trained.assignments).toEqual(prior.assignments);
  });

  it("não esconde um setor sem atendimento atrás do trabalho de treinamento", () => {
    const input = fixture();
    input.employees.push(...["e2", "e3"].map(id => ({ ...input.employees[0], id })));
    input.assignments.push(...["e2", "e3"].map(employeeId => ({ employeeId, date: first, kind: "OFF" as const })));
    expect(competingRestCoverageZeros(input).size).toBe(0);
    expect(competingRestCoverageZeros({ ...input, trainingTransfers: [training()] }).size).toBe(2);
  });
});
