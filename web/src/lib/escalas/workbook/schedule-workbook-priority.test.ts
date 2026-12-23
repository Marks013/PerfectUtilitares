import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dateRange } from "../dates";
import { exportEscalaXlsx } from "../export/export";
import { escalaInputSchema } from "../schema";
import { planScheduleWorkbook, readScheduleWorkbook, workbookClockKeys } from "./schedule-workbook";
import { markingKey } from "../shift-catalog/domain";
import { manualAssignmentIssues, manualShiftAt, materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import type { EscalaAssignment, EscalaShift, EscalaWorkspace } from "../types";

function shift(id: string, marks: [number, number, number, number]): EscalaShift {
  const [start, firstEnd, secondStart, end] = marks;
  return {
    id,
    name: id,
    segments: [
      { start, end: firstEnd, kind: "WORK" },
      { start: firstEnd, end: secondStart, kind: "BREAK" },
      { start: secondStart, end, kind: "WORK" },
    ],
  };
}

describe("prioridade dos horários do Excel sobre seleções datadas", () => {
  it("substitui os horários datados de 8h e 9h sem ampliar as opções base nem atravessar trabalho bloqueado", async () => {
    const input = newInput("18", "Filial sintética", "2026-12", 42);
    const ordinaryShort = shift("ordinary-8h", [480, 720, 780, 1020]);
    const ordinaryLong = shift("ordinary-9h", [420, 690, 870, 1140]);
    const previous = shift("previous-dated", [420, 660, 720, 960]);
    const nextShort = shift("next-dated-8h", [540, 780, 840, 1080]);
    const nextLong = shift("next-dated-9h", [480, 750, 930, 1200]);
    const shortMarks: TurnoClockMarks = ["09:00", "13:00", "14:00", "18:00"];
    const longMarks: TurnoClockMarks = ["08:00", "12:30", "15:30", "20:00"];
    const locked = "2026-12-18",
      importedDates = dateRange("2026-12-16", "2026-12-19");
    input.policy = { ...input.policy, calendarMode: "MANUAL", closedDates: [], holidayDates: [] };
    input.mixed42Sectors = ["Caixa"];
    input.shifts = [ordinaryShort, ordinaryLong, previous, nextShort, nextLong];
    input.employees = [
      withManualShiftOverride(
        {
          ...newEmployee(42, [ordinaryShort.id, ordinaryLong.id]),
          id: "p1",
          registration: "0001",
          name: "Pessoa sintética",
          sector: "Caixa",
          role: "Operador",
          activeFrom: "2026-12-01",
          scheduleMode: "TIMED",
        },
        { catalogCode: 1510, shiftId: previous.id, markings: ["07:00", "11:00", "12:00", "16:00"], effectiveFrom: "2026-12-14", effectiveUntil: "2026-12-21" },
      ),
    ];
    input.assignments = dateRange("2026-12-14", "2026-12-21").map(
      (date): EscalaAssignment => ({
        employeeId: "p1",
        date,
        kind: "WORK",
        shiftId: previous.id,
        locked: date === locked,
      }),
    );
    const current = materializeManualShiftOverrides(input),
      original = structuredClone(current);
    const source = structuredClone(current);
    source.scheduleWorkbookDates = importedDates;
    source.assignments = source.assignments.map(day =>
      importedDates.includes(day.date) ? { ...day, shiftId: day.date === "2026-12-17" ? nextLong.id : nextShort.id, locked: false } : day,
    );
    const workspace: EscalaWorkspace = {
      id: "mixed-priority",
      revision: 1,
      status: "DRAFT",
      input: source,
      canEdit: true,
      canPublish: false,
      updatedAt: "2026-12-01",
      validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
    };
    const parts = unzipSync(exportEscalaXlsx(workspace, "both")),
      grid = "xl/worksheets/sheet1.xml";
    const proposed =
      "Varia no mês: T1511 09:00-13:00 / 14:00-18:00 — Aplicado: 16/12/2026; 18/12/2026 a 19/12/2026" +
      " | T1512 08:00-12:30 / 15:30-20:00 — Aplicado: 17/12/2026";
    const xml = strFromU8(parts[grid]);
    const changed = xml
      .replace(/<c r="[A-Z]+5"[^>]*><is><t[^>]*>ESCALAS_CLOCK_V1:[^<]+<\/t><\/is><\/c>/u, "")
      .replace(/(<c r="E5"[^>]*><is><t[^>]*>)[^<]*(<\/t>)/u, (_, before, after) => `${before}${proposed}${after}`);
    expect(changed).not.toBe(xml);
    parts[grid] = strToU8(changed);
    const rows = await readScheduleWorkbook(Buffer.from(zipSync(parts)), current);
    expect(rows[0]).toMatchObject({ dates: importedDates, legacyClock: true });
    expect([...workbookClockKeys(rows).keys()].sort()).toEqual([markingKey(shortMarks), markingKey(longMarks)].sort());
    const catalog = new Map([
      [markingKey(shortMarks), { code: 1511, archived: false }],
      [markingKey(longMarks), { code: 1512, archived: false }],
    ]);

    const plan = planScheduleWorkbook(current, rows, catalog);
    const result = escalaInputSchema.parse(plan.input),
      person = result.employees[0];
    expect(plan.manualClockChoices).toEqual([]);
    expect(plan.stats).toMatchObject({ clockChanges: 3, restChanges: 0, preserved: 1 });
    expect(person.shiftIds).toEqual([ordinaryShort.id, ordinaryLong.id]);
    expect(person.manualShiftBaseIds).toEqual([ordinaryShort.id, ordinaryLong.id]);
    expect(person.manualShiftOverrides?.filter(choice => choice.catalogCode !== 1510)).toEqual([
      expect.objectContaining({ shiftId: nextShort.id, markings: shortMarks, effectiveFrom: "2026-12-16", effectiveUntil: "2026-12-16" }),
      expect.objectContaining({ shiftId: nextLong.id, markings: longMarks, effectiveFrom: "2026-12-17", effectiveUntil: "2026-12-17" }),
      expect.objectContaining({ shiftId: nextShort.id, markings: shortMarks, effectiveFrom: "2026-12-19", effectiveUntil: "2026-12-19" }),
    ]);
    for (const [date, expected] of [
      ["2026-12-16", nextShort.id],
      ["2026-12-17", nextLong.id],
      ["2026-12-19", nextShort.id],
    ]) {
      expect(result.assignments.find(day => day.date === date)).toMatchObject({ kind: "WORK", shiftId: expected, locked: false });
      expect(person.manualShiftByDate?.[date]).toBe(expected);
    }
    for (const date of ["2026-12-14", "2026-12-15", locked, "2026-12-20", "2026-12-21"]) {
      expect(result.assignments.find(day => day.date === date)).toEqual(original.assignments.find(day => day.date === date));
      expect(manualShiftAt(person, date)).toBe(previous.id);
    }
    expect(manualAssignmentIssues(result, original.assignments)).toEqual([]);
    expect(current).toEqual(original);
  });
});
