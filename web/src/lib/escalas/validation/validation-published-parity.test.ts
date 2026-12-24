import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "../../../components/escalas/workspace/workspace-model";
import { addDays } from "../dates";
import { type validateEscala, validateSavedEscala } from "./validation";

/** Uma jornada reduzida de 6h seis dias por semana: antes, a leitura do publicado pulava o preparo operacional da publicação. */
function reducedJourneyMonth() {
  const input = newInput("07", "Teste", "2026-12", 42);
  input.shifts = [...input.shifts, { id: "s6", name: "6h", segments: [{ kind: "WORK", start: 480, end: 840 }] }];
  input.employees = [
    {
      ...newEmployee(42, "s6"),
      id: "p",
      name: "Pessoa",
      registration: "993",
      sector: "Telefonia",
      role: "Telefonista",
      activeFrom: "2020-01-01",
      scheduleMode: "TIMED",
      shiftIds: ["s6"],
    },
  ];
  input.assignments = [];
  for (let date = input.startDate; date <= input.endDate; date = addDays(date, 1)) {
    const sunday = new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
    input.assignments.push(
      sunday ? { employeeId: "p", date, kind: "OFF", locked: false } : { employeeId: "p", date, kind: "WORK", shiftId: "s6", locked: false },
    );
  }
  return input;
}

describe("conferência de um planejamento publicado", () => {
  it("mostra os mesmos impedimentos que a publicação viu, sem impedimentos a mais nem a menos", () => {
    const input = reducedJourneyMonth();
    const atPublication = validateSavedEscala(input);
    const whenReopened = validateSavedEscala(input, true);
    // Só conferências adicionadas depois da publicação ficam de fora na leitura do publicado.
    const lenient = new Set(["VARIABLE_REST_PATTERN_FIXED", "STORE_CLOSING_EXCEEDED"]);
    const errors = (validation: ReturnType<typeof validateEscala>) =>
      validation.issues
        .filter(issue => issue.severity === "ERROR" && !lenient.has(issue.code))
        .map(issue => issue.code)
        .sort();
    expect(errors(whenReopened)).toEqual(errors(atPublication));
    expect(errors(whenReopened)).toContain("WEEKLY_LIMIT");
  });
});
