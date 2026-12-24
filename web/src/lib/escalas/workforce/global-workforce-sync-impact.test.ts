import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dateRange, dayOfWeek } from "../dates";
import { withFixedRestSlots } from "../rest/fixed-rest";
import { planWorkforceDraftUpdate } from "./global-workforce-sync-impact";
import { matchesGenerationScenarioBasis } from "../hours/hours-reference";
import type { EscalaAssignment, EscalaShift } from "../types";

const ordinary: EscalaShift = {
  id: "ordinary",
  name: "Horário salvo",
  segments: [
    { start: 480, end: 720, kind: "WORK" },
    { start: 720, end: 780, kind: "BREAK" },
    { start: 780, end: 1020, kind: "WORK" },
  ],
};
const later: EscalaShift = {
  id: "later",
  name: "Horário da base",
  segments: ordinary.segments.map(part => ({ ...part, start: part.start + 30, end: part.end + 30 })),
};
const day = "2027-02-08";
const work: EscalaAssignment = { employeeId: "e1", date: day, kind: "WORK", shiftId: ordinary.id, locked: false };
const rest: EscalaAssignment = { employeeId: "e1", date: "2027-02-10", kind: "OFF", locked: true };

function fixture() {
  const input = newInput("06", "BIG", "2027-02", 40);
  input.shifts = [ordinary];
  input.employees = [
    {
      ...newEmployee(40, ordinary.id),
      id: "e1",
      registration: "0001",
      name: "Pessoa",
      activeFrom: "2027-02-01",
      sector: "Caixa",
      role: "Cargo",
      scheduleMode: "TIMED",
    },
  ];
  input.assignments = [work, rest];
  return input;
}

describe("impacto de atualizar apenas o necessário", () => {
  it("mantém a grade completa utilizável após mudar apenas o cargo", () => {
    const before = fixture();
    before.policy = { ...before.policy, calendarMode: "MANUAL", closedDates: [], holidayDates: [] };
    before.employees = [
      withFixedRestSlots(before.employees[0], [
        { enabled: true, weekday: 5 },
        { enabled: true, weekday: 6 },
      ]),
    ];
    before.assignments = dateRange(before.startDate, before.endDate).map(date => (dayOfWeek(date) >= 5 ? { ...rest, date, locked: false } : { ...work, date }));
    const projected = { ...before, needsRegeneration: true, employees: [{ ...before.employees[0], role: "Novo cargo" }] };
    const { input, impact } = planWorkforceDraftUpdate(before, projected);
    expect(impact).toMatchObject({ updatedEmployees: 1, changedDays: 0, pendingDays: 0 });
    expect(input.assignments).toEqual(before.assignments);
    expect(input.needsRegeneration).toBe(false);
    expect(matchesGenerationScenarioBasis(input)).toBe(true);
  });

  it("confere o cargo sem alterar dias e aponta apenas pendências novas", () => {
    const before = fixture();
    const employee = before.employees[0];
    const projected = {
      ...before,
      employees: [
        { ...employee, role: "Outro cargo" },
        { ...employee, id: "new", registration: "0002", activeFrom: "2027-02-27" },
      ],
    };
    const result = planWorkforceDraftUpdate(before, projected);
    expect(result.input.assignments).toEqual([work, rest]);
    expect(result.impact).toEqual({
      addedEmployees: 1,
      removedEmployees: 0,
      updatedEmployees: 1,
      addedAbsences: 0,
      removedAbsences: 0,
      changedDays: 0,
      pendingDays: 2,
    });
  });

  it("continua marcando trabalho quando a única mudança necessária é um horário confirmado", () => {
    const before = fixture();
    const projected = {
      ...before,
      shifts: [ordinary, later],
      assignments: [rest],
      employees: [{ ...before.employees[0], shiftIds: [later.id], fixedImportedShiftId: later.id, originalShiftIds: [later.id] }],
    };
    const result = planWorkforceDraftUpdate(before, projected);
    expect(result.input.assignments).toEqual([{ ...work, shiftId: later.id }, rest]);
    expect(result.impact).toMatchObject({ pendingDays: 0, changedDays: 1 });
    expect(before.assignments).toEqual([work, rest]);
  });

  it("recusa apagar presença por um horário que termina após o fechamento", () => {
    const before = fixture();
    const tooLate = { ...later, segments: later.segments.map(part => ({ ...part, start: part.start + 180, end: part.end + 180 })) };
    const projected = {
      ...before,
      shifts: [ordinary, tooLate],
      assignments: [rest],
      employees: [{ ...before.employees[0], shiftIds: [tooLate.id], fixedImportedShiftId: tooLate.id }],
    };
    expect(() => planWorkforceDraftUpdate(before, projected)).toThrow(expect.objectContaining({ code: "ESCALA_WORKFORCE_DRAFT_CONFLICT" }));
  });

  it("limita a substituição por afastamento ou encerramento às datas afetadas", () => {
    const before = fixture();
    const absence: EscalaAssignment = { employeeId: work.employeeId, date: work.date, kind: "ABSENCE" };
    const projected = { ...before, assignments: [absence, rest] };
    expect(planWorkforceDraftUpdate(before, projected).impact).toMatchObject({ addedAbsences: 1, removedAbsences: 0, changedDays: 1, pendingDays: 0 });
    expect(planWorkforceDraftUpdate(projected, { ...projected, assignments: [rest] }).impact).toMatchObject({
      addedAbsences: 0,
      removedAbsences: 1,
      changedDays: 1,
      pendingDays: 1,
    });
    const ended = { ...before, employees: [{ ...before.employees[0], activeUntil: "2027-02-07" }], assignments: [] };
    expect(planWorkforceDraftUpdate(before, ended).input.assignments).toEqual([]);
  });

  it("lista o que a admissão e o desligamento retiram, sem nomes", () => {
    const before = fixture();
    const ended = { ...before, employees: [{ ...before.employees[0], activeUntil: "2027-02-09" }], assignments: [work] };
    expect(planWorkforceDraftUpdate(before, ended).impact.employmentChanges).toEqual([
      {
        employeeId: "e1",
        registration: "0001",
        left: false,
        activeFrom: "2027-02-01",
        activeUntil: "2027-02-09",
        removedDays: 1,
        firstDate: rest.date,
        lastDate: rest.date,
      },
    ]);
    expect(planWorkforceDraftUpdate(before, { ...before, employees: [], assignments: [] }).impact.employmentChanges).toEqual([
      { employeeId: "e1", registration: "0001", left: true, removedDays: 2, firstDate: day, lastDate: rest.date },
    ]);
  });
});
