import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dayOfWeek, visibleDates } from "../dates";
import { exportEscalaXlsx } from "../export/export";
import { planScheduleWorkbook, readScheduleWorkbook } from "./schedule-workbook";
import { nearestRowClock } from "./schedule-workbook-planning-rules";
import { escalaInputSchema } from "../schema";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { markingKey } from "../shift-catalog/domain";
import { manualShiftAt, withManualShiftOverride } from "../shift-catalog/manual-override";
import { validateEscala } from "../validation/validation";
import type { EscalaAssignment, EscalaEmployee, EscalaShift, EscalaWorkspace } from "../types";

const base: EscalaShift = {
  id: "base",
  name: "Base",
  segments: [
    { start: 480, end: 720, kind: "WORK" },
    { start: 720, end: 780, kind: "BREAK" },
    { start: 780, end: 1044, kind: "WORK" },
  ],
};
const newer: EscalaShift = {
  id: "novo",
  name: "Novo",
  segments: [
    { start: 540, end: 780, kind: "WORK" },
    { start: 780, end: 840, kind: "BREAK" },
    { start: 840, end: 1104, kind: "WORK" },
  ],
};
const newerMarks: TurnoClockMarks = ["09:00", "13:00", "14:00", "18:24"];
const baseMarks: TurnoClockMarks = ["08:00", "12:00", "13:00", "17:24"];

async function fixture(saved = false) {
  const input = newInput("06", "Filial sintética", "2026-12", 42);
  input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [], closedDates: [] };
  input.shifts = [base, newer];
  let person: EscalaEmployee = {
    ...newEmployee(42, base.id),
    id: "p1",
    registration: "6979",
    name: "Pessoa sintética",
    sector: "Caixa",
    role: "Operador",
    activeFrom: "2026-01-01",
    scheduleMode: "TIMED",
  };
  if (saved)
    person = withManualShiftOverride(person, {
      catalogCode: 1510,
      shiftId: newer.id,
      markings: newerMarks,
      effectiveFrom: "2026-12-14",
      effectiveUntil: "2026-12-20",
    });
  input.employees = [person];
  input.assignments = visibleDates(input).map(
    (date): EscalaAssignment =>
      dayOfWeek(date) < 5
        ? { employeeId: "p1", date, kind: "WORK", shiftId: saved && date >= "2026-12-14" && date <= "2026-12-20" ? newer.id : base.id, locked: false }
        : { employeeId: "p1", date, kind: "OFF", locked: false },
  );
  const workspace: EscalaWorkspace = {
    id: "clock-options",
    revision: 1,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
  const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(workspace, "both")), input);
  // A proposal: the new clock from Monday 14/12 on; Sunday 13/12 is a folga.
  for (const date of visibleDates(input)) if (date >= "2026-12-14" && dayOfWeek(date) < 5) rows[0].clocks.set(date, newerMarks);
  const catalog = new Map([
    [markingKey(newerMarks), { code: 1510, archived: false }],
    [markingKey(baseMarks), { code: 1509, archived: false }],
  ]);
  return { input, rows, catalog };
}

