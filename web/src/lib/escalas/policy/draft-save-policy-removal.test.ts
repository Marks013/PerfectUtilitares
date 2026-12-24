import { describe, expect, it } from "vitest";
import { updateSavedScenario } from "./draft-save-policy";
import { generationScenarioBasis, matchesGenerationScenarioBasis } from "../hours/hours-reference";
import { scopedMonthDraft } from "../workspace/scoped-month-draft";
import type { EscalaEmployee, EscalaInput } from "../types";

const person = (id: string, registration: string): EscalaEmployee => ({
  id,
  registration,
  name: `Pessoa ${registration}`,
  sector: "Caixa",
  role: "Operador",
  weeklyHours: 42,
  shiftIds: [],
  activeFrom: "2026-12-01",
  offMode: "VARIABLE",
  fixedOffDays: [],
  offPattern: "ANY",
  maxConsecutiveSundays: 1,
  preferredOffDays: [],
  historyKnown: false,
  history: [],
});

function prepared(): EscalaInput {
  const base = { ...scopedMonthDraft("02", "2026-12"), employees: [person("a", "0001"), person("b", "0002")] };
  return { ...base, needsRegeneration: false, generationBasis: generationScenarioBasis(base) };
}
const without = (input: EscalaInput, id: string): EscalaInput => ({ ...input, employees: input.employees.filter(item => item.id !== id) });

describe("remover uma pessoa do rascunho", () => {
  it("mantém a proposta preparada e recalcula a base para a equipe menor", () => {
    const before = prepared();
    const after = updateSavedScenario(without(before, "b"), before, true, false);
    expect(after.needsRegeneration).toBe(false);
    expect(after.coverageBasis).toBeUndefined();
    expect(matchesGenerationScenarioBasis(after)).toBe(true);
    expect(after.employees.map(item => item.id)).toEqual(["a"]);
  });

  it("continua pedindo nova proposta quando o rascunho já estava desatualizado", () => {
    const before = { ...prepared(), needsRegeneration: true };
    const after = updateSavedScenario(without(before, "b"), before, true, false);
    expect(after).toMatchObject({ needsRegeneration: true, generationBasis: undefined });
  });
});
