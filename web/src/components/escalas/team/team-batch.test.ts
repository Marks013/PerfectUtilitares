import { describe, expect, it } from "vitest";
import { batchFixedRest, batchPlanning, batchSummary, batchWeeklyHours } from "./team-batch";
import { newEmployee, newInput } from "../workspace/workspace-model";

function team(branch = "07") {
  const input = newInput(branch, "Filial sintética", "2026-12", 42);
  const person = (id: string, registration: string, extra = {}) => ({
    ...newEmployee(42),
    id,
    registration,
    name: `Pessoa ${id}`,
    sector: "Caixa",
    role: "Operadora",
    activeFrom: "2026-01-01",
    scheduleMode: "UNTIMED" as const,
    ...extra,
  });
  input.employees = [person("a", "01"), person("b", "02"), person("c", "03", { sector: "Afastados" })];
  return input;
}
const all = new Set(["a", "b", "c"]);

describe("ações em lote da equipe", () => {
  it("aplica a carga semanal só às pessoas marcadas e nunca ao setor administrativo", () => {
    const input = team();
    const result = batchWeeklyHours(input, new Set(["a", "c"]), 44);
    expect(result).toMatchObject({ changed: 1, skipped: [] });
    expect(result.input.employees.map(person => person.weeklyHours)).toEqual([44, 42, 42]);
    expect(result.input.employees[0].weeklyHoursMode).toBe("INDIVIDUAL");
    expect(result.input.employees[1]).toBe(input.employees[1]);
  });

  it("fixa, mantém ou devolve cada folga ao rodízio", () => {
    const fixed = batchFixedRest(team(), all, [1, "keep"]);
    expect(fixed.changed).toBe(2);
    expect(fixed.input.employees[0]).toMatchObject({ offMode: "MIXED", fixedOffDays: [1] });
    const cleared = batchFixedRest(fixed.input, all, ["rotation", "keep"]);
    expect(cleared.input.employees[0]).toMatchObject({ offMode: "VARIABLE", fixedOffDays: [] });
    const untouched = team();
    expect(batchFixedRest(untouched, all, ["keep", "keep"]).input).toBe(untouched);
  });

  it("deixa como está quem ficaria com o mesmo dia duas vezes e diz o nome", () => {
    const first = batchFixedRest(team(), new Set(["a"]), [2, "keep"]).input;
    const result = batchFixedRest(first, all, ["keep", 2]);
    expect(result.skipped).toEqual(["Pessoa a"]);
    expect(result.changed).toBe(1);
    expect(batchSummary("Folgas fixas aplicadas", result)).toBe("Folgas fixas aplicadas: 1 pessoa. Ficaram como estavam, confira em Configurar: Pessoa a.");
  });

  it("recusa três descansos onde o domingo é fechado", () => {
    expect(batchFixedRest(team("02"), all, [1, 3]).skipped).toEqual(["Pessoa a", "Pessoa b"]);
    expect(batchFixedRest(team("02"), all, [1, 6]).changed).toBe(2);
  });

  it("tira da escala com o motivo e devolve depois", () => {
    const out = batchPlanning(team(), new Set(["b"]), false);
    expect(out.input.employees[1]).toMatchObject({ planningEnabled: false, planningExclusionReason: "Não incluído manualmente nesta proposta." });
    const back = batchPlanning(out.input, new Set(["b"]), true);
    expect(back.input.employees[1]).toMatchObject({ planningEnabled: true });
    expect(back.input.employees[1].planningExclusionReason).toBeUndefined();
    expect(batchSummary("Incluídas nesta escala", batchPlanning(back.input, new Set(["b"]), true))).toBe("Nenhum cadastro mudou.");
  });
});
