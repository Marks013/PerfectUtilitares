import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { escalaInputSchema } from "../schema";
import { workbookIdentityChanges } from "./schedule-workbook-identity";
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

/** Mesma matrícula em dois vínculos: saiu no dia 8, voltou no dia 16 em outro setor e com outro horário. */
function rehiredInTheMonth(): EscalaWorkspace {
  const workspace = twoClocksInTheMonth();
  const input = newInput("07", "Loja sintética", "2026-11", 42);
  input.policy = { ...input.policy, calendarMode: "MANUAL", closedDates: [], holidayDates: [] };
  const later: EscalaShift = {
    id: "tarde",
    name: "tarde",
    segments: [
      { start: 600, end: 840, kind: "WORK" },
      { start: 840, end: 960, kind: "BREAK" },
      { start: 960, end: 1224, kind: "WORK" },
    ],
  };
  input.shifts = [baseShift, later];
  const person = { registration: "0001", name: "Pessoa sintética", role: "Operador", scheduleMode: "TIMED" as const };
  input.employees = [
    {
      ...newEmployee(42, "base"),
      ...person,
      fixedImportedShiftId: "base",
      id: "antigo",
      sector: "Padaria",
      activeFrom: "2026-01-01",
      activeUntil: "2026-11-08",
    },
    { ...newEmployee(42, "tarde"), ...person, fixedImportedShiftId: "tarde", id: "novo", sector: "Caixa", activeFrom: "2026-11-16" },
  ];
  input.assignments = input.employees.flatMap(employee =>
    dateRange(input.startDate, input.endDate)
      .filter(date => date >= employee.activeFrom && (!employee.activeUntil || date <= employee.activeUntil))
      .map((date): EscalaAssignment => {
        const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
        return weekday === 0 || weekday === 6
          ? { employeeId: employee.id, date, kind: "OFF", locked: false }
          : { employeeId: employee.id, date, kind: "WORK", locked: false, shiftId: employee.shiftIds[0] };
      }),
  );
  return { ...workspace, input: escalaInputSchema.parse(input) };
}

/** Repete, no fim da aba Escala, a linha de planilha indicada (sem mudar nada nela). */
function repeatRow(bytes: Uint8Array, line: number) {
  const files = unzipSync(bytes),
    path = "xl/worksheets/sheet1.xml";
  const xml = strFromU8(files[path]);
  const row = xml.match(new RegExp(`<row r="${line}"[\\s\\S]*?</row>`))?.[0];
  if (!row) throw new Error("Fixture sem a linha");
  const copy = row.replace(/r="([A-Z]*)\d+"/g, (_, column) => `r="${column}40"`);
  files[path] = strToU8(xml.replace("</sheetData>", `${copy}</sheetData>`));
  return Buffer.from(zipSync(files));
}

describe("planilha de quem foi recontratado volta sem erro", () => {
  it.each(["rest", "both"] as const)("uma linha por vínculo, modo %s", async mode => {
    const workspace = rehiredInTheMonth();
    const issues: unknown[] = [];
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(workspace, mode)), workspace.input, issues as never);
    expect(issues).toEqual([]);
    expect(rows.map(row => row.employeeId).sort()).toEqual(["antigo", "novo"]);
    expect(workbookIdentityChanges(workspace.input.employees, rows)).toEqual([]);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map((key, index) => [key, { code: 1500 + index, archived: false }]));
    const planIssues: unknown[] = [];
    const plan = planScheduleWorkbook(workspace.input, rows, catalog, false, planIssues as never);
    expect(planIssues).toEqual([]);
    expect(plan.stats).toMatchObject({ people: 2, restChanges: 0, clockChanges: 0 });
    expect(plan.input.assignments).toEqual(workspace.input.assignments);
    expect(plan.input.employees).toEqual(workspace.input.employees);
  });

  it.each([5, 6])("continua recusando a linha %s repetida", async line => {
    const workspace = rehiredInTheMonth();
    const bytes = repeatRow(exportEscalaXlsx(workspace, "rest"), line);
    await expect(readScheduleWorkbook(bytes, workspace.input)).rejects.toThrow(new RegExp(`Linha 40: Matrícula repetida na linha ${line}`));
  });
});
