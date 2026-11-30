import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { visibleDates } from "./dates";
import { exportEscalaXlsx } from "./export";
import { bindWorkbookCatalog, planScheduleWorkbook, readScheduleWorkbook, workbookClockKeys } from "./schedule-workbook";
import { manualShiftAt, withManualShiftOverride } from "./shift-catalog/manual-override";
import type { EscalaAssignment, EscalaWorkspace } from "./types";

function fixture(): EscalaWorkspace {
  const input = newInput("06", "Loja sintética", "2026-12", 42), shiftId = input.shifts[0].id;
  input.employees = [{ ...newEmployee(42, shiftId), id: "person-1", registration: "0001", name: "Pessoa sintética",
    sector: "Caixa", role: "Operador", activeFrom: "2026-12-01", scheduleMode: "TIMED" }];
  input.policy.closedDates = ["2026-12-25"];
  input.policy.holidayDates = ["2026-12-25"];
  input.assignments = visibleDates(input).map((date): EscalaAssignment => {
    const day = { employeeId: "person-1", date };
    if (date === "2026-12-25") return { ...day, kind: "HOLIDAY", locked: true };
    if (date === "2026-12-10") return { ...day, kind: "ABSENCE", absenceSource: "MANUAL", locked: true };
    if (["2026-12-07", "2026-12-14"].includes(date)) return { ...day, kind: "OFF", locked: false };
    return { ...day, kind: "WORK", shiftId, locked: date === "2026-12-11" };
  });
  return { id: "xlsx-round-trip", revision: 3, status: "DRAFT", input, canEdit: true, canPublish: false, updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null } };
}

function changeCell(bytes: Uint8Array, date: number, previous: RegExp, next: string) {
  const files = unzipSync(bytes), path = "xl/worksheets/sheet1.xml";
  const xml = strFromU8(files[path]);
  const row = /<c r="B(\d+)"[^>]*><is><t[^>]*>0001<\/t>/.exec(xml)?.[1];
  if (!row) throw new Error("Fixture: matrícula não encontrada na aba Escala");
  const column = date <= 21 ? String.fromCharCode(69 + date) : `A${String.fromCharCode(64 + date - 21)}`;
  const cell = new RegExp(`(<c r="${column}${row}"[^>]*><is><t[^>]*>)${previous.source}(</t>)`);
  expect(xml).toMatch(cell);
  files[path] = strToU8(xml.replace(cell, `$1${next}$2`));
  return Buffer.from(zipSync(files));
}

function hideDates(bytes: Uint8Array, first: number, last: number) {
  const files = unzipSync(bytes), path = "xl/worksheets/sheet1.xml";
  const xml = strFromU8(files[path]);
  let count = 0;
  const changed = xml.replace(/<col min="(\d+)" max="\d+"[^>]*\/>/g, (tag, index) => {
    const column = Number(index);
    if (column < first + 5 || column > last + 5) return tag;
    count++;
    return column === first + 5
      ? `<col min="${first + 5}" max="${last + 5}" width="8" customWidth="1" hidden="1"/>`
      : "";
  });
  expect(count).toBe(last - first + 1);
  files[path] = strToU8(changed);
  return Buffer.from(zipSync(files));
}

