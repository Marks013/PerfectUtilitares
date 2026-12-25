import { newEmployee } from "@/components/escalas/workspace/workspace-model";
import { describe, expect, it } from "vitest";
import { newLegacyInput as newInput } from "../calendar/legacy-calendar-test-fixture";
import { dateRange } from "../dates";
import type { EscalaAssignment, EscalaInput } from "../types";
import { validateEscala } from "./validation";

/** Semana de 9 a 15/11/2026 com três dias de afastamento, para quem tem folgas consecutivas obrigatórias. */
function week(rests: number[]): EscalaInput {
  const input = newInput("08", "Loja", "2026-11", 42);
  Object.assign(input, { startDate: "2026-11-09", endDate: "2026-11-15", visibleMonth: undefined, demands: [] });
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
  input.employees = [
    {
      ...newEmployee(42, "day"),
      id: "p",
      registration: "1",
      name: "Pessoa",
      sector: "Caixa",
      role: "Operador",
      scheduleMode: "TIMED",
      offPattern: "CONSECUTIVE",
    },
  ];
  input.assignments = dateRange(input.startDate, input.endDate).map((date): EscalaAssignment => {
    const day = Number(date.slice(8));
    if (day <= 11) return { employeeId: "p", date, kind: "ABSENCE", absenceSource: "MANUAL" };
    return rests.includes(day) ? { employeeId: "p", date, kind: "OFF" } : { employeeId: "p", date, kind: "WORK", shiftId: "day" };
  });
  return input;
}
const consecutive = (input: EscalaInput) => validateEscala(input).issues.filter(issue => issue.code.startsWith("CONSECUTIVE_OFF"));

describe("folga isolada em semana com uma ou três folgas", () => {
  it("avisa sem bloquear a folga sozinha", () => {
    expect(consecutive(week([13]))).toEqual([
      expect.objectContaining({ code: "CONSECUTIVE_OFF_ISOLATED", severity: "WARNING", employeeId: "p", date: "2026-11-13" }),
    ]);
  });

  it("avisa só a folga que sobra ao lado de um par", () => {
    expect(consecutive(week([12, 14, 15])).map(issue => issue.date)).toEqual(["2026-11-12"]);
  });

  it("não avisa folgas vizinhas nem quem não tem a exigência", () => {
    expect(consecutive(week([13, 14, 15]))).toEqual([]);
    const free = week([13]);
    free.employees[0].offPattern = "ANY";
    expect(consecutive(free)).toEqual([]);
  });
});