describe("opções de horário na importação da planilha", () => {
  it("começa o horário alterado na data escolhida, mesmo em folga, e o mantém para o próximo planejamento", async () => {
    const { input, rows, catalog } = await fixture();
    const plain = escalaInputSchema.parse(planScheduleWorkbook(input, rows, catalog).input).employees[0];
    expect(plain.manualShiftOverrides?.[0]).toMatchObject({ shiftId: newer.id, effectiveFrom: "2026-12-14" });
    const chosen = escalaInputSchema.parse(planScheduleWorkbook(input, rows, catalog, false, undefined, new Set(), { clockChangeFrom: "2026-12-13" }).input)
      .employees[0];
    expect(chosen.manualShiftOverrides).toEqual([
      expect.objectContaining({
        shiftId: newer.id,
        catalogCode: 1510,
        effectiveFrom: "2026-12-13",
        effectiveUntil: "2026-12-31",
        continues: true,
      }),
    ]);
    expect(manualShiftAt(chosen, "2026-12-13")).toBe(newer.id);
    expect(manualShiftAt(chosen, "2026-12-12")).toBeUndefined();
  });

  it("não puxa a data de alteração sobre um dia com outro horário pedido na planilha", async () => {
    const { input, rows, catalog } = await fixture();
    // 14 a 18/12 mantêm o horário base e o novo horário só começa na semana seguinte.
    for (const date of ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"]) rows[0].clocks.set(date, baseMarks);
    const person = escalaInputSchema.parse(planScheduleWorkbook(input, rows, catalog, false, undefined, new Set(), { clockChangeFrom: "2026-12-13" }).input)
      .employees[0];
    expect(person.manualShiftOverrides?.filter(choice => choice.shiftId === newer.id)).toEqual([expect.objectContaining({ effectiveFrom: "2026-12-21" })]);
  });

  it("remove o horário já salvo na grade antes de importar, sem duplicar o período", async () => {
    const { input, rows, catalog } = await fixture(true);
    expect(input.employees[0].manualShiftOverrides).toHaveLength(1);
    const kept = escalaInputSchema.parse(planScheduleWorkbook(input, rows, catalog, false, undefined, new Set(), { clockChangeFrom: "2026-12-13" }).input)
      .employees[0];
    const cleaned = escalaInputSchema.parse(
      planScheduleWorkbook(input, rows, catalog, false, undefined, new Set(), { clockChangeFrom: "2026-12-13", removeSavedClocks: true }).input,
    ).employees[0];
    expect(cleaned.manualShiftOverrides).toEqual([expect.objectContaining({ shiftId: newer.id, effectiveFrom: "2026-12-13", effectiveUntil: "2026-12-31" })]);
    expect(cleaned.manualShiftOverrides?.length).toBeLessThanOrEqual(kept.manualShiftOverrides?.length ?? 0);
  });

  it("remove todos os horários salvos sem deixar metadados manuais órfãos (a planilha volta ao horário base)", async () => {
    const { input, rows, catalog } = await fixture(true);
    expect(input.employees[0].manualShiftBaseIds).toEqual([base.id]);
    // The only clocks left in the workbook lie outside the saved choice, so cleaning leaves no manual choice at all.
    rows[0].clocks.clear();
    const cleaned = escalaInputSchema.parse(planScheduleWorkbook(input, rows, catalog, false, undefined, new Set(), { removeSavedClocks: true }).input)
      .employees[0];
    expect(cleaned.manualShiftOverrides).toBeUndefined();
    expect(cleaned.manualShiftBaseIds).toBeUndefined();
    expect(cleaned.manualShiftByDate).toBeUndefined();
  });

  const clockErrors = (value: unknown) =>
    validateEscala(escalaInputSchema.parse(value)).issues.filter(issue => issue.code === "SHIFT_NOT_ALLOWED" || issue.code === "MANUAL_SHIFT_OUTSIDE_RANGE");
  const blank = (rows: Awaited<ReturnType<typeof fixture>>["rows"], dates: string[]) => {
    for (const date of dates) {
      rows[0].clocks.delete(date);
      (rows[0].works as Set<string>).delete(date);
    }
  };

  it("célula em branco sobre horário salvo que foi removido segue o horário da linha, sem turno fora da vigência", async () => {
    const { input, rows, catalog } = await fixture(true);
    blank(rows, ["2026-12-15", "2026-12-16", "2026-12-18"]);
    const result = planScheduleWorkbook(input, rows, catalog, false, undefined, new Set(), { removeSavedClocks: true }).input;
    expect(clockErrors(result)).toEqual([]);
    for (const date of ["2026-12-15", "2026-12-16", "2026-12-18"]) {
      const day = result.assignments.find(item => item.date === date);
      expect(day).toMatchObject({ kind: "WORK", shiftId: newer.id });
      expect(manualShiftAt(result.employees[0], date)).toBe(newer.id);
    }
  });

  it("linha sem horário devolve os dias salvos ao horário base", async () => {
    const { input, rows, catalog } = await fixture(true);
    rows[0].clocks.clear();
    const result = planScheduleWorkbook(input, rows, catalog, false, undefined, new Set(), { removeSavedClocks: true }).input;
    expect(clockErrors(result)).toEqual([]);
    expect(result.assignments.find(item => item.date === "2026-12-15")).toMatchObject({ kind: "WORK", shiftId: base.id });
  });

  it("dia bloqueado mantém o horário salvo dele ao remover os demais", async () => {
    const { input, rows, catalog } = await fixture(true);
    input.assignments = input.assignments.map(day => (day.date === "2026-12-16" ? { ...day, locked: true } : day));
    blank(rows, ["2026-12-16"]);
    const result = planScheduleWorkbook(input, rows, catalog, false, undefined, new Set(), { removeSavedClocks: true }).input;
    expect(clockErrors(result)).toEqual([]);
    expect(result.assignments.find(item => item.date === "2026-12-16")).toEqual({
      employeeId: "p1",
      date: "2026-12-16",
      kind: "WORK",
      shiftId: newer.id,
      locked: true,
    });
    expect(manualShiftAt(result.employees[0], "2026-12-16")).toBe(newer.id);
  });

  it("não leva o horário de sábado para um dia de semana sem marcação", () => {
    // 18/12 é sexta e 19/12 é sábado.
    const clocks = new Map([
      ["2026-12-17", baseMarks],
      ["2026-12-19", newerMarks],
    ]);
    const marked = [...clocks.keys()];
    expect(nearestRowClock("2026-12-21", marked, clocks)).toBe(baseMarks);
    expect(nearestRowClock("2026-12-26", marked, clocks)).toBe(newerMarks);
    expect(nearestRowClock("2026-12-14", marked, clocks)).toBe(baseMarks);
    expect(nearestRowClock("2026-12-14", [], clocks)).toBeUndefined();
  });
});
