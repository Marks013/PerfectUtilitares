import { newEmployee } from "@/components/escalas/workspace/workspace-model";
import { describe, expect, it } from "vitest";
import { newLegacyInput as newInput } from "../calendar/legacy-calendar-test-fixture";
import { addDays, dateRange, dayOfWeek } from "../dates";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "../types";
import { validateEscala, validateSavedEscala } from "./validation";

const work = (date: string): EscalaAssignment => ({ employeeId: "p", date, kind: "WORK", shiftId: "day" });
const rest = (date: string): EscalaAssignment => ({ employeeId: "p", date, kind: "OFF" });

/** Um mês civil em semanas de domingo, com três semanas publicadas antes dele. */
function civilMonth(startDate: string, endDate: string, rests: string[], person: Partial<EscalaEmployee> = {}): EscalaInput {
  const input = newInput("08", "Loja", startDate.slice(0, 7), 42);
  Object.assign(input, { startDate, endDate, visibleMonth: undefined, planningWeekStartsOn: "SUNDAY", demands: [] });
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
  const history = dateRange(addDays(startDate, -18), addDays(startDate, -1)).map(date => (dayOfWeek(date) >= 5 ? rest(date) : work(date)));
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

/** Abril/2027: a semana de 25/04 a 01/05 é cortada depois de sexta, 30/04, e 01/05 é feriado fechado. */
const april = (rests: string[], person: Partial<EscalaEmployee> = {}) => civilMonth("2027-04-01", "2027-04-30", rests, person);
/** Julho/2026: depois de sexta, 31/07, a semana só tem o sábado comum 01/08. */
const july = (rests: string[], person: Partial<EscalaEmployee> = {}) => civilMonth("2026-07-01", "2026-07-31", rests, person);

const excess = (input: EscalaInput) =>
  validateEscala(input).issues.filter(issue => issue.code === "FIVE_BY_TWO" && issue.date !== undefined && issue.date >= addDays(input.endDate, -6));

describe("semana que o período corta continua com duas folgas", () => {
  it("recusa a terceira folga e aceita até duas", () => {
    expect(excess(april(["2027-04-25", "2027-04-26", "2027-04-29", "2027-04-30"]))).toEqual([
      expect.objectContaining({ severity: "ERROR", employeeId: "p", message: expect.stringContaining("Cabem no máximo 2") }),
    ]);
    expect(excess(april(["2027-04-25", "2027-04-26"]))).toEqual([]);
  });

  it("conta a folga publicada e a folga fixa do período vizinho", () => {
    const published = april(["2027-04-25", "2027-04-26"], { planningFuture: [rest("2027-05-01")] });
    expect(excess(published)).toHaveLength(1);
    // Setembro/2027 termina na quinta; a sexta 01/10, folga fixa, já é uma das duas.
    const fixed = civilMonth("2027-09-01", "2027-09-30", ["2027-09-26", "2027-09-27"], { offMode: "MIXED", fixedOffDays: [4] });
    expect(excess(fixed)).toHaveLength(1);
  });

  it("não passa a acusar o que já estava publicado antes da regra", () => {
    const input = april(["2027-04-25", "2027-04-26", "2027-04-29", "2027-04-30"]);
    // Grade gerada: as folgas vêm sem bloqueio.
    input.assignments = input.assignments.map(day => ({ ...day, locked: false }));
    const lastWeek = (published: boolean) =>
      validateSavedEscala(input, published).issues.filter(issue => issue.code === "FIVE_BY_TWO" && issue.date === "2027-04-25");
    expect(lastWeek(false)).toHaveLength(1);
    expect(lastWeek(true)).toEqual([]);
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
    // 1º de agosto de 2026 é sábado, e a geração não cria folga nesse dia.
    const input = july(["2026-07-26"]);
    input.restRulesVersion = 3;
    expect(excess(input)).toEqual([expect.objectContaining({ severity: "ERROR", message: expect.stringContaining("marque ao menos 2 folgas") })]);
    const fixed = july(["2026-07-26"], { offMode: "MIXED", fixedOffDays: [5] });
    fixed.restRulesVersion = 3;
    expect(excess(fixed)).toEqual([]);
    const enough = july(["2026-07-26", "2026-07-27"]);
    enough.restRulesVersion = 3;
    expect(excess(enough)).toEqual([]);
    // Antes da versão 2 o sábado seguinte ainda pode ser a segunda folga.
    const open = july(["2026-07-26"]);
    open.restRulesVersion = 1;
    expect(excess(open)).toEqual([]);
  });

  it("não trata o feriado fechado depois do período como uma das duas folgas", () => {
    const input = april(["2027-04-25"], { offMode: "MIXED", fixedOffDays: [5] });
    input.restRulesVersion = 3;
    expect(excess(input)).toEqual([expect.objectContaining({ message: expect.stringContaining("marque ao menos 2 folgas") })]);
  });

  it("não cobra a folga de quem não tem a semana inteira de vínculo", () => {
    const leaving = april([], { activeUntil: "2027-04-28" });
    leaving.assignments = leaving.assignments.filter(day => day.date <= "2027-04-28");
    expect(excess(leaving)).toEqual([]);
  });

  it("não cobra a geração só de horários, que preserva a grade salva", () => {
    const input = april(["2027-04-25", "2027-04-26", "2027-04-27"]);
    input.generationMode = "HOURS_ONLY";
    expect(excess(input)).toEqual([]);
  });
});
