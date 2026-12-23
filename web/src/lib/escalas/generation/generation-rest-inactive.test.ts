import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dateRange } from "../dates";
import { matchesRestOnlyReferences, prepareGeneration } from "./generation";

function fixture(month: string, official: boolean) {
  const input = newInput("06", "Filial sintética", month, 42);
  input.generationMode = "REST_ONLY";
  input.shifts = [
    {
      id: "legacy",
      name: "Horário antigo",
      segments: [
        { start: 480, end: 700, kind: "WORK" },
        { start: 700, end: 760, kind: "BREAK" },
        { start: 760, end: 980, kind: "WORK" },
      ],
    },
    {
      id: "compatible",
      name: "Horário preparado",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1044, kind: "WORK" },
      ],
    },
  ];
  const absent = {
    ...newEmployee(42, "legacy"),
    id: "absent",
    registration: "01",
    name: "Pessoa afastada",
    sector: "Caixa",
    scheduleMode: "TIMED" as const,
    activeFrom: input.startDate,
    activeUntil: input.endDate,
    ...(official
      ? {
          sourceSchedule: {
            report: "FPRE136" as const,
            code: "042",
            description: "Jornada em cinco dias",
            weekday: "08:00-12:00 / 13:00-17:24",
            saturday: "00:00-00:00 / 00:00-00:00",
          },
          originalShiftIds: ["legacy"],
          fixedImportedShiftId: "legacy",
        }
      : {}),
  };
  input.employees = [
    absent,
    {
      ...newEmployee(42, "compatible"),
      id: "active",
      registration: "02",
      name: "Pessoa ativa",
      sector: "Caixa",
      scheduleMode: "TIMED",
      activeFrom: input.startDate,
    },
  ];
  input.assignments = dateRange(absent.activeFrom, absent.activeUntil).map(date => ({
    employeeId: absent.id,
    date,
    kind: "ABSENCE",
    locked: true,
    absenceSource: "MANUAL",
  }));
  return { input, absent, officialFpre136EmployeeIds: official ? [absent.id] : [] };
}

describe("referências em propostas só de folgas durante afastamentos", () => {
  it.each([
    ["2027-01", false],
    ["2027-02", true],
    ["2027-06", false],
  ])("preserva todo o afastamento e a referência salva em %s", (month, official) => {
    const { input, absent, officialFpre136EmployeeIds } = fixture(month, official);
    const { input: proposal } = prepareGeneration(input, { officialFpre136EmployeeIds });
    expect(proposal.employees.find(person => person.id === absent.id)).toMatchObject({
      shiftIds: absent.shiftIds,
      scheduleMode: "TIMED",
      activeFrom: absent.activeFrom,
      activeUntil: absent.activeUntil,
    });
    expect(proposal.assignments.filter(day => day.employeeId === absent.id)).toEqual(input.assignments);
    expect(matchesRestOnlyReferences(proposal, input.assignments, undefined, officialFpre136EmployeeIds)).toBe(true);
  });

  it.each([
    [false, "ESCALA_REST_ONLY_CLOCK_REQUIRED"],
    [true, "ESCALA_IMPORTED_CLOCK_CONFLICT"],
  ])("ainda exige horário válido se restar dia sem afastamento (FPRE136 oficial = %s)", (official, code) => {
    const { input, absent, officialFpre136EmployeeIds } = fixture("2027-01", official);
    input.assignments = input.assignments.filter(day => day.date !== "2027-01-12");
    input.assignments.push({ employeeId: absent.id, date: "2027-01-12", kind: "OFF", locked: true });
    expect(() => prepareGeneration(input, { officialFpre136EmployeeIds })).toThrow(expect.objectContaining({ code }));
  });

  it("limita a conferência de afastamento aos dias de vínculo no planejamento", () => {
    const { input, absent, officialFpre136EmployeeIds } = fixture("2027-01", false);
    absent.activeFrom = "2027-01-05";
    absent.activeUntil = "2027-01-25";
    input.assignments = input.assignments.filter(day => day.date >= absent.activeFrom && day.date <= absent.activeUntil);
    const { input: proposal } = prepareGeneration(input, { officialFpre136EmployeeIds });
    expect(proposal.assignments.filter(day => day.employeeId === absent.id)).toEqual(input.assignments);
  });
});
