import { describe, expect, it } from "vitest";
import { applyRosterChanges } from "@/components/escalas/roster/roster-model";
import { newEmployee, scenarioDefinitionChanged } from "@/components/escalas/workspace/workspace-model";
import { updateSavedScenario } from "../policy/draft-save-policy";
import { generationScenarioBasis, matchesGenerationScenarioBasis } from "./hours-reference";
import { newLegacyInput } from "../calendar/legacy-calendar-test-fixture";
import { applySaturdayClocks, restoreSaturdayClocks, revertSaturdayClocks } from "../rest/saturday-clock";
import type { EscalaAssignment, EscalaInput } from "../types";

const work = (start: number, end: number) => ({ start, end, kind: "WORK" as const });
const friday = "2027-01-08",
  saturday = "2027-01-09";
const day = (date: string): EscalaAssignment => ({ employeeId: "p1", date, kind: "WORK", shiftId: "semana", locked: false });

/** A new month still waiting for its first proposal, for a person whose FPRE136 Saturday clock differs. */
function newPlanning(): EscalaInput {
  const base = newLegacyInput("11", "Loja", "2027-01", 42);
  delete base.visibleMonth;
  return {
    ...base,
    startDate: "2027-01-04",
    endDate: "2027-01-17",
    demands: [],
    assignments: [],
    needsRegeneration: true,
    shifts: [{ id: "semana", name: "Semana", segments: [work(480, 690), { start: 690, end: 810, kind: "BREAK" }, work(810, 1040)] }],
    employees: [
      {
        ...newEmployee(42, "semana"),
        id: "p1",
        registration: "001",
        name: "Pessoa",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-01-01",
        scheduleMode: "TIMED",
        sourceSchedule: {
          report: "FPRE136",
          code: "0001",
          description: "Original",
          weekday: "08:00-11:30 / 13:30-17:20",
          saturday: "08:00-12:00 / 14:00-17:20",
        },
      },
    ],
  };
}

/** Same steps as the server: calculate on one clock per person, then put the Saturday clock back. */
function propose(saved: EscalaInput): EscalaInput {
  const calculated = revertSaturdayClocks(saved);
  return restoreSaturdayClocks(saved, {
    ...calculated,
    needsRegeneration: false,
    generationBasis: generationScenarioBasis(calculated),
    assignments: [day(friday), day(saturday)],
  });
}

describe("proposta com o horário de sábado do FPRE136", () => {
  it("aplicada no planejamento novo não fica desatualizada", () => {
    const previous = newPlanning();
    const applied = updateSavedScenario(propose(previous), previous, false, false);
    expect(applied.shifts).toHaveLength(2);
    expect(applied.needsRegeneration).toBe(false);
    expect(matchesGenerationScenarioBasis(applied)).toBe(true);
  });

  it("gerada de novo sobre a grade já salva também não", () => {
    const stuck = { ...propose(newPlanning()), needsRegeneration: true, generationBasis: undefined };
    const applied = updateSavedScenario(propose(stuck), stuck, false, false);
    expect(applied.needsRegeneration).toBe(false);
  });

  it("marcar ou desmarcar um sábado na grade não muda o cenário", () => {
    const flat = { ...newPlanning(), needsRegeneration: false, assignments: [day(friday)] };
    const prepared = { ...flat, generationBasis: generationScenarioBasis(flat) };
    const marked = applyRosterChanges(prepared, [day(saturday)], false, true);
    expect(marked.shifts).toHaveLength(2);
    expect(scenarioDefinitionChanged(prepared, marked)).toBe(false);
    expect(updateSavedScenario(marked, prepared, false, false).needsRegeneration).toBeFalsy();
    const unmarked = { ...marked, assignments: [day(friday)] };
    expect(scenarioDefinitionChanged(marked, unmarked)).toBe(false);
    expect(updateSavedScenario(unmarked, marked, false, false).needsRegeneration).toBeFalsy();
  });

  it("trocar o horário de referência continua desatualizando", () => {
    const prepared = applySaturdayClocks({ ...propose(newPlanning()) });
    const changed = {
      ...prepared,
      shifts: prepared.shifts.map(shift =>
        shift.id === "semana" ? { ...shift, segments: [work(540, 750), { start: 750, end: 870, kind: "BREAK" as const }, work(870, 1100)] } : shift,
      ),
    };
    expect(scenarioDefinitionChanged(prepared, changed)).toBe(true);
    expect(updateSavedScenario(changed, prepared, false, false).needsRegeneration).toBe(true);
  });
});
