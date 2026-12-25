import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { describe, expect, it } from "vitest";
import { inheritStandingHolidayRest } from "./holiday-rest-standing";
import type { EscalaEmployee, EscalaInput } from "../types";

const person = (registration: string, extra: Partial<EscalaEmployee> = {}): EscalaEmployee => ({
  ...newEmployee(42),
  id: `p-${registration}`,
  registration,
  name: "Pessoa sintética",
  sector: "Loja",
  role: "Operador",
  activeFrom: "2026-01-01",
  scheduleMode: "UNTIMED",
  ...extra,
});
function month(value: string, people: EscalaEmployee[], closed: string[] = []): EscalaInput {
  const input = newInput("07", "Loja sintética", value, 42);
  return {
    ...input,
    employees: people,
    policy: { ...input.policy, calendarMode: "MANUAL", holidayDates: closed, closedDates: closed, paidHolidayDates: closed },
  };
}

describe("folga permanente em feriado entre meses", () => {
  const source = month("2026-11", [person("1", { holidayRestStanding: true }), person("2")]);

  it("herda a liberação e confirma só os feriados fechados vazios de quem foi liberado, de um mês publicado", () => {
    const target = month("2026-12", [person("1"), person("2")], ["2026-12-25"]);
    const next = inheritStandingHolidayRest(target, source, "PUBLISHED");
    expect(next.employees.map(item => item.holidayRestStanding)).toEqual([true, undefined]);
    expect(next.assignments).toEqual([{ employeeId: "p-1", date: "2026-12-25", kind: "HOLIDAY", holidayRestApproved: true }]);
  });

  it("no fim de semana fixo herda a liberação, mas só confirma o feriado de sábado", () => {
    const target = month("2026-12", [person("1")], ["2026-12-25", "2026-12-26"]);
    target.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    const next = inheritStandingHolidayRest(target, source, "PUBLISHED");
    expect(next.employees[0].holidayRestStanding).toBe(true);
    expect(next.assignments).toEqual([{ employeeId: "p-1", date: "2026-12-26", kind: "HOLIDAY", holidayRestApproved: true }]);
  });

  it("não sobrescreve afastamento nem marcação existente no feriado", () => {
    const target = month("2026-12", [person("1")], ["2026-12-25"]);
    target.assignments = [{ employeeId: "p-1", date: "2026-12-25", kind: "ABSENCE", absenceSource: "MANUAL" }];
    expect(inheritStandingHolidayRest(target, source, "PUBLISHED").assignments).toEqual(target.assignments);
  });

  it("não herda de rascunho, de outra filial, de pessoa inativa nem após desativação explícita", () => {
    const target = month("2026-12", [person("1")], ["2026-12-25"]);
    expect(inheritStandingHolidayRest(target, source, "DRAFT")).toBe(target);
    expect(inheritStandingHolidayRest({ ...target, branchCode: "08" }, source, "PUBLISHED").assignments).toEqual([]);
    const off = month("2026-12", [person("1", { holidayRestStanding: false })], ["2026-12-25"]);
    expect(inheritStandingHolidayRest(off, source, "PUBLISHED")).toBe(off);
    const ended = month("2026-12", [person("1", { activeUntil: "2026-11-01" })], ["2026-12-25"]);
    expect(inheritStandingHolidayRest(ended, source, "PUBLISHED").assignments).toEqual([]);
  });

  it("não cobre pessoa realocada no feriado", () => {
    const target = month("2026-12", [person("1")], ["2026-12-25"]);
    target.trainingTransfers = [
      {
        id: "t",
        direction: "OUTBOUND",
        peerWorkspaceId: "x",
        peerBranchCode: "08",
        employeeId: "p-1",
        registration: "1",
        employeeName: "Pessoa",
        startDate: "2026-12-24",
        endDate: "2026-12-26",
        days: [],
      },
    ];
    expect(inheritStandingHolidayRest(target, source, "PUBLISHED").assignments).toEqual([]);
  });
});
