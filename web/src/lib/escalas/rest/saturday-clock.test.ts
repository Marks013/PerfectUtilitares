import { describe, expect, it } from "vitest";
import { ESCALA_CAPABILITIES } from "../access/permissions";
import { manualRosterKey } from "../roster/manual-roster-edit";
import { assertEscalaOperationalInput } from "../policy/operational-input-policy";
import {
  applySaturdayClocks,
  isSaturdayClockDay,
  restoreCheckedSaturdayClocks,
  restoreSaturdayClocks,
  revertSaturdayClocks,
  saturdayClock,
  withWeekdayClockOnSaturdays,
} from "./saturday-clock";
import { applyRosterChanges } from "@/components/escalas/roster/roster-model";
import { manualAssignmentIssues } from "../shift-catalog/manual-override";
import { planScheduleWorkbook } from "../workbook/schedule-workbook";
import { newLegacyInput as newInput } from "../calendar/legacy-calendar-test-fixture";
import { newEmployee } from "@/components/escalas/workspace/workspace-model";
import { prepareGeneration } from "../generation/generation";
import { escalaInputSchema } from "../schema";
import { validateEscala } from "../validation/validation";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "../types";
import type { TurnoClockMarks } from "../shift-catalog/contracts";

const work = (start: number, end: number) => ({ start, end, kind: "WORK" as const });
const weekdayShift: EscalaShift = { id: "semana", name: "Semana", segments: [work(480, 690), { start: 690, end: 810, kind: "BREAK" }, work(810, 1040)] };
const weekdayMarks: TurnoClockMarks = ["08:00", "11:30", "13:30", "17:20"];
const saturdayMarks: TurnoClockMarks = ["08:00", "12:00", "14:00", "17:20"];
// 2027-01-09 is a Saturday.
const friday = "2027-01-08",
  saturday = "2027-01-09";

function input(assignments: EscalaAssignment[] = [], saturdayReference = "08:00-12:00 / 14:00-17:20"): EscalaInput {
  const base = newInput("08", "Loja", "2027-01", 42);
  delete base.visibleMonth;
  return {
    ...base,
    startDate: "2027-01-04",
    endDate: "2027-01-17",
    generationMode: "DAYS_AND_HOURS",
    demands: [],
    assignments,
    shifts: [weekdayShift],
    employees: [
      {
        ...newEmployee(42, "semana"),
        id: "p1",
        registration: "001",
        name: "Pessoa",
        sector: "Caixa",
        role: "Operador",
        weeklyHoursMode: "BRANCH",
        scheduleMode: "TIMED",
        activeFrom: "2026-01-01",
        sourceSchedule: {
          report: "FPRE136",
          code: "0001",
          description: "Original",
          weekday: "08:00-11:30 / 13:30-17:20",
          saturday: saturdayReference,
        },
      },
    ],
  };
}
const employee = (saturdayReference?: string): EscalaEmployee => input([], saturdayReference).employees[0];
const day = (date: string, shiftId = "semana", locked = false): EscalaAssignment => ({ employeeId: "p1", date, kind: "WORK", shiftId, locked });
const marksOn = (value: EscalaInput, date: string) => {
  const shift = value.shifts.find(item => item.id === value.assignments.find(entry => entry.date === date)?.shiftId);
  return shift?.segments.filter(segment => segment.kind === "WORK").map(segment => [segment.start, segment.end]);
};
const saturdayGeometry = [
    [480, 720],
    [840, 1040],
  ],
  weekdayGeometry = [
    [480, 690],
    [810, 1040],
  ];

