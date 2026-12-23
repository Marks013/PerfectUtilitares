import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { expect, it } from "vitest";
import { dateRange } from "../dates";
import type { EscalaIssue } from "../types";
import { validateEscala } from "../validation/validation";
import { weeklyContinuityConflicts } from "./weekly-continuity-feedback";

it("groups only verified cross-month issues per person and points to a date in the current grade", () => {
  const input = newInput("07", "Hiper", "2027-01", 42);
  input.employees = [{ ...newEmployee(42), id: "p1", name: "Pessoa de teste", registration: "0012" }];
  input.policy.closedDates = ["2027-01-01"];
  input.assignments = [{ employeeId: "p1", date: "2027-01-02", kind: "DUTY", locked: false }];
  const issue: EscalaIssue = {
    employeeId: "p1",
    code: "FIVE_BY_TWO",
    severity: "ERROR",
    message: "Falta uma folga.",
    periodStart: "2026-12-27",
    periodEnd: "2027-01-02",
  };
  const list = weeklyContinuityConflicts(input, [
    issue,
    issue,
    { ...issue, code: "WEEKLY_LIMIT", message: "Confira a carga." },
    { ...issue, severity: "WARNING", message: "Ignorar aviso não bloqueante." },
    { ...issue, periodStart: "2027-01-03", periodEnd: "2027-01-09", message: "Não é virada." },
  ]);
  expect(list).toMatchObject([{ employeeId: "p1", date: "2027-01-02", target: "roster" }]);
  expect(list[0].message).toContain("Pessoa de teste (matrícula 0012) · Semana de 27/12/2026 a 02/01/2027.");
  expect(list[0].message).toContain("Confira 02/01/2027 na Grade");
  expect(list[0].message).toContain("Falta uma folga. Confira a carga.");
  expect(list[0].message).not.toMatch(/virada|Ignorar/);
  input.assignments[0].locked = true;
  expect(weeklyContinuityConflicts(input, [issue])[0].message).toContain("Não há dia editável");
});

it("identifies the full week of a proved hours excess even when the current grade has a blank day", () => {
  const input = newInput("07", "Hiper", "2027-01", 42);
  input.planningWeekStartsOn = "SUNDAY";
  input.employees = [
    {
      ...newEmployee(42),
      id: "p1",
      name: "Pessoa de teste",
      registration: "0012",
      planningHistory: [{ employeeId: "p1", date: "2026-12-31", kind: "WORK", shiftId: input.shifts[0].id }],
    },
  ];
  const issue: EscalaIssue = {
    employeeId: "p1",
    code: "WEEKLY_LIMIT",
    severity: "ERROR",
    message: "A carga ultrapassa o saldo disponível.",
    date: "2027-01-01",
    periodEnd: "2027-01-02",
  };
  expect(weeklyContinuityConflicts(input, [issue])[0].message).toContain("Semana de 27/12/2026 a 02/01/2027");
  input.employees[0].planningHistory = [];
  expect(weeklyContinuityConflicts(input, [issue])).toEqual([]);
});

it("points to the published month when its five workdays already exceed a week with a closed holiday", () => {
  const input = newInput("11", "Castelo", "2027-01", 42);
  input.planningWeekStartsOn = "SUNDAY";
  input.policy.calendarMode = "MANUAL";
  input.policy.holidayDates = input.policy.closedDates = input.policy.paidHolidayDates = ["2027-01-01"];
  const employeeId = "p1";
  input.employees = [
    {
      ...newEmployee(42),
      id: employeeId,
      registration: "0123",
      name: "Pessoa de teste",
      sector: "Loja",
      role: "Atendimento",
      activeFrom: "2020-01-01",
      scheduleMode: "UNTIMED",
      shiftIds: [],
      planningHistory: dateRange("2026-12-27", "2026-12-31").map(date => ({ employeeId, date, kind: "DUTY" })),
    },
  ];
  input.assignments = [
    { employeeId, date: "2027-01-01", kind: "HOLIDAY" },
    { employeeId, date: "2027-01-02", kind: "OFF", locked: false },
  ];
  const { issues } = validateEscala(input);
  expect(issues).toContainEqual(expect.objectContaining({ code: "FIVE_BY_TWO", periodStart: "2026-12-27" }));
  const [feedback] = weeklyContinuityConflicts(input, issues);
  expect(feedback?.message).toContain("O período anterior já tem 5 dias de trabalho nesta semana. Alterar 02/01/2027 não resolve o conflito.");
  expect(feedback?.message).not.toContain("único dia sem bloqueio");
});
