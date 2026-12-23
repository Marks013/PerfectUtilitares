import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { workbookHolidayRestBaseline } from "./schedule-workbook-holiday-rest";
import type { EscalaAssignment, EscalaInput } from "../types";

const holiday = "2026-12-25";
const removal = { employeeId: "p1", date: holiday };

function fixture() {
  const before = newInput("06", "Filial sintética", "2026-12", 42);
  before.policy = { ...before.policy, calendarMode: "MANUAL", holidayDates: [holiday], closedDates: [holiday], paidHolidayDates: [holiday] };
  before.scheduleWorkbookDates = ["2026-12-24", holiday];
  before.employees = [
    {
      ...newEmployee(42),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "UNTIMED",
    },
  ];
  before.assignments = [
    { employeeId: "p1", date: "2026-12-24", kind: "DUTY", locked: false },
    { employeeId: "p1", date: holiday, kind: "HOLIDAY", locked: true, holidayRestApproved: true },
  ];
  const after = structuredClone(before);
  after.assignments = after.assignments.map(({ holidayRestApproved: _approval, ...day }) => day);
  return { before, after };
}

describe("retirada canônica da exceção de feriado pela planilha", () => {
  it("retira somente a aprovação indicada e conserva o bloqueio e a base dos demais dias", () => {
    const { before, after } = fixture(),
      original = structuredClone(before);
    after.assignments[0].kind = "OFF";
    const baseline = workbookHolidayRestBaseline(before, after, [removal]);
    expect(baseline.assignments).toEqual([original.assignments[0], { employeeId: "p1", date: holiday, kind: "HOLIDAY", locked: true }]);
    expect(before).toEqual(original);
    expect(after.assignments[0].kind).toBe("OFF");
  });

  it.each([{ kind: "OFF" }, { locked: false }, { shiftId: "turno-forjado" }, { holidayRestApproved: true }] satisfies Partial<EscalaAssignment>[])(
    "rejeita alteração adicional na atribuição do feriado: %j",
    change => {
      const { before, after } = fixture();
      after.assignments[1] = { ...after.assignments[1], ...change };
      expect(() => workbookHolidayRestBaseline(before, after, [removal])).toThrow();
    },
  );

  it("rejeita retirada de uma atribuição inexistente e autorização adicional para outra data", () => {
    const { before, after } = fixture();
    const missing = { ...after, assignments: after.assignments.filter(day => day.date !== holiday) };
    expect(() => workbookHolidayRestBaseline(before, missing, [removal])).toThrow();
    expect(() => workbookHolidayRestBaseline(before, after, [removal, { employeeId: "p1", date: "2026-12-24" }])).toThrow();
    expect(() => workbookHolidayRestBaseline(before, after, [{ ...removal, employeeId: "p2" }])).toThrow();
  });

  it("rejeita a retirada fora dos dias importados ou do vínculo ativo", () => {
    const { before, after } = fixture();
    expect(() => workbookHolidayRestBaseline(before, { ...after, scheduleWorkbookDates: ["2026-12-24"] }, [removal])).toThrow();
    const inactive = { ...before, employees: before.employees.map(person => ({ ...person, activeUntil: "2026-12-24" })) };
    expect(() => workbookHolidayRestBaseline(inactive, after, [removal])).toThrow();
  });

  it("mantém o feriado vinculado a treinamento protegido", () => {
    const { before, after } = fixture();
    const trainingTransfers: EscalaInput["trainingTransfers"] = [
      {
        id: "treinamento-01",
        direction: "OUTBOUND",
        peerWorkspaceId: "outra-escala",
        peerBranchCode: "18",
        employeeId: "p1",
        registration: "0001",
        employeeName: "Pessoa sintética",
        startDate: holiday,
        endDate: holiday,
        days: [{ date: holiday, kind: "HOLIDAY" }],
      },
    ];
    expect(() => workbookHolidayRestBaseline({ ...before, trainingTransfers }, { ...after, trainingTransfers }, [removal])).toThrow();
  });
});