describe("horário de sábado do FPRE136", () => {
  it("vale só para a mesma duração com marcações diferentes", () => {
    expect(saturdayClock(employee())).toMatchObject({ saturday: saturdayMarks, weekday: weekdayMarks });
    expect(saturdayClock(employee("08:00-12:00 / 00:00-00:00"))).toBeUndefined();
    expect(saturdayClock(employee("00:00-00:00 / 00:00-00:00"))).toBeUndefined();
    expect(saturdayClock(employee("08:00-11:30 / 13:30-17:20"))).toBeUndefined();
  });

  it("aplica no sábado sem ampliar os turnos da pessoa e volta ao horário único", () => {
    const flat = input([day(friday), day(saturday)]);
    const applied = applySaturdayClocks(flat);
    expect(marksOn(applied, friday)).toEqual(weekdayGeometry);
    expect(marksOn(applied, saturday)).toEqual(saturdayGeometry);
    expect(applied.employees[0].shiftIds).toEqual(["semana"]);
    expect(applySaturdayClocks(applied)).toBe(applied);
    expect(revertSaturdayClocks(applied)).toEqual(flat);
    const shifts = new Map(applied.shifts.map(shift => [shift.id, shift]));
    expect(isSaturdayClockDay(applied.employees[0], applied.assignments[1], shifts)).toBe(true);
    expect(validateEscala(applied).issues.filter(issue => issue.code === "SHIFT_NOT_ALLOWED" || issue.code === "INPUT_INVALID")).toEqual([]);
  });

  it("preserva dia bloqueado e devolve intacto o sábado já salvo", () => {
    const locked = input([day(saturday, "semana", true)]);
    expect(applySaturdayClocks(locked)).toBe(locked);
    const saved = applySaturdayClocks(input([day(saturday)]));
    const lockedSaved = { ...saved, assignments: saved.assignments.map(entry => ({ ...entry, locked: true })) };
    expect(restoreSaturdayClocks(lockedSaved, revertSaturdayClocks(lockedSaved)).assignments).toEqual(lockedSaved.assignments);
  });

  it("aplica ao marcar trabalho na grade", () => {
    const next = applyRosterChanges(input(), [day(saturday)], false, true);
    expect(marksOn(next, saturday)).toEqual(saturdayGeometry);
  });

  it("lê os dois horários da planilha como o padrão da pessoa", () => {
    const [row] = withWeekdayClockOnSaturdays(input(), [
      {
        registration: "001",
        clocks: new Map([
          [friday, weekdayMarks],
          [saturday, saturdayMarks],
        ]),
      },
    ]);
    expect([...row.clocks.values()]).toEqual([weekdayMarks, weekdayMarks]);
  });

  it.each([
    ["o horário da semana", weekdayMarks],
    ["os dois horários", saturdayMarks],
  ] as const)("importa a planilha com %s no sábado", (_label, onSaturday) => {
    const plan = planScheduleWorkbook(
      input(),
      [
        {
          line: 2,
          registration: "001",
          dates: [friday, saturday],
          rests: new Set(),
          duties: new Set(),
          works: new Set([friday, saturday]),
          held: new Set(),
          workDates: new Set([friday, saturday]),
          clocks: new Map([
            [friday, weekdayMarks],
            [saturday, onSaturday],
          ]),
        },
      ],
      new Map(),
    );
    expect(marksOn(plan.input, friday)).toEqual(weekdayGeometry);
    expect(marksOn(plan.input, saturday)).toEqual(saturdayGeometry);
    expect(plan.input.employees[0].manualShiftOverrides?.every(choice => choice.markings.join() === weekdayMarks.join())).toBe(true);
    expect(manualAssignmentIssues(plan.input)).toEqual([]);
    expect(escalaInputSchema.safeParse(plan.input).success).toBe(true);
    const again = planScheduleWorkbook(
      plan.input,
      [
        {
          line: 2,
          registration: "001",
          dates: [friday, saturday],
          rests: new Set(),
          duties: new Set(),
          works: new Set([friday, saturday]),
          held: new Set(),
          workDates: new Set([friday, saturday]),
          clocks: new Map([
            [friday, weekdayMarks],
            [saturday, onSaturday],
          ]),
        },
      ],
      new Map(),
    );
    expect(again.stats.clockChanges).toBe(0);
    expect(marksOn(again.input, saturday)).toEqual(saturdayGeometry);
  });

  it("a geração calcula com um horário por pessoa e devolve o sábado no fim", () => {
    const saved = applySaturdayClocks(input([day(friday), day(saturday)]));
    const flat = revertSaturdayClocks(saved);
    const prepared = prepareGeneration(flat).input;
    const result = restoreSaturdayClocks(saved, { ...prepared, assignments: flat.assignments });
    expect(marksOn(result, friday)).toEqual(weekdayGeometry);
    expect(marksOn(result, saturday)).toEqual(saturdayGeometry);
    expect(escalaInputSchema.safeParse(result).success).toBe(true);
  });

  it("aceita a marcação de um operador na grade sem tratar o sábado como edição dos turnos da filial", () => {
    const before = input();
    const after = applyRosterChanges(before, [day(saturday)], false, true);
    expect(() =>
      assertEscalaOperationalInput(before, after, ESCALA_CAPABILITIES, false, false, false, new Set([manualRosterKey(day(saturday))])),
    ).not.toThrow();
  });

  it("mantém o horário da semana quando o de sábado quebraria o descanso entre jornadas", () => {
    const proposal = input([day(saturday)]);
    const result = restoreCheckedSaturdayClocks(proposal, proposal, value => ({
      ...validateEscala(value),
      issues:
        marksOn(value, saturday)?.[0][1] === 720
          ? [{ code: "INTER_SHIFT_REST", severity: "ERROR" as const, message: "Descanso", employeeId: "p1", date: saturday }]
          : [],
    }));
    expect(marksOn(result.input, saturday)).toEqual(weekdayGeometry);
    expect(result.validation.issues).toEqual([]);
  });
});
