import { newEmployee } from "@/components/escalas/workspace/workspace-model";
import { describe, expect, it } from "vitest";
import { newLegacyInput as newInput } from "../calendar/legacy-calendar-test-fixture";
import { dateRange } from "../dates";
import type { EscalaAssignment, EscalaInput } from "../types";
import { validateEscala, validateSavedEscala } from "./validation";

const work = (date: string): EscalaAssignment => ({ employeeId: "p", date, kind: "WORK", shiftId: "day" });
const rest = (date: string): EscalaAssignment => ({ employeeId: "p", date, kind: "OFF" });

/** Fevereiro/2027 em semanas de domingo: 1º de fevereiro é segunda, na semana que começou em 31/01. */
function february({ published = [31], first = "OFF" as "OFF" | "WORK", pattern = "CONSECUTIVE" as "CONSECUTIVE" | "ANY" } = {}): EscalaInput {
  const input = newInput("08", "Loja", "2027-02", 42);
  Object.assign(input, {
    startDate: "2027-02-01",
    endDate: "2027-02-28",
    visibleMonth: undefined,
    planningWeekStartsOn: "SUNDAY",
    demands: [],
  });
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
  const history = dateRange("2027-01-24", "2027-01-31").map(date => (published.includes(Number(date.slice(8))) ? rest(date) : work(date)));
  input.employees = [
    {
      ...newEmployee(42, "day"),
      id: "p",
      registration: "1",
      name: "Pessoa",
      sector: "Caixa",
      role: "Operador",
      scheduleMode: "TIMED",
      offPattern: pattern,
      history,
      planningHistory: history.map(day => ({ ...day, locked: true })),
    },
  ];
  input.assignments = dateRange(input.startDate, input.endDate).map(date => (date === "2027-02-01" && first === "OFF" ? rest(date) : work(date)));
  return input;
}

const unpaired = (input: EscalaInput) => validateEscala(input).issues.filter(issue => issue.code === "CONSECUTIVE_OFF" && issue.date === "2027-02-01");

describe("folga publicada sozinha na véspera de um período que corta a semana", () => {
  it("exige o par no primeiro dia", () => {
    expect(unpaired(february({ first: "WORK" }))).toEqual([expect.objectContaining({ severity: "ERROR", employeeId: "p" })]);
    expect(unpaired(february())).toEqual([]);
  });

  it("não passa a acusar o que já estava publicado antes da regra", () => {
    const input = february({ first: "WORK" });
    const opening = (published: boolean) =>
      validateSavedEscala(input, published).issues.filter(issue => issue.code === "CONSECUTIVE_OFF" && issue.date === "2027-02-01");
    expect(opening(false)).toHaveLength(1);
    expect(opening(true)).toEqual([]);
  });

  it("não cobra quando o par já existe ou a semana já tem as duas folgas", () => {
    expect(unpaired(february({ first: "WORK", published: [30, 31] }))).toEqual([]);
    expect(unpaired(february({ first: "WORK", published: [] }))).toEqual([]);
  });

  it("não cobra quando outro dia da semana já impõe a segunda folga", () => {
    const fixed = february({ first: "WORK" });
    Object.assign(fixed.employees[0], { offMode: "MIXED", fixedOffDays: [3] });
    const locked = february({ first: "WORK" });
    locked.assignments = locked.assignments.map(day => (day.date === "2027-02-06" ? { ...rest(day.date), locked: true } : day));
    const closed = february({ first: "WORK" });
    closed.policy.closedDates = ["2027-02-03"];
    for (const input of [fixed, locked, closed]) expect(unpaired(input)).toEqual([]);
  });

  it("não cobra quem não tem a exigência nem a geração só de horários", () => {
    expect(unpaired(february({ first: "WORK", pattern: "ANY" }))).toEqual([]);
    const clocks = february({ first: "WORK" });
    clocks.generationMode = "HOURS_ONLY";
    expect(unpaired(clocks)).toEqual([]);
  });
});
