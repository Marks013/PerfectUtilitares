import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dateRange } from "../dates";
import { exportEscalaXlsx } from "../export/export";
import { planScheduleWorkbook, readScheduleWorkbook, workbookClockKeys } from "./schedule-workbook";
import { markingKey } from "../shift-catalog/domain";
import { validateEscala } from "../validation/validation";
import { materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
import type { EscalaAssignment, EscalaShift, EscalaWorkspace } from "../types";

const baseShift: EscalaShift = {
  id: "base",
  name: "base",
  segments: [
    { start: 420, end: 660, kind: "WORK" },
    { start: 660, end: 780, kind: "BREAK" },
    { start: 780, end: 1044, kind: "WORK" },
  ],
};

/** Pessoa com um horário na primeira quinzena e outro na segunda, no mesmo mês. */
function twoClocksInTheMonth(): EscalaWorkspace {
  const input = newInput("07", "Loja sintética", "2026-11", 42);
  input.policy = { ...input.policy, calendarMode: "MANUAL", closedDates: [], holidayDates: [] };
  input.shifts = [baseShift];
  input.employees = [
    withManualShiftOverride(
      {
        ...newEmployee(42, "base"),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-01-01",
        scheduleMode: "TIMED",
      },
      { catalogCode: 1520, shiftId: "catalog-1520", markings: ["08:00", "12:00", "13:00", "17:24"], effectiveFrom: "2026-11-15", effectiveUntil: "2026-11-30" },
    ),
  ];
  const materialized = materializeManualShiftOverrides(input);
  materialized.assignments = dateRange(materialized.startDate, materialized.endDate).map((date): EscalaAssignment => {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    return weekday === 0 || weekday === 6
      ? { employeeId: "p1", date, kind: "OFF", locked: false }
      : { employeeId: "p1", date, kind: "WORK", locked: false, shiftId: date >= "2026-11-15" ? "catalog-1520" : "base" };
  });
  return {
    id: "roundtrip",
    revision: 1,
    status: "DRAFT",
    input: materialized,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-11-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

describe("planilha exportada sem edição volta sem erro", () => {
  it.each(["rest", "both"] as const)("pessoa com dois horários no mês, modo %s", async mode => {
    const workspace = twoClocksInTheMonth();
    const bytes = exportEscalaXlsx(workspace, mode);
    const issues: unknown[] = [];
    const rows = await readScheduleWorkbook(Buffer.from(bytes), workspace.input, issues as never);
    expect(issues).toEqual([]);
    const keys = [...workbookClockKeys(rows).keys()];
    expect(keys).toHaveLength(2);
    expect(keys).toContain(markingKey(["08:00", "12:00", "13:00", "17:24"]));
    const catalog = new Map(keys.map((key, index) => [key, { code: 1500 + index, archived: false }]));
    const planIssues: unknown[] = [];
    const plan = planScheduleWorkbook(workspace.input, rows, catalog, false, planIssues as never);
    expect(planIssues).toEqual([]);
    expect(plan.stats).toMatchObject({ restChanges: 0, clockChanges: 0 });
    // Contrato entre exportação, importação e validação: reimportar sem editar não cria nem some com apontamentos.
    const codes = (input: typeof workspace.input) =>
      validateEscala(input)
        .issues.map(issue => `${issue.severity}:${issue.code}:${issue.date ?? ""}`)
        .sort();
    expect(codes(plan.input)).toEqual(codes(workspace.input));
    expect(plan.input.assignments).toEqual(workspace.input.assignments);
  });
});
