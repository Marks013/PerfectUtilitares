import { newEmployee } from "@/components/escalas/workspace/workspace-model";
import { describe, expect, it } from "vitest";
import { newLegacyInput as newInput } from "../calendar/legacy-calendar-test-fixture";
import { dateRange, dayOfWeek } from "../dates";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "../types";
import { validateEscala } from "./validation";

const work = (date: string): EscalaAssignment => ({ employeeId: "p", date, kind: "WORK", shiftId: "day" });
const rest = (date: string): EscalaAssignment => ({ employeeId: "p", date, kind: "OFF" });

/** Abril/2027 em semanas de domingo: a semana de 25/04 a 01/05 é cortada depois de sexta, 30/04. */
function april(rests: string[], person: Partial<EscalaEmployee> = {}): EscalaInput {
  const input = newInput("08", "Loja", "2027-04", 42);
  Object.assign(input, { startDate: "2027-04-01", endDate: "2027-04-30", visibleMonth: undefined, planningWeekStartsOn: "SUNDAY", demands: [] });
  input.shifts = [
    {
      id: "day",
      name: "Diurno",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1044, kind: "WORK" },
      ],
    },
  ];
  const history = dateRange("2027-03-14", "2027-03-31").map(date => (dayOfWeek(date) >= 5 ? rest(date) : work(date)));
  input.employees = [
    {
      ...newEmployee(42, "day"),
      id: "p",
      registration: "1",
      name: "Pessoa",
      sector: "Caixa",
      role: "Operador",
      scheduleMode: "TIMED",
      offPattern: "ANY",
      history,
      planningHistory: history.map(day => ({ ...day, locked: true })),
      ...person,
    },
  ];
  input.assignments = dateRange(input.startDate, input.endDate).map(date => (rests.includes(date) ? rest(date) : work(date)));
  return input;
}

const excess = (input: EscalaInput) => validateEscala(input).issues.filter(issue => issue.code === "FIVE_BY_TWO" && issue.date === "2027-04-25");

describe("semana que o período corta continua com duas folgas", () => {
  it("recusa a terceira folga e aceita até duas", () => {
    expect(excess(april(["2027-04-25", "2027-04-26", "2027-04-29", "2027-04-30"]))).toEqual([
      expect.objectContaining({ severity: "ERROR", employeeId: "p", message: expect.stringContaining("Cabem no máximo 2") }),
    ]);
    expect(excess(april(["2027-04-25", "2027-04-26"]))).toEqual([]);
  });

  it("conta a folga publicada e a folga fixa do período vizinho", () => {
    const published = april(["2027-04-25", "2027-04-26"], { planningFuture: [rest("2027-05-01")] });
    const fixed = april(["2027-04-25", "2027-04-26"], { offMode: "MIXED", fixedOffDays: [5] });
    for (const input of [published, fixed]) expect(excess(input)).toHaveLength(1);
  });

  it("mantém as folgas bloqueadas e não deixa somar outra", () => {
    const locked = ["2027-04-26", "2027-04-28", "2027-04-30"];
    const input = april(locked);
    input.assignments = input.assignments.map(day => (day.kind === "OFF" ? { ...day, locked: true } : day));
    expect(excess(input)).toEqual([]);
    input.assignments = input.assignments.map(day => (day.date === "2027-04-27" ? rest(day.date) : day));
    expect(excess(input)).toHaveLength(1);
  });

  it("o afastamento substitui um dia sem abrir outra folga", () => {
    const input = april(["2027-04-25", "2027-04-26", "2027-04-27"]);
    input.assignments = input.assignments.map(day => (day.date === "2027-04-29" ? { ...rest(day.date), kind: "ABSENCE" as const } : day));
    expect(excess(input)).toHaveLength(1);
  });

  it("cobra aqui a folga que os dias seguintes não comportam", () => {
    // 1º de maio de 2027 é sábado, e a geração não cria folga nesse dia.
    const input = april(["2027-04-25"]);
    input.restRulesVersion = 3;
    expect(excess(input)).toEqual([expect.objectContaining({ severity: "ERROR", message: expect.stringContaining("marque ao menos 2 folgas") })]);
    const fixed = april(["2027-04-25"], { offMode: "MIXED", fixedOffDays: [5] });
    fixed.restRulesVersion = 3;
    expect(excess(fixed)).toEqual([]);
    const enough = april(["2027-04-25", "2027-04-26"]);
    enough.restRulesVersion = 3;
    expect(excess(enough)).toEqual([]);
    // Antes da versão 2 o sábado seguinte ainda pode ser a segunda folga.
    const open = april(["2027-04-25"]);
    open.restRulesVersion = 1;
    expect(excess(open)).toEqual([]);
  });

  it("não cobra a geração só de horários, que preserva a grade salva", () => {
    const input = april(["2027-04-25", "2027-04-26", "2027-04-27"]);
    input.generationMode = "HOURS_ONLY";
    expect(excess(input)).toEqual([]);
  });
});
