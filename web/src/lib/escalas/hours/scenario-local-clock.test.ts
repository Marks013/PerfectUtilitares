import { describe, expect, it } from "vitest";
import { newEmployee, newInput, scenarioDefinitionChanged } from "../../../components/escalas/workspace/workspace-model";
import { generationScenarioBasis, matchesGenerationScenarioBasis } from "./hours-reference";
import { updateSavedScenario } from "../policy/draft-save-policy";
import { materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
import type { EscalaInput } from "../types";

function fixture(): EscalaInput {
  const value = newInput("02", "Teste", "2026-11", 42);
  value.startDate = "2026-11-02";
  value.endDate = "2026-11-08";
  value.shifts = [
    {
      id: "day",
      name: "Referência",
      segments: [
        { start: 420, end: 660, kind: "WORK" },
        { start: 660, end: 720, kind: "BREAK" },
        { start: 720, end: 984, kind: "WORK" },
      ],
    },
  ];
  value.employees = [
    {
      ...newEmployee(42, "day"),
      id: "person",
      name: "Pessoa de teste",
      registration: "1",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2020-01-01",
      scheduleMode: "TIMED",
    },
  ];
  value.assignments = [{ employeeId: "person", date: "2026-11-03", kind: "WORK", shiftId: "day" }];
  value.needsRegeneration = false;
  return value;
}
const choice = {
  catalogCode: 1500,
  shiftId: "catalog-1500",
  markings: ["08:00", "12:00", "13:00", "17:24"] as [string, string, string, string],
  effectiveFrom: "2026-11-03",
  effectiveUntil: "2026-11-05",
};
function withManualClock(base: EscalaInput): EscalaInput {
  return materializeManualShiftOverrides({ ...base, employees: [withManualShiftOverride(base.employees[0], choice)] });
}

describe("horário manual de uma pessoa é ajuste local do cenário", () => {
  it("mantém a base do cenário ao escolher um horário manual", () => {
    const base = fixture();
    base.generationBasis = generationScenarioBasis(base);
    const edited = withManualClock(base);
    expect(edited.shifts.some(shift => shift.id === "catalog-1500")).toBe(true);
    expect(generationScenarioBasis(edited)).toBe(base.generationBasis);
    expect(matchesGenerationScenarioBasis({ ...edited, generationBasis: base.generationBasis })).toBe(true);
  });

  it("não liga a regeneração, no cliente nem ao salvar no servidor", () => {
    const base = fixture();
    base.generationBasis = generationScenarioBasis(base);
    const edited = { ...withManualClock(base), generationBasis: base.generationBasis };
    expect(scenarioDefinitionChanged(base, edited)).toBe(false);
    const saved = updateSavedScenario(edited, base, false, false);
    expect(saved.needsRegeneration).toBe(false);
    expect(saved.generationBasis).toBe(base.generationBasis);
  });

  it("continua exigindo regeração quando a referência ou a equipe mudam", () => {
    const base = fixture();
    base.generationBasis = generationScenarioBasis(base);
    const edited = { ...withManualClock(base), generationBasis: base.generationBasis };
    const referenceChanged = {
      ...edited,
      shifts: edited.shifts.map(shift =>
        shift.id === "day"
          ? {
              ...shift,
              segments: [
                { start: 420, end: 660, kind: "WORK" as const },
                { start: 660, end: 720, kind: "BREAK" as const },
                { start: 720, end: 1000, kind: "WORK" as const },
              ],
            }
          : shift,
      ),
    };
    expect(scenarioDefinitionChanged(edited, referenceChanged)).toBe(true);
    expect(updateSavedScenario(referenceChanged, edited, false, false).needsRegeneration).toBe(true);
    const added = { ...edited, employees: [...edited.employees, { ...edited.employees[0], id: "other", registration: "2" }] };
    expect(scenarioDefinitionChanged(edited, added)).toBe(true);
    expect(updateSavedScenario(added, edited, false, false).needsRegeneration).toBe(true);
  });
});