describe("round trip do XLSX de planejamento", () => {
  it("lê 13-00 como 13:00 em um par de marcações e agrupa blocos longos em um único aviso", async () => {
    const source = fixture();
    const files = unzipSync(exportEscalaXlsx(source, "both")), path = "xl/worksheets/sheet1.xml";
    const xml = strFromU8(files[path]);
    const personLine = /<c r="B(\d+)"[^>]*><is><t[^>]*>0001<\/t>/.exec(xml)?.[1];
    const clock = new RegExp(`(<c r="E${personLine}"[^>]*><is><t[^>]*>)[^<]*(</t>)`);
    expect(xml).toMatch(clock);
    files[path] = strToU8(xml.replace(clock, (_cell, start, end) => `${start}09:00-13-00 / 15:00-19:24${end}`));
    let rows = await readScheduleWorkbook(Buffer.from(zipSync(files)), source.input);
    expect([...workbookClockKeys(rows).values()]).toEqual([["09:00", "13:00", "15:00", "19:24"]]);

    const second = { ...source.input.employees[0], registration: "0002", id: "person-2" };
    source.input.employees.push(second);
    const long = ["09:00", "13:40", "15:00", "18:44"] as const;
    const clocks = new Map(visibleDates(source.input).map(date => [date, long]));
    rows = [{ ...rows[0], clocks }, { ...rows[0], registration: "0002", line: 6, clocks }];
    expect(() => planScheduleWorkbook(source.input, rows, new Map()))
      .toThrow(expect.objectContaining({
        message: expect.stringContaining("2 linhas com mais de 04:30 no mesmo período"),
        details: { issues: [rows[0].line, 6].map(line => ({
          line, message: expect.any(String), clock: long, workMinutes: 504,
          periods: [{ period: "BEFORE", start: "09:00", end: "13:40", minutes: 280, maxMinutes: 270 }],
        })) },
      }));
  });

  it.each([
    { marks: ["08:00", "12:31", "13:31", "18:02"] as const, periods: [
      { period: "BEFORE", start: "08:00", end: "12:31", minutes: 271, maxMinutes: 270 },
      { period: "AFTER", start: "13:31", end: "18:02", minutes: 271, maxMinutes: 270 },
    ] },
    { marks: ["08:00", "10:20", "10:20", "12:31"] as const, periods: [
      { period: "CONTINUOUS", start: "08:00", end: "12:31", minutes: 271, maxMinutes: 270 },
    ] },
    { marks: ["08:00", "12:31", "00:00", "00:00"] as const, periods: [
      { period: "CONTINUOUS", start: "08:00", end: "12:31", minutes: 271, maxMinutes: 270 },
    ] },
  ])("detalha todos os trechos excedentes de $marks sem descontar um intervalo inexistente", async ({ marks, periods }) => {
    const source = fixture();
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "both")), source.input);
    const row = rows[0];
    const invalid = { ...row, clocks: new Map(row.dates.map(date => [date, marks])) };
    expect(() => planScheduleWorkbook(source.input, [invalid], new Map())).toThrow(expect.objectContaining({
      status: 422,
      details: { issues: [expect.objectContaining({ line: row.line, clock: marks, periods })] },
    }));
  });

  it("inclui o diagnóstico de cada linha mesmo quando o resumo abrevia a lista", async () => {
    const source = fixture();
    const [parsed] = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "both")), source.input);
    const marks = ["08:00", "13:00", "14:00", "17:24"] as const;
    const original = source.input.employees[0];
    source.input.employees = Array.from({ length: 12 }, (_, index) => ({
      ...original, id: `p${index}`, registration: `r${index}`,
    }));
    const rows = source.input.employees.map((person, index) => ({
      ...parsed, line: index + 5, registration: person.registration, clocks: new Map(parsed.dates.map(date => [date, marks])),
    }));
    expect(() => planScheduleWorkbook(source.input, rows, new Map())).toThrow(expect.objectContaining({
      message: expect.stringContaining("e mais 2"),
      details: { issues: rows.map(({ line }) => expect.objectContaining({ line, clock: marks })) },
    }));
  });

  it("usa F da aba Escala, ignora Txx e sugere uma folga fixa editável após três semanas", async () => {
    const source = fixture(), exported = exportEscalaXlsx(source, "both");
    const daysEdited = changeCell(changeCell(changeCell(changeCell(exported, 21, /T\d+/, "F"), 22, /T\d+/, "T999"), 10, /AF/, "F"), 25, /FE/, "F");
    const rows = await readScheduleWorkbook(daysEdited, source.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const preview = planScheduleWorkbook(source.input, rows, catalog), person = preview.input.employees[0];
    const day = (date: string) => preview.input.assignments.find(item => item.date === date);
    expect(preview.stats).toMatchObject({ restChanges: 1, clockChanges: 0, preserved: 2,
      fixed: [{ registration: "0001", days: ["segunda"] }] });
    expect(person).toMatchObject({ offMode: "MIXED", fixedOffDays: [0] });
    expect(day("2026-12-21")).toEqual({ employeeId: "person-1", date: "2026-12-21", kind: "OFF", locked: false });
    for (const date of ["2026-12-10", "2026-12-11", "2026-12-22", "2026-12-25"]) {
      expect(day(date)).toEqual(source.input.assignments.find(item => item.date === date));
    }
    expect(preview.missing).toEqual([]);
    expect(source.input.employees[0].fixedOffDays).toEqual([]);
    expect(source.input.assignments.find(item => item.date === "2026-12-21")?.kind).toBe("WORK");
  });

  it("recusa planilha de outra filial e não altera um dia de trabalho bloqueado", async () => {
    const source = fixture(), bytes = exportEscalaXlsx(source, "rest");
    await expect(readScheduleWorkbook(Buffer.from(bytes), { ...source.input, branchCode: "08" }))
      .rejects.toMatchObject({ status: 422, code: "ESCALA_WORKBOOK_CONTENT", message: expect.stringContaining("outra filial") });
    const rows = await readScheduleWorkbook(changeCell(bytes, 11, /T\d+/, "F"), source.input);
    expect(() => planScheduleWorkbook(source.input, rows, new Map())).toThrow(/11\/12\/2026 está bloqueado/);
    expect(source.input.assignments.find(item => item.date === "2026-12-11")).toMatchObject({ kind: "WORK", locked: true });
  });

  it("usa as marcações da coluna Horário proposto e vincula o código permanente após aprovação", async () => {
    const target = fixture(), source = structuredClone(target);
    target.input.assignments = target.input.assignments.map(day => day.kind === "WORK" ? { ...day, locked: false } : day);
    source.input.shifts[0].segments = source.input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 }));
    const bytes = changeCell(exportEscalaXlsx(source, "both"), 22, /T\d+/, "T999");
    const rows = await readScheduleWorkbook(bytes, target.input);
    const plan = planScheduleWorkbook(target.input, rows, new Map()), marks = ["09:00", "13:00", "14:00", "18:24"];
    expect(plan.missing).toEqual([marks]);
    expect(plan.stats.clockChanges).toBeGreaterThan(0);
    const choice = plan.input.employees[0].manualShiftOverrides?.find(item => item.effectiveFrom <= "2026-12-22" && item.effectiveUntil >= "2026-12-22");
    expect(choice).toMatchObject({ markings: marks });
    expect(plan.input.assignments.find(item => item.date === "2026-12-22")).toMatchObject({ kind: "WORK", shiftId: choice?.shiftId });
    const approved = bindWorkbookCatalog(plan.input, new Map([...workbookClockKeys(rows).keys()].map(key => [key, 1598])));
    expect(approved.employees[0].manualShiftOverrides?.length).toBeGreaterThan(0);
    expect(approved.employees[0].manualShiftOverrides?.every(item => item.catalogCode === 1598)).toBe(true);
  });

  it("importa só a partir da primeira coluna visível, preservando configuração e escolhas manuais", async () => {
    const target = fixture(), source = structuredClone(target);
    const savedShift = target.input.shifts[0].id;
    target.input.employees[0] = withManualShiftOverride({
      ...target.input.employees[0], offMode: "MIXED", fixedOffDays: [2],
    }, { catalogCode: 1510, shiftId: savedShift, markings: ["08:00", "12:00", "13:00", "17:24"],
      effectiveFrom: "2026-12-16", effectiveUntil: "2026-12-16" });
    target.input.assignments = target.input.assignments.map(day => day.date === "2026-12-14" ? { ...day, locked: true } : day);
    source.input.shifts[0].segments = source.input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 }));
    const exported = exportEscalaXlsx(source, "both");
    const edited = changeCell(changeCell(changeCell(exported, 8, /T\d+/, "F"), 13, /T\d+/, "F"), 14, /F/, "T999");
    const rows = await readScheduleWorkbook(hideDates(edited, 1, 12), target.input);
    expect([...workbookClockKeys(rows).values()]).toEqual([["09:00", "13:00", "14:00", "18:24"]]);
    const plan = planScheduleWorkbook(target.input, rows, new Map()), person = plan.input.employees[0];
    const planDay = (date: string) => plan.input.assignments.find(day => day.date === date);
    for (const old of target.input.assignments.filter(day => day.date <= "2026-12-12" || ["2026-12-14", "2026-12-16"].includes(day.date))) {
      expect(planDay(old.date)).toEqual(old);
    }
    expect(planDay("2026-12-13")).toMatchObject({ kind: "OFF" });
    const importedShift = manualShiftAt(person, "2026-12-15");
    expect(importedShift).toEqual(expect.any(String));
    expect(importedShift).not.toBe(savedShift);
    expect(planDay("2026-12-15")).toMatchObject({ kind: "WORK", shiftId: importedShift });
    expect(manualShiftAt(person, "2026-12-08")).toBeUndefined();
    expect(manualShiftAt(person, "2026-12-16")).toBe(savedShift);
    expect(person).toMatchObject({ offMode: "MIXED", fixedOffDays: [2] });
    expect(plan.stats).toMatchObject({ fixed: [], restChanges: 1 });
  });

  it("ignora uma coluna oculta no meio sem deslocar as datas ao redor", async () => {
    const target = fixture(), source = structuredClone(target);
    source.input.shifts[0].segments = source.input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 }));
    const exported = exportEscalaXlsx(source, "both");
    const edited = [17, 18, 19].reduce((bytes, day) => changeCell(bytes, day, /T\d+/, "F"), exported);
    const rows = await readScheduleWorkbook(hideDates(edited, 18, 18), target.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const plan = planScheduleWorkbook(target.input, rows, catalog);
    expect(plan.input.assignments.filter(day => ["2026-12-17", "2026-12-18", "2026-12-19"].includes(day.date))
      .map(day => [day.date, day.kind])).toEqual([["2026-12-17", "OFF"], ["2026-12-18", "WORK"], ["2026-12-19", "OFF"]]);
    const person = plan.input.employees[0];
    expect(manualShiftAt(person, "2026-12-16")).toEqual(expect.any(String));
    expect(manualShiftAt(person, "2026-12-18")).toBeUndefined();
    expect(manualShiftAt(person, "2026-12-20")).toEqual(expect.any(String));
    expect(plan.stats.restChanges).toBe(2);
  });

  it("recusa a importação se todas as colunas de data estão ocultas", async () => {
    const target = fixture(), bytes = hideDates(exportEscalaXlsx(target, "both"), 1, 31);
    await expect(readScheduleWorkbook(bytes, target.input)).rejects.toMatchObject({ status: 422, code: "ESCALA_WORKBOOK_CONTENT" });
  });
});
