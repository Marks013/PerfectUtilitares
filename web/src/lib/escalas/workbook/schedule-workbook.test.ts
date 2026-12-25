import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { readSheet } from "read-excel-file/node";
import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dayOfWeek, operationalDates, visibleDates } from "../dates";
import { exportEscalaXlsx } from "../export/export";
import { bindWorkbookCatalog, planScheduleWorkbook, readScheduleWorkbook, workbookClockKeys } from "./schedule-workbook";
import {
  SCHEDULE_WORKBOOK_CLOCK_METADATA,
  SCHEDULE_WORKBOOK_FORMAT,
  SCHEDULE_WORKBOOK_HOURS_APPENDIX,
  SCHEDULE_WORKBOOK_HOURS_HEADERS,
} from "./schedule-workbook-contracts";
import { markingKey } from "../shift-catalog/domain";
import { manualShiftAt, materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
import { escalaInputSchema } from "../schema";
import { validateEscala, validateSavedEscala } from "../validation/validation";
import { prepareGeneration } from "../generation/generation";
import type { EscalaAssignment, EscalaWorkspace } from "../types";

function fixture(branchCode = "07"): EscalaWorkspace {
  const input = newInput(branchCode, "Loja sintética", "2026-12", 42),
    shiftId = input.shifts[0].id;
  input.employees = [
    {
      ...newEmployee(42, shiftId),
      id: "person-1",
      registration: "0001",
      name: "Pessoa sintética",
      sector: "Caixa",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "TIMED",
    },
  ];
  input.policy.closedDates = ["2026-12-25"];
  input.policy.holidayDates = ["2026-12-25"];
  input.assignments = visibleDates(input).map((date): EscalaAssignment => {
    const day = { employeeId: "person-1", date };
    if (date === "2026-12-25") return { ...day, kind: "HOLIDAY", locked: true };
    if (date === "2026-12-10") return { ...day, kind: "ABSENCE", absenceSource: "MANUAL", locked: true };
    if (["2026-12-07", "2026-12-14"].includes(date)) return { ...day, kind: "OFF", locked: false };
    return { ...day, kind: "WORK", shiftId, locked: date === "2026-12-11" };
  });
  return {
    id: "xlsx-round-trip",
    revision: 3,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

function changeGrid(bytes: Uint8Array, change: (xml: string) => string) {
  const files = unzipSync(bytes),
    path = "xl/worksheets/sheet1.xml";
  files[path] = strToU8(change(strFromU8(files[path])));
  return Buffer.from(zipSync(files));
}

function visibleLegacyReference(grid: string) {
  return grid.replace(/<row\b[^>]*>[\s\S]*?<\/row>/g, row => {
    const technical = new RegExp(`<c r="[A-Z]+\\d+"[^>]*><is><t[^>]*>${SCHEDULE_WORKBOOK_CLOCK_METADATA}([^<]+)<\\/t><\\/is><\\/c>`).exec(row);
    if (!technical) return row;
    const { reference } = JSON.parse(technical[1].replaceAll("&quot;", '"').replaceAll("&amp;", "&")) as { reference: string };
    return row.replace(technical[0], "").replace(/(<c r="E\d+"[^>]*><is><t[^>]*>)[^<]*(<\/t>)/, (_, before, after) => before + reference + after);
  });
}

function legacyGrid(bytes: Uint8Array) {
  return changeGrid(bytes, xml => visibleLegacyReference(xml).replace(` | ${SCHEDULE_WORKBOOK_FORMAT}`, ""));
}

function changeCell(bytes: Uint8Array, date: number, previous: RegExp, next: string, registration = "0001") {
  const files = unzipSync(bytes),
    path = "xl/worksheets/sheet1.xml";
  const xml = strFromU8(files[path]);
  const row = new RegExp(`<c r="B(\\d+)"[^>]*><is><t[^>]*>${registration}</t>`).exec(xml)?.[1];
  if (!row) throw new Error("Fixture: matrícula não encontrada na aba Escala");
  const column = date <= 21 ? String.fromCharCode(69 + date) : `A${String.fromCharCode(64 + date - 21)}`;
  const previousMark = previous.source === /T\d+/.source ? /T(?:\d+|[89]h)?/.source : previous.source;
  const cell = new RegExp(`(<c r="${column}${row}"[^>]*><is><t[^>]*>)${previousMark}(</t>)`);
  expect(xml).toMatch(cell);
  files[path] = strToU8(xml.replace(cell, `$1${next}$2`));
  return Buffer.from(zipSync(files));
}

function hideDates(bytes: Uint8Array, first: number, last: number) {
  const files = unzipSync(bytes),
    path = "xl/worksheets/sheet1.xml";
  const xml = strFromU8(files[path]);
  let count = 0;
  const changed = xml.replace(/<col min="(\d+)" max="\d+"[^>]*\/>/g, (tag, index) => {
    const column = Number(index);
    if (column < first + 5 || column > last + 5) return tag;
    count++;
    return column === first + 5 ? `<col min="${first + 5}" max="${last + 5}" width="8" customWidth="1" hidden="1"/>` : "";
  });
  expect(count).toBe(last - first + 1);
  files[path] = strToU8(changed);
  return Buffer.from(zipSync(files));
}

describe("round trip do XLSX de planejamento", () => {
  it("recognizes a destination-only training row without importing its hours, absence or employee", async () => {
    const target = fixture();
    target.input.employees = [];
    target.input.assignments = [];
    target.input.trainingTransfers = [
      {
        id: "link-inbound",
        direction: "INBOUND",
        peerWorkspaceId: "origin",
        peerBranchCode: "18",
        employeeId: "peer-person",
        registration: "0912",
        employeeName: "Pessoa em treinamento",
        startDate: "2026-12-15",
        endDate: "2026-12-16",
        days: [
          { date: "2026-12-15", kind: "WORK", clockLabel: "08:00–12:00 / 14:00–18:24", paidMinutes: 504 },
          { date: "2026-12-16", kind: "OFF" },
        ],
      },
    ];
    const bytes = changeCell(exportEscalaXlsx(target, "both"), 15, /T/, "AF", "0912");
    const rows = await readScheduleWorkbook(bytes, target.input);
    expect(rows).toEqual([expect.objectContaining({ registration: "0912", training: expect.objectContaining({ only: true, changes: ["2026-12-15"] }) })]);
    expect(rows[0].absenceMarks).toBeUndefined();
    expect(workbookClockKeys(rows).size).toBe(0);
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    expect(plan).toMatchObject({ onlyTraining: true, stats: { people: 1, clockChanges: 0, restChanges: 0 } });
    expect(plan.input).toBe(target.input);
    expect(plan.markingWarnings).toEqual([expect.objectContaining({ message: expect.stringContaining("Gestão da realocação") })]);
    const withoutLink = { ...target.input, trainingTransfers: [] };
    await expect(readScheduleWorkbook(bytes, withoutLink)).rejects.toMatchObject({
      details: {
        issues: [
          expect.objectContaining({
            checks: [
              expect.objectContaining({
                title: "Realocação alterada",
                dates: ["2026-12-15", "2026-12-16"],
              }),
            ],
          }),
        ],
      },
    });
  });

  it("imports an ordinary day of a mixed employee without taking the linked shift or changing the destination link", async () => {
    const target = fixture();
    const person = target.input.employees[0];
    person.activeFrom = "2026-12-17";
    target.input.assignments = target.input.assignments.filter(day => day.date >= person.activeFrom);
    target.input.trainingTransfers = [
      {
        id: "link-mixed",
        direction: "INBOUND",
        peerWorkspaceId: "origin",
        peerBranchCode: "18",
        employeeId: "peer-person",
        registration: person.registration,
        employeeName: person.name,
        startDate: "2026-12-15",
        endDate: "2026-12-16",
        days: [
          { date: "2026-12-15", kind: "WORK", clockLabel: "07:00–11:00 / 13:00–17:24", paidMinutes: 504 },
          { date: "2026-12-16", kind: "OFF" },
        ],
      },
    ];
    const original = exportEscalaXlsx(target, "both");
    const bytes = changeCell(changeCell(original, 15, /T/, "AF"), 17, /T\d+/, "F");
    const rows = await readScheduleWorkbook(bytes, target.input);
    expect(rows[0]).toMatchObject({ training: { only: false, changes: ["2026-12-15"] } });
    expect(rows[0].clocks.has("2026-12-15")).toBe(false);
    expect(rows[0].absenceMarks).toBeUndefined();
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    expect(plan.input.trainingTransfers).toEqual(target.input.trainingTransfers);
    expect(plan.input.assignments.find(day => day.date === "2026-12-17")).toMatchObject({ kind: "OFF" });
    expect(plan.input.assignments.some(day => day.date <= "2026-12-16")).toBe(false);
    // With the link gone and the person now local for those dates, an old F/T
    // cannot be reinterpreted as editable ordinary attendance or rest.
    const nowLocal = { ...target.input, trainingTransfers: [], employees: [{ ...person, activeFrom: "2026-12-01" }] };
    await expect(readScheduleWorkbook(Buffer.from(original), nowLocal)).rejects.toMatchObject({
      details: { issues: [expect.objectContaining({ message: expect.stringContaining("A realocação desta pessoa mudou") })] },
    });
  });

  it("retains the date of an outbound training when that column is hidden, without freezing ordinary days", async () => {
    const target = fixture();
    const person = target.input.employees[0],
      date = "2026-12-15";
    const outboundDay = target.input.assignments.find(day => day.date === date);
    if (!outboundDay) throw new Error("Fixture missing assignment");
    outboundDay.locked = true;
    target.input.trainingTransfers = [
      {
        id: "link-outbound",
        direction: "OUTBOUND",
        peerWorkspaceId: "destination",
        peerBranchCode: "18",
        employeeId: person.id,
        registration: person.registration,
        employeeName: person.name,
        startDate: date,
        endDate: date,
        days: [{ date, kind: "WORK", clockLabel: "08:00–12:00 / 14:00–18:24", paidMinutes: 504 }],
      },
    ];
    const bytes = hideDates(changeCell(exportEscalaXlsx(target, "both"), 17, /T\d+/, "F"), 15, 15);
    const plan = planScheduleWorkbook(target.input, await readScheduleWorkbook(bytes, target.input), new Map());
    expect(operationalDates(plan.input)).toContain(date);
    expect(plan.input.assignments.find(day => day.date === date)).toEqual(outboundDay);
    expect(plan.input.assignments.find(day => day.date === "2026-12-17")).toMatchObject({ kind: "OFF" });
  });

  it("distingue folgas fixas, mistas e variáveis sem inferir a partir de semanas com AF em janeiro", async () => {
    const target = fixture("07");
    const input = newInput("07", "Hiper sintético", "2027-01", 42);
    target.input = input;
    input.restRulesVersion = 3;
    input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [], closedDates: [] };
    const shiftId = input.shifts[0].id;
    const employee = (index: number, offMode: "VARIABLE" | "FIXED" | "MIXED", fixedOffDays: number[]) => ({
      ...newEmployee(42, shiftId),
      id: `jan-${index}`,
      registration: `900${index}`,
      name: `Pessoa sintética ${index}`,
      sector: "Caixa",
      role: "Operador",
      activeFrom: "2027-01-01",
      scheduleMode: "TIMED" as const,
      offMode,
      fixedOffDays,
    });
    input.employees = [employee(1, "VARIABLE", []), employee(2, "MIXED", [0]), employee(3, "FIXED", [2, 5]), employee(4, "VARIABLE", [])];
    const absence = new Set(["jan-1:2027-01-04", "jan-4:2027-01-19", "jan-4:2027-01-26"]);
    const offFor = (employeeIndex: number, date: string) => {
      const weekday = dayOfWeek(date);
      if (employeeIndex === 1) return [0, 3].includes(weekday);
      if (employeeIndex === 2) return weekday === 0 || weekday === (Number(date.slice(-2)) < 16 ? 3 : 4);
      if (employeeIndex === 3) return [2, 5].includes(weekday);
      return [0, Number(date.slice(-2)) < 16 ? 3 : 4].includes(weekday);
    };
    input.assignments = input.employees.flatMap((person, index) =>
      visibleDates(input).map((date): EscalaAssignment => {
        const day = { employeeId: person.id, date, locked: false };
        if (absence.has(`${person.id}:${date}`)) return { ...day, kind: "ABSENCE", absenceSource: "MANUAL" };
        return offFor(index + 1, date) ? { ...day, kind: "OFF" } : { ...day, kind: "WORK", shiftId };
      }),
    );
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(target, "rest")), input);
    const catalog = new Map([...workbookClockKeys(rows)].map(([key]) => [key, { code: 1510, archived: false }]));
    const result = planScheduleWorkbook(input, rows, catalog);
    expect(result.input.employees.map(person => [person.offMode, person.fixedOffDays])).toEqual([
      ["FIXED", [0, 3]],
      ["MIXED", [0]],
      ["FIXED", [2, 5]],
      ["VARIABLE", []],
    ]);
    expect(result.stats.fixed).toEqual([{ registration: "9001", days: ["segunda", "quinta"] }]);
    expect(result.input.assignments.filter(day => day.kind === "ABSENCE")).toEqual(input.assignments.filter(day => day.kind === "ABSENCE"));
    expect(result.input.assignments.filter(day => day.employeeId === "jan-4" && day.kind === "OFF")).toEqual(
      input.assignments.filter(day => day.employeeId === "jan-4" && day.kind === "OFF"),
    );
  });

  it.each(["2027-02", "2027-03"])("reconhece a dupla fixa de fim de semana em semanas completas de %s", async month => {
    const target = fixture("08");
    const input = newInput("08", "Filial sintética", month, 42);
    target.input = input;
    input.restRulesVersion = 3;
    input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [], closedDates: [] };
    const [shift] = input.shifts;
    input.employees = [
      {
        ...newEmployee(42, shift.id),
        id: "person-1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: input.startDate,
        scheduleMode: "TIMED",
      },
    ];
    const dates = visibleDates(input);
    input.assignments = dates.map(date => {
      const base = { employeeId: "person-1", date, locked: false };
      return dayOfWeek(date) >= 5 ? { ...base, kind: "OFF" } : { ...base, kind: "WORK", shiftId: shift.id };
    });
    const source = legacyGrid(exportEscalaXlsx(target, "rest"));
    const rows = await readScheduleWorkbook(source, input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const result = planScheduleWorkbook(input, rows, catalog);
    expect(result.input.employees[0]).toMatchObject({ offMode: "FIXED", fixedOffDays: [5, 6] });
    expect(result.input.scheduleWorkbookDates).toEqual(dates);
    expect(result.input.assignments).toEqual(input.assignments);
    expect(validateEscala(escalaInputSchema.parse(result.input), { workbookReview: true }).issues).not.toContainEqual(
      expect.objectContaining({ code: "VARIABLE_REST_PATTERN_FIXED" }),
    );
  });

  it.each([
    ["08", "Filial sintética"],
    ["01", "Matriz"],
    ["10", "Atacado"],
  ])("mantém a preferência de uma folga fixa sem sobrepor a folga do XLSX de mês inteiro em %s", async (code, name) => {
    const saved = fixture(code),
      input = newInput(code, name, "2027-02", 42);
    saved.input = input;
    input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [], closedDates: [] };
    if (code !== "08") input.policy.planningProfile = "FIXED_WEEKEND_ENTRY_ONLY";
    const [shift] = input.shifts;
    input.employees = [
      {
        ...newEmployee(42, shift.id),
        id: "person-1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: input.startDate,
        scheduleMode: "TIMED",
        offMode: "MIXED",
        fixedOffDays: [0],
      },
    ];
    const dates = visibleDates(input);
    input.assignments = dates.map(date => {
      const base = { employeeId: "person-1", date, locked: false };
      return [0, 2].includes(dayOfWeek(date)) ? { ...base, kind: "OFF" } : { ...base, kind: "WORK", shiftId: shift.id };
    });
    const monday = "2027-02-08",
      tuesday = "2027-02-09";
    const edited = structuredClone(saved);
    edited.input.assignments = edited.input.assignments.map(day =>
      day.date === monday
        ? { ...day, kind: "WORK", shiftId: shift.id }
        : day.date === tuesday
          ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false }
          : day,
    );
    const rows = await readScheduleWorkbook(legacyGrid(exportEscalaXlsx(edited, "rest")), input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const result = planScheduleWorkbook(input, rows, catalog);
    expect(result.input.employees[0]).toMatchObject({ offMode: "MIXED", fixedOffDays: [0] });
    expect(result.input.assignments.find(day => day.date === monday)).toMatchObject({ kind: "WORK" });
    expect(result.input.assignments.find(day => day.date === tuesday)).toMatchObject({ kind: "OFF" });
    expect(validateSavedEscala(escalaInputSchema.parse(result.input)).issues).not.toContainEqual(expect.objectContaining({ code: "FIXED_OFF", date: monday }));
  });
  it("não converte a folga excepcional do XLSX em preferência fixa", async () => {
    const current = fixture(),
      source = structuredClone(current);
    for (const workspace of [source, current]) workspace.input.policy.allowSingleRestDec2026Transition = true;
    source.input.scheduleWorkbookDates = visibleDates(source.input).filter(date => date >= "2026-12-13" && date <= "2026-12-23");
    source.input.assignments = source.input.assignments.map(day =>
      day.date === "2026-12-21" ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false } : day,
    );
    const bytes = Buffer.from(exportEscalaXlsx(source, "rest"));
    const cells = await readSheet(bytes, "Escala");
    expect(cells[2][0]).toContain("Transição de 13 a 19/12/2026: uma folga");
    const rows = await readScheduleWorkbook(bytes, current.input);
    expect([...rows[0].rests]).toEqual(["2026-12-14", "2026-12-21"]);
    const outcome = planScheduleWorkbook(current.input, rows, new Map());
    expect(outcome.stats.fixed).toEqual([]);
    expect(outcome.input.employees[0].fixedOffDays).toEqual([]);
    expect(outcome.input.assignments.filter(day => rows[0].rests.has(day.date)).map(day => day.kind)).toEqual(["OFF", "OFF"]);
    expect(current.input.employees[0].fixedOffDays).toEqual([]);
  });

  it("não infere uma folga fixa em duas semanas posteriores se esse dia é trabalhado na transição", async () => {
    const current = fixture("11"),
      source = structuredClone(current);
    for (const workspace of [source, current]) workspace.input.policy.allowSingleRestDec2026Transition = true;
    source.input.scheduleWorkbookDates = visibleDates(source.input).filter(date => date >= "2026-12-13");
    source.input.assignments = source.input.assignments.map(day =>
      ["2026-12-22", "2026-12-29"].includes(day.date) ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false } : day,
    );
    const file = Buffer.from(exportEscalaXlsx(source, "rest"));
    const rows = await readScheduleWorkbook(file, current.input);
    expect(rows[0].works.has("2026-12-15")).toBe(true);
    const result = planScheduleWorkbook(current.input, rows, new Map());
    expect(result.stats.fixed).toEqual([]);
    expect(result.input.employees[0].fixedOffDays).toEqual([]);
    expect(result.input.assignments.find(day => day.date === "2026-12-15")?.kind).toBe("WORK");
  });

  it("importa uma troca pontual sem apagar a preferência fixa nem editar o horário escolhido", async () => {
    const target = fixture("11"),
      first = "2026-12-14",
      next = "2026-12-15",
      future = "2026-12-21";
    const [shift] = target.input.shifts;
    const beforePerson = { ...target.input.employees[0], offMode: "MIXED" as const, fixedOffDays: [0] };
    target.input.employees = [
      withManualShiftOverride(beforePerson, {
        shiftId: shift.id,
        catalogCode: 1510,
        markings: ["08:00", "12:00", "13:00", "17:24"],
        effectiveFrom: next,
        effectiveUntil: next,
      }),
    ];
    const source = structuredClone(target);
    source.input.scheduleWorkbookDates = [first, next];
    source.input.assignments = [
      { employeeId: beforePerson.id, date: first, kind: "WORK", shiftId: shift.id },
      { employeeId: beforePerson.id, date: next, kind: "OFF" },
    ];
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "rest")), target.input);
    const { input } = planScheduleWorkbook(target.input, rows, new Map());
    expect(input.employees[0].fixedOffDays).toEqual([0]);
    expect(manualShiftAt(input.employees[0], next)).toBe(shift.id);
    expect(input.assignments.find(day => day.date === first)).toMatchObject({ kind: "WORK", shiftId: shift.id });
    expect(input.assignments.find(day => day.date === next)?.kind).toBe("OFF");
    expect(input.assignments.find(day => day.date === future)).toEqual(target.input.assignments.find(day => day.date === future));
    expect(validateSavedEscala(input).issues.some(issue => issue.code === "FIXED_OFF")).toBe(false);
    expect(validateEscala({ ...input, scheduleWorkbookDates: undefined }).issues).toContainEqual(expect.objectContaining({ code: "FIXED_OFF", date: first }));
  });

  it("não cadastra nem vincula horário informado sobre afastamento bloqueado no mês inteiro", async () => {
    const target = fixture(),
      source = structuredClone(target),
      date = "2026-12-10";
    const clock = {
      id: "novo",
      name: "Outro horário",
      segments: [
        { start: 420, end: 660, kind: "WORK" as const },
        { start: 660, end: 720, kind: "BREAK" as const },
        { start: 720, end: 984, kind: "WORK" as const },
      ],
    };
    source.input.shifts.push(clock);
    source.input.assignments = [{ employeeId: "person-1", date, shiftId: clock.id, kind: "WORK", locked: false }];
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "rest")), target.input);
    expect(rows[0].dates).toHaveLength(31);
    expect(rows[0].clocks.has(date)).toBe(true);
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    expect(plan.input.assignments).toEqual(target.input.assignments);
    expect(plan.input.employees[0].manualShiftOverrides).toBeUndefined();
    expect(plan.input.shifts).toEqual(target.input.shifts);
    expect(plan.missing).toEqual([]);
    expect([...plan.usedClocks]).toEqual([]);
    expect(plan.stats).toMatchObject({ clockChanges: 0, restChanges: 0, preserved: 1 });
    expect(plan.markingWarnings).toEqual([expect.objectContaining({ line: 5, message: expect.stringContaining("10/12/2026: O dia está protegido") })]);
  });

  it("não converte ENC em trabalho com horário nem cria AF, FE e FV por inferência", async () => {
    const target = fixture();
    let bytes = exportEscalaXlsx(target, "rest");
    for (const [day, mark] of [
      [15, "ENC"],
      [16, "AF"],
      [17, "FE"],
      [18, "FV"],
    ] as const) {
      bytes = changeCell(bytes, day, /T\d+/, mark);
    }
    const rows = await readScheduleWorkbook(Buffer.from(bytes), target.input);
    // The row still has a valid proposed clock, which must not turn ENC into attendance.
    expect(rows[0].clocks.has("2026-12-15")).toBe(true);
    target.input.assignments = target.input.assignments.filter(day => day.date !== "2026-12-15");
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    expect(plan.input.assignments).toEqual(target.input.assignments);
    expect(plan.markingWarnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: expect.stringContaining("15/12/2026: ENC só vale") }),
        expect.objectContaining({ message: expect.stringContaining("16/12/2026: O AF não corresponde") }),
        expect.objectContaining({ message: expect.stringContaining("17/12/2026: FE não cria") }),
        expect.objectContaining({ message: expect.stringContaining("18/12/2026: FV não altera") }),
      ]),
    );
  });

  it("explica o Txx sem horário e não mexe na folga do rascunho", async () => {
    const target = fixture(),
      source = structuredClone(target),
      date = "2026-12-14";
    source.input.scheduleWorkbookDates = [date];
    const bytes = changeGrid(changeCell(exportEscalaXlsx(source, "rest"), 1, /F/, "T99"), xml =>
      xml.replace(/(<c r="E5"[^>]*><is><t[^>]*>)[^<]*(<\/t>)/, "$1$2"),
    );
    const rows = await readScheduleWorkbook(bytes, target.input);
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    expect(plan.input.assignments).toEqual(target.input.assignments);
    expect(plan.markingWarnings).toEqual([expect.objectContaining({ message: expect.stringContaining("14/12/2026: O código de turno não traz um horário") })]);
  });

  it("limpa o prefixo de dezembro apenas das pessoas incluídas no XLSX", async () => {
    const target = fixture(),
      source = structuredClone(target);
    source.input.scheduleWorkbookDates = visibleDates(source.input).slice(12);
    target.input.employees.push({ ...target.input.employees[0], id: "p2", registration: "0002" });
    const untouched = target.input.assignments.filter(day => day.date < "2026-12-13").map(day => ({ ...day, employeeId: "p2" }));
    target.input.assignments.push(...untouched);
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "rest")), target.input);
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    expect(plan.stats.legacyPrefix).toEqual({ cleared: 10, protected: 2, untouched: 12 });
    expect(plan.input.assignments.filter(day => day.employeeId === "p2")).toEqual(untouched);
    expect(plan.input.assignments.filter(day => day.employeeId === "person-1" && day.date < "2026-12-13").map(day => day.date)).toEqual([
      "2026-12-10",
      "2026-12-11",
    ]);
  });

  it.each(["missing", "work", "locked", "absence"] as const)("importa F em domingo fechado de Icaraíma no estado %s", async state => {
    const target = fixture("02"),
      source = structuredClone(target),
      sunday = "2026-12-20";
    target.input.restRulesVersion = 3;
    expect(target.input.policy.closedDates).not.toContain(sunday);
    source.input.scheduleWorkbookDates = [sunday];
    source.input.assignments = [{ employeeId: "person-1", date: sunday, kind: "OFF", locked: false }];
    target.input.assignments = target.input.assignments.flatMap(day => {
      if (day.date !== sunday) return [day];
      if (state === "missing") return [];
      if (state === "locked") return [{ ...day, locked: true }];
      if (state === "absence") return [{ employeeId: day.employeeId, date: sunday, kind: "ABSENCE" }];
      return [day];
    });
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "rest")), target.input);
    if (state === "locked") {
      expect(() => planScheduleWorkbook(target.input, rows, new Map())).toThrow(/20\/12\/2026 está bloqueado/);
      return;
    }
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    expect(plan.input.assignments.find(day => day.date === sunday)?.kind).toBe(state === "absence" ? "ABSENCE" : "OFF");
    expect(plan.input.policy.closedDates).not.toContain(sunday);
    expect(plan.missing).toEqual([]);
  });

  it("exige decisão individual em F no Natal sem deslocar outras folgas", async () => {
    const target = fixture("02"),
      source = structuredClone(target);
    const saturday = "2026-12-19",
      sunday = "2026-12-20",
      monday = "2026-12-21",
      holiday = "2026-12-25";
    target.input.restRulesVersion = 3;
    target.input.policy.paidHolidayDates = [holiday];
    target.input.assignments = target.input.assignments.map(day =>
      [sunday, monday].includes(day.date) ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false } : day,
    );
    source.input.scheduleWorkbookDates = visibleDates(source.input).filter(date => date >= saturday && date <= "2026-12-26");
    source.input.assignments = source.input.assignments.map(day =>
      [saturday, sunday, holiday].includes(day.date) ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false } : day,
    );
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "rest")), target.input);
    const issues: Parameters<typeof readScheduleWorkbook>[2] = [];
    const plan = planScheduleWorkbook(target.input, rows, new Map(), false, issues);
    expect(issues).toEqual([expect.objectContaining({ line: 5, message: expect.stringContaining("Aceitar folga neste feriado") })]);
    expect(plan.input.assignments.find(day => day.date === monday)?.kind).toBe("OFF");
    expect(plan.input.assignments.find(day => day.date === holiday)).toMatchObject({ kind: "HOLIDAY" });
  });

  it("reúne erros de leitura e de catálogo sem planejar as linhas ilegíveis", async () => {
    const { input } = fixture(),
      source = fixture();
    const day = "2026-12-16";
    source.input.scheduleWorkbookDates = [day];
    source.input.employees.push({ ...source.input.employees[0], id: "person-2", registration: "0002", name: "Outra pessoa", role: "Outra função" });
    source.input.assignments.push({ employeeId: "person-2", date: day, kind: "WORK", shiftId: source.input.shifts[0].id });
    input.scheduleWorkbookDates = [day];
    const bytes = changeGrid(exportEscalaXlsx(source, "rest"), xml => xml.replace(/(<c r="F5"[^>]*><is><t[^>]*>)T(<\/t>)/, "$1ERRO$2"));
    const issues: Parameters<typeof readScheduleWorkbook>[2] = [];
    const rows = await readScheduleWorkbook(bytes, input, issues);
    const plan = planScheduleWorkbook(input, rows, new Map(), false, issues);

    expect(plan.acceptedRows).toEqual([]);
    expect(plan.input.assignments).toEqual(input.assignments);
    expect(issues).toEqual([
      expect.objectContaining({ line: 5, message: expect.stringContaining("Marcação não reconhecida em 16/12/2026") }),
      expect.objectContaining({ line: 6, message: expect.stringContaining("Matrícula fora da equipe ativa") }),
    ]);
  });

  it("reimporta F laranja como a mesma exceção aprovada, sem mudar a folga fixa", async () => {
    const source = fixture("02"),
      { input } = source;
    const closing = "2026-12-25";
    input.policy.paidHolidayDates = [closing];
    input.employees[0].fixedOffDays = [4];
    input.assignments = input.assignments.map(day =>
      day.date === closing ? { employeeId: day.employeeId, date: closing, kind: "HOLIDAY", holidayRestApproved: true, locked: false } : day,
    );
    input.scheduleWorkbookDates = [closing];
    const bytes = Buffer.from(exportEscalaXlsx(source, "rest"));
    const file = unzipSync(bytes);
    expect(strFromU8(file["xl/worksheets/sheet1.xml"])).toMatch(/<c r="F5" s="27" t="inlineStr"><is><t[^>]*>F<\/t>/);
    expect(strFromU8(file["xl/styles.xml"])).toContain("FFFDBA74");
    const rows = await readScheduleWorkbook(bytes, input);
    expect(rows[0].rests.has(closing)).toBe(true);
    const plan = planScheduleWorkbook(input, rows, new Map());

    expect(plan.input.assignments.find(day => day.date === closing)).toMatchObject({ kind: "HOLIDAY", holidayRestApproved: true });
    expect(plan.input.employees[0].fixedOffDays).toEqual([4]);
    expect(plan.stats.restChanges).toBe(0);

    const work = { ...rows[0], rests: new Set<string>(), works: new Set([closing]) };
    const savedHoliday = planScheduleWorkbook(plan.input, [work], new Map()).input.assignments.find(day => day.date === closing);
    expect(savedHoliday?.kind).toBe("HOLIDAY");
  });

  it.each([false, true])("respeita a política da folga fixa em feriado aberto (permite=%s)", async holidayRestAllowed => {
    const source = fixture("02"),
      { input } = source;
    const date = "2026-12-16";
    input.policy.holidayDates.push(date);
    input.policy.holidayRestAllowed = holidayRestAllowed;
    input.employees[0].fixedOffDays = [2];
    input.scheduleWorkbookDates = [date];
    const workbook = structuredClone(source);
    workbook.input.assignments = workbook.input.assignments.map(day =>
      day.date === date ? { employeeId: day.employeeId, date, kind: "OFF", locked: false } : day,
    );
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(workbook, "rest")), input);
    const plan = planScheduleWorkbook(input, rows, new Map());

    expect(plan.input.employees[0].fixedOffDays).toEqual([2]);
    expect(plan.input.assignments.find(day => day.date === date)?.kind).toBe(holidayRestAllowed ? "OFF" : "WORK");
  });

  it.each([true, false, undefined])("retira a exceção por FE mantendo o feriado e bloqueio=%s", async locked => {
    const source = fixture("02"),
      { input } = source,
      holiday = "2026-12-25";
    input.policy.paidHolidayDates = [holiday];
    input.scheduleWorkbookDates = [holiday];
    input.assignments = input.assignments.map(day =>
      day.date === holiday ? { ...day, holidayRestApproved: true, locked, monthlyCarry: true, carriedHolidayRest: true } : day,
    );
    const original = structuredClone(input);
    const file = changeGrid(exportEscalaXlsx(source, "rest"), xml => xml.replace(/(<c r="F5"[^>]*><is><t[^>]*>)F(<\/t>)/, "$1FE$2"));
    const rows = await readScheduleWorkbook(file, input);
    expect(rows[0].heldMarks?.get(holiday)).toBe("FE");
    const plan = planScheduleWorkbook(input, rows, new Map(), true);
    const before = original.assignments.find(day => day.date === holiday);
    if (!before) throw new Error("Missing test holiday");
    const { holidayRestApproved: _approval, ...expected } = before;

    expect(plan.input.assignments.find(day => day.date === holiday)).toEqual(expected);
    expect(plan.input.assignments.filter(day => day.date !== holiday)).toEqual(original.assignments.filter(day => day.date !== holiday));
    expect(plan.holidayRestRemovals).toEqual([{ employeeId: before.employeeId, date: holiday }]);
    expect(plan.stats).toMatchObject({ restChanges: 1, holidayRestRemovals: 1 });
    expect(input).toEqual(original);
    const repeated = planScheduleWorkbook(plan.input, await readScheduleWorkbook(file, plan.input), new Map(), true);
    expect(repeated.holidayRestRemovals).toEqual([]);
    expect(repeated.stats.restChanges).toBe(0);
  });

  it.each(["", "AF", "FV", "T"])("preserva a aprovação quando a célula contém %s em vez de FE", async mark => {
    const source = fixture("02"),
      { input } = source,
      holiday = "2026-12-25";
    input.policy.paidHolidayDates = [holiday];
    input.scheduleWorkbookDates = [holiday];
    input.assignments = input.assignments.map(day => (day.date === holiday ? { ...day, holidayRestApproved: true } : day));
    const file = changeGrid(exportEscalaXlsx(source, "rest"), xml => xml.replace(/(<c r="F5"[^>]*><is><t[^>]*>)F(<\/t>)/, `$1${mark}$2`));
    const plan = planScheduleWorkbook(input, await readScheduleWorkbook(file, input), new Map());
    expect(plan.input.assignments.find(day => day.date === holiday)).toMatchObject({ kind: "HOLIDAY", locked: true, holidayRestApproved: true });
    expect(plan.holidayRestRemovals).toEqual([]);
  });

  it("não retira a aprovação de uma coluna oculta marcada FE", async () => {
    const source = fixture("02"),
      { input } = source,
      holiday = "2026-12-25";
    input.policy.paidHolidayDates = [holiday];
    input.scheduleWorkbookDates = ["2026-12-24", holiday];
    input.assignments = input.assignments.map(day => (day.date === holiday ? { ...day, holidayRestApproved: true } : day));
    const file = changeGrid(exportEscalaXlsx(source, "rest"), xml =>
      xml.replace(/(<c r="G5"[^>]*><is><t[^>]*>)F(<\/t>)/, "$1FE$2").replace(/<col min="7" max="7"[^>]*\/>/, tag => tag.replace("/>", ' hidden="1"/>')),
    );
    const rows = await readScheduleWorkbook(file, input);
    expect(rows[0].dates).toEqual(["2026-12-24"]);
    const plan = planScheduleWorkbook(input, rows, new Map());
    expect(plan.input.assignments.find(day => day.date === holiday)?.holidayRestApproved).toBe(true);
    expect(plan.holidayRestRemovals).toEqual([]);
  });

  it("não aplica a retirada de FE quando a mesma linha tem um horário inválido", async () => {
    const source = fixture("02"),
      { input } = source,
      holiday = "2026-12-25";
    input.policy.paidHolidayDates = [holiday];
    input.scheduleWorkbookDates = ["2026-12-24", holiday];
    input.assignments = input.assignments.map(day => (day.date === holiday ? { ...day, holidayRestApproved: true } : day));
    const file = changeGrid(exportEscalaXlsx(source, "rest"), xml => xml.replace(/(<c r="G5"[^>]*><is><t[^>]*>)F(<\/t>)/, "$1FE$2"));
    const rows = await readScheduleWorkbook(file, input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 101, archived: true }]));
    const issues: Parameters<typeof planScheduleWorkbook>[4] = [];
    const plan = planScheduleWorkbook(input, rows, catalog, true, issues);
    expect(issues.length).toBeGreaterThan(0);
    expect(plan.acceptedRows).toEqual([]);
    expect(plan.holidayRestRemovals).toEqual([]);
    expect(plan.input.assignments.find(day => day.date === holiday)?.holidayRestApproved).toBe(true);
  });

  it.each([false, true])("preserva o horário padrão e os turnos datados na reimportação do mesmo XLSX (turno datado=%s)", async dated => {
    const source = fixture(),
      { input } = source;
    const base = input.shifts[0];
    input.employees[0] = { ...input.employees[0], fixedImportedShiftId: base.id, originalShiftIds: [base.id] };
    if (dated) {
      const date = "2026-12-16";
      const shift = {
        id: "dated-clock",
        name: "Horário datado",
        segments: base.segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 })),
      };
      input.shifts.push(shift);
      input.employees[0] = withManualShiftOverride(input.employees[0], {
        catalogCode: 1510,
        shiftId: shift.id,
        markings: ["09:00", "13:00", "14:00", "18:24"],
        effectiveFrom: date,
        effectiveUntil: date,
      });
      input.assignments = input.assignments.map(day => (day.date === date ? { ...day, shiftId: shift.id } : day));
    }
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "both")), input);
    const projected = planScheduleWorkbook(input, rows, new Map());

    expect(projected.stats.clockChanges).toBe(0);
    expect(projected.input.assignments).toEqual(input.assignments);
    expect(projected.input.employees[0].fixedImportedShiftId).toBe(base.id);
    expect(projected.input.employees[0].manualShiftOverrides).toEqual(input.employees[0].manualShiftOverrides);

    rows[0].clocks.set("2026-12-16", ["08:30", "12:30", "13:30", "17:54"]);
    expect(() => planScheduleWorkbook(input, rows, new Map())).toThrow(/Use um horário por pessoa/);
  });

  it("não transforma um turno datado da planilha em opção ordinária da jornada mista", async () => {
    const source = fixture(),
      { input } = source;
    const date = "2026-12-16";
    const [short, long, dated] = (
      [
        ["ordinary-8h", 480, 720, 780, 1020],
        ["ordinary-9h", 420, 690, 750, 1020],
        ["dated-8h", 540, 780, 840, 1080],
      ] as const
    ).map(([id, start, meal, resume, end]) => ({
      id,
      name: id,
      segments: [
        { kind: "WORK" as const, start, end: meal },
        { kind: "BREAK" as const, start: meal, end: resume },
        { kind: "WORK" as const, start: resume, end },
      ],
    }));
    input.shifts = [short, long, dated];
    input.mixed42Sectors = ["Caixa"];
    input.employees[0] = withManualShiftOverride(
      { ...input.employees[0], shiftIds: [short.id, long.id] },
      {
        catalogCode: 1510,
        shiftId: dated.id,
        markings: ["09:00", "13:00", "14:00", "18:00"],
        effectiveFrom: date,
        effectiveUntil: date,
      },
    );
    input.assignments = input.assignments.map(day =>
      day.kind === "WORK" ? { ...day, shiftId: day.date === date ? dated.id : day.date === "2026-12-17" ? long.id : short.id } : day,
    );
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "both")), input);
    const projected = planScheduleWorkbook(input, rows, new Map()).input;

    expect(projected.employees[0].shiftIds).toEqual([short.id, long.id]);
    expect(projected.employees[0].manualShiftByDate?.[date]).toBe(dated.id);
    expect(projected.assignments).toEqual(input.assignments);
  });

  it("reimports both edges of a 21–20 payroll cycle without moving dates into the closing month", async () => {
    const source = fixture(),
      { input } = source;
    const first = "2027-01-21",
      last = "2027-02-20";
    Object.assign(input, { startDate: first, endDate: last, visibleMonth: undefined, periodMode: "PAYROLL_21_20" });
    input.policy = { ...input.policy, validFrom: first, validUntil: last, closedDates: [], holidayDates: [] };
    input.assignments = [
      { employeeId: "person-1", date: first, kind: "WORK", shiftId: input.shifts[0].id, locked: false },
      { employeeId: "person-1", date: last, kind: "OFF", locked: false },
    ];
    const bytes = exportEscalaXlsx(source, "both");
    const rows = await readScheduleWorkbook(Buffer.from(bytes), input);
    expect(rows[0].dates).toEqual(visibleDates(input));
    expect(rows[0].dates.at(0)).toBe(first);
    expect(rows[0].dates.at(-1)).toBe(last);
    expect(rows[0].rests.has(last)).toBe(true);
    expect(rows[0].clocks.has(first)).toBe(true);
    const planned = planScheduleWorkbook(input, rows, new Map()).input;
    expect(escalaInputSchema.parse(planned)).toMatchObject({ startDate: first, endDate: last, periodMode: "PAYROLL_21_20" });
    expect(planned.assignments).toEqual(
      expect.arrayContaining([expect.objectContaining({ date: first, kind: "WORK" }), expect.objectContaining({ date: last, kind: "OFF" })]),
    );
  });

  it.each([false, true])("reimporta horários exatos da primeira aba com jornada mista=%s e códigos novos ou legados", async mixed => {
    const source = fixture(),
      { input } = source;
    const dates = ["2026-12-14", "2026-12-15", "2026-12-16"];
    input.scheduleWorkbookDates = dates;
    input.mixed42Sectors = mixed ? ["Caixa"] : ["Outro setor"];
    const geometries = [
      [480, 720, 780, 1020],
      [500, 740, 800, 1040],
      [480, 750, 930, 1200],
    ];
    input.shifts = geometries.map(([start, pause, resume, end], index) => ({
      id: `variant-${index}`,
      name: `Variação ${index}`,
      segments: [
        { kind: "WORK", start, end: pause },
        { kind: "BREAK", start: pause, end: resume },
        { kind: "WORK", start: resume, end },
      ],
    }));
    input.employees[0].shiftIds = input.shifts.map(shift => shift.id);
    input.assignments = dates.map((date, index) => ({ employeeId: input.employees[0].id, date, kind: "WORK", shiftId: input.shifts[index].id }));
    const bytes = exportEscalaXlsx(source, "both");
    const workbook = strFromU8(unzipSync(bytes)["xl/workbook.xml"]);
    expect(workbook).toContain('name="Escala"');
    expect(workbook).not.toContain('name="Horarios"');
    const grid = strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"]);
    expect([...grid.matchAll(/<t[^>]*>(T(?:[89]h)?)<\/t>/g)].map(match => match[1])).toEqual(mixed ? ["T8h", "T8h", "T9h"] : ["T", "T", "T"]);
    const expected = [
      [dates[0], ["08:00", "12:00", "13:00", "17:00"]],
      [dates[1], ["08:20", "12:20", "13:20", "17:20"]],
      [dates[2], ["08:00", "12:30", "15:30", "20:00"]],
    ];
    const [parsed] = await readScheduleWorkbook(Buffer.from(bytes), input);
    expect([...parsed.clocks].sort()).toEqual(expected);
    expect(parsed.registration).toBe("0001");
    const replacements = ["T09", "T8", "T08"];
    const files = unzipSync(bytes);
    files["xl/worksheets/sheet1.xml"] = strToU8(grid.replace(/(<t[^>]*>)T(?:[89]h)?(<\/t>)/g, (_, before, after) => before + replacements.shift() + after));
    const [legacy] = await readScheduleWorkbook(legacyGrid(zipSync(files)), input);
    expect([...legacy.clocks].sort()).toEqual(expected);
    if (mixed) {
      const conflict = changeGrid(bytes, xml => xml.replace(/>T9h<\/t>/, ">T8h</t>"));
      await expect(readScheduleWorkbook(conflict, input)).rejects.toThrow(/não corresponde à duração/);
    }
  });

  it("importa um novo relógio de 4h e conserva a edição ao preparar as folgas", async () => {
    const source = fixture(),
      date = "2026-12-13";
    source.input.scheduleWorkbookDates = [date];
    source.input.shifts[0].segments = [{ start: 420, end: 660, kind: "WORK" }];
    const target = structuredClone(source.input);
    target.employees[0].sourceSchedule = { report: "FPRE136", code: "4h", description: "Original", weekday: "08:00-12:00", saturday: "00:00-00:00" };
    target.shifts[0].segments = [{ start: 480, end: 720, kind: "WORK" }];
    const bytes = Buffer.from(exportEscalaXlsx(source, "rest"));
    const rows = await readScheduleWorkbook(bytes, target);
    const plan = planScheduleWorkbook(target, rows, new Map());
    const importedClock = manualShiftAt(plan.input.employees[0], date);
    expect(importedClock).toBeTruthy();
    expect(plan.input.shifts.find(shift => shift.id === importedClock)?.segments).toEqual(source.input.shifts[0].segments);
    const prepared = prepareGeneration(plan.input).input;
    expect(prepared.employees[0]).toMatchObject({ simulationDailyMinutes: 240 });
    expect(manualShiftAt(prepared.employees[0], date)).toBe(importedClock);
  });
  it.each([SCHEDULE_WORKBOOK_HOURS_APPENDIX, "Horários complementares (somente consulta)", "Horários considerados (somente consulta)"])(
    "só ignora uma seção de consulta íntegra: %s",
    async title => {
      const source = fixture();
      // Current exports omit it; keep a faithful legacy appendix fixture for imports.
      const appendix = [
        [title],
        SCHEDULE_WORKBOOK_HOURS_HEADERS,
        ["Caixa", "0002", "Referência antiga", "Operador", "T01 · 08:00-12:00\nIntervalo: Não se aplica\nJornada: 04:00"],
      ];
      const legacyRows = appendix
        .map((cells, row) => {
          const line = row + 6;
          return `<row r="${line}">${cells
            .map((cell, col) => `<c r="${String.fromCharCode(65 + col)}${line}" t="inlineStr"><is><t>${cell}</t></is></c>`)
            .join("")}</row>`;
        })
        .join("");
      const book = changeGrid(exportEscalaXlsx(source, "both"), xml => xml.replace("</sheetData>", `${legacyRows}</sheetData>`));
      const parsed = await readScheduleWorkbook(Buffer.from(book), source.input);
      expect(parsed.map(row => row.registration)).toEqual(["0001"]);
      const altered = changeGrid(book, xml => {
        expect(xml).toContain(title);
        const gridRow = xml.match(/<row r="5"[\s\S]*?<\/row>/)?.[0];
        if (!gridRow) throw new Error("Fixture sem registros na grade da Escala");
        const moved = gridRow.replace(/r="([A-Z]*)5"/g, (_, column) => `r="${column}9"`);
        return xml.replace(gridRow, "").replace("</sheetData>", `${moved}</sheetData>`);
      });
      await expect(readScheduleWorkbook(altered, source.input)).rejects.toThrow(/horários somente para consulta/);
    },
  );

  it("mostra as duas linhas de uma matrícula repetida sem aceitar a duplicata", async () => {
    const source = fixture(),
      employee = source.input.employees[0];
    source.input.employees.push({ ...employee, id: "duplicado" });
    const bytes = Buffer.from(exportEscalaXlsx(source, "both"));
    await expect(readScheduleWorkbook(bytes, source.input)).rejects.toThrow(/Linha 6: Matrícula repetida na linha 5/);
  });

  it("omite as referências não aplicadas no XLSX combinado sem criar dias de trabalho na importação", async () => {
    const source = fixture(),
      { input } = source;
    input.scheduleWorkbookDates = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"];
    input.assignments = [];
    input.shifts = [
      [480, 720, 780, 1020],
      [540, 780, 840, 1080],
    ].map(([start, pause, resume, end], index) => ({
      id: `reference-${index}`,
      name: `Referência ${index + 1}`,
      segments: [
        { kind: "WORK", start, end: pause },
        { kind: "BREAK", start: pause, end: resume },
        { kind: "WORK", start: resume, end },
      ],
    }));
    input.employees[0].shiftIds = input.shifts.map(shift => shift.id);
    const bytes = Buffer.from(exportEscalaXlsx(source, "both"));
    const sheet = await readSheet(bytes, "Escala");
    expect(sheet).toHaveLength(5);
    expect(sheet[4].slice(5)).toEqual(["NP", "NP", "NP", "NP"]);
    expect(sheet.flat().join(" ")).not.toMatch(/Detalhes de horários|Desconsiderado no planejamento|08:00-12:00|09:00-13:00/);
    expect(strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"])).toContain('autoFilter ref="A4:I5"');
    const rows = await readScheduleWorkbook(bytes, input);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ registration: "0001", clocks: new Map(), works: new Set() });
    expect(planScheduleWorkbook(input, rows, new Map()).input.assignments).toEqual([]);
  });

  it("preserva a marcação de pausa remunerada para reimportar sem gerar apêndice no XLSX combinado", async () => {
    const source = fixture(),
      { input } = source;
    const [rest, paidDay, ordinaryDay] = ["2026-12-14", "2026-12-15", "2026-12-16"];
    const originalId = input.shifts[0].id;
    input.scheduleWorkbookDates = [rest, paidDay, ordinaryDay];
    input.shifts.push({
      id: "paid",
      name: "Com pausa remunerada",
      segments: [
        { kind: "WORK", start: 480, end: 720 },
        { kind: "PAID_BREAK", start: 720, end: 735 },
      ],
    });
    input.employees[0].shiftIds.push("paid");
    input.assignments = input.assignments.map(day => (day.date === paidDay ? { ...day, shiftId: "paid" } : day));
    const bytes = Buffer.from(exportEscalaXlsx(source, "both"));
    const files = unzipSync(bytes);
    expect(strFromU8(files["xl/workbook.xml"])).not.toContain('name="Horarios"');
    expect(strFromU8(files["xl/worksheets/sheet1.xml"])).toContain('autoFilter ref="A4:H5"');
    const sheet = await readSheet(bytes, "Escala");
    expect(sheet[4].slice(5, 8)).toEqual(["F", "T", "T"]);
    expect(sheet[4][8]).toEqual(expect.stringContaining(SCHEDULE_WORKBOOK_CLOCK_METADATA));
    expect(sheet).toHaveLength(5);
    const rows = await readScheduleWorkbook(bytes, input);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rests: new Set([rest]), works: new Set([ordinaryDay]), paidBreakDates: new Set([paidDay]) });
    expect(rows).toEqual(await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "rest")), input));
    expect(() => planScheduleWorkbook(input, rows, new Map())).toThrow(/15\/12\/2026, este horário tem pausa remunerada/);
    expect(input.assignments.find(day => day.date === ordinaryDay)?.shiftId).toBe(originalId);
    const omitted = await readSheet(Buffer.from(exportEscalaXlsx(source, "both", new Set(["paid"]))), "Escala");
    expect(omitted).toEqual(sheet);
  });

  it.each([8, 9])("explica o bloqueio de pausa remunerada ao reimportar T%ih", async hours => {
    const source = fixture(),
      { input } = source,
      date = "2026-12-16";
    input.scheduleWorkbookDates = [date];
    input.mixed42Sectors = ["Caixa"];
    input.shifts[0].segments = [
      { kind: "WORK", start: 480, end: 720 },
      { kind: "PAID_BREAK", start: 720, end: 780 },
      { kind: "WORK", start: 780, end: 480 + hours * 60 },
    ];
    const original = structuredClone(input);
    const bytes = Buffer.from(exportEscalaXlsx(source, "both"));
    expect(strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"])).toContain(`>T${hours}h</t>`);
    const rows = await readScheduleWorkbook(bytes, input);
    expect(() => planScheduleWorkbook(input, rows, new Map())).toThrow(/16\/12\/2026, este horário tem pausa remunerada/);
    expect(input).toEqual(original);
  });

  it.each([false, true])("não converte pausa remunerada em não remunerada (arquivo antigo=%s)", async oldExport => {
    const source = fixture(),
      date = "2026-12-13";
    const work = source.input.assignments.find(day => day.date === date);
    if (!work) throw new Error("Fixture sem jornada.");
    source.input.shifts[0].segments = [
      { kind: "WORK", start: 420, end: 540 },
      { kind: "PAID_BREAK", start: 540, end: 555 },
      { kind: "WORK", start: 555, end: 660 },
    ];
    source.input.scheduleWorkbookDates = [date];
    const files = unzipSync(exportEscalaXlsx(source, "rest")),
      path = "xl/worksheets/sheet1.xml";
    const xml = strFromU8(files[path]);
    expect(xml).toContain("[pausa remunerada]");
    if (oldExport) files[path] = strToU8(xml.replace(" [pausa remunerada]", ""));
    const target = structuredClone(source.input);
    if (!oldExport) target.shifts[0].segments[1].kind = "BREAK";
    const rows = await readScheduleWorkbook(Buffer.from(zipSync(files)), target);
    expect(() => planScheduleWorkbook(target, rows, new Map())).toThrow(/tem pausa remunerada/);
    expect(target.assignments.find(day => day.date === date)).toEqual(work);
  });

  it.each([
    ["rest", false],
    ["both", false],
    ["rest", true],
  ] as const)("reaplica só a variante sem pausa paga na filial 06 (%s, relógio igual=%s)", async (mode, sameClock) => {
    const source = fixture("06"),
      beforeCutover = "2026-12-01",
      afterCutover = "2026-12-13";
    const originalId = source.input.shifts[0].id;
    source.input.shifts.push({
      id: "paid",
      name: "Com pausa remunerada",
      segments: sameClock
        ? source.input.shifts[0].segments.map(segment => ({ ...segment, kind: segment.kind === "BREAK" ? "PAID_BREAK" : segment.kind }))
        : [
            { kind: "WORK", start: 420, end: 540 },
            { kind: "PAID_BREAK", start: 540, end: 555 },
            { kind: "WORK", start: 555, end: 660 },
          ],
    });
    source.input.employees[0].shiftIds.push("paid");
    source.input.assignments = source.input.assignments.map(day => (day.date === beforeCutover ? { ...day, shiftId: "paid" } : day));
    const exported = exportEscalaXlsx(source, mode);
    const files = unzipSync(exported),
      mainSheet = "xl/worksheets/sheet1.xml",
      xml = strFromU8(files[mainSheet]);
    expect(xml).toMatch(/T\d+ \[pausa remunerada\] \d{2}:\d{2}/);
    const rows = await readScheduleWorkbook(Buffer.from(exported), source.input);
    expect(rows[0].clocks.has(beforeCutover)).toBe(false);
    const imported = planScheduleWorkbook(source.input, rows, new Map()).input.assignments;
    expect(imported.find(day => day.date === beforeCutover)).toMatchObject({ kind: "WORK", shiftId: "paid" });
    expect(imported.find(day => day.date === afterCutover)).toMatchObject({ kind: "WORK", shiftId: originalId });

    // Older mixed worksheets appended a single ambiguous marker to the whole proposed schedule.
    const legacy = visibleLegacyReference(xml)
      .replace(/ \/ \d{2}:\d{2}-\d{2}:\d{2} \(pausa remunerada\)/, "")
      .replace(/(Varia no mês:[^<]+) \[pausa remunerada\]([^<]+)(<\/t>)/, "$1$2 [pausa remunerada]$3");
    files[mainSheet] = strToU8(legacy);
    const legacyRows = await readScheduleWorkbook(Buffer.from(zipSync(files)), source.input);
    expect(() => planScheduleWorkbook(source.input, legacyRows, new Map())).toThrow(
      expect.objectContaining({
        details: { issues: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("tem pausa remunerada") })]) },
      }),
    );

    source.input.assignments = source.input.assignments.map(day =>
      day.kind === "WORK" && day.date >= afterCutover && day.date <= "2026-12-19" ? { ...day, shiftId: "paid" } : day,
    );
    const paidInScope = exportEscalaXlsx(source, mode);
    const target = structuredClone(source.input);
    target.shifts = target.shifts.map(shift =>
      shift.id === "paid"
        ? { ...shift, segments: shift.segments.map(segment => ({ ...segment, kind: segment.kind === "PAID_BREAK" ? "BREAK" : segment.kind })) }
        : shift,
    );
    const scopedRows = await readScheduleWorkbook(Buffer.from(paidInScope), target);
    expect(() => planScheduleWorkbook(target, scopedRows, new Map())).toThrow(
      expect.objectContaining({
        details: {
          issues: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("13/12/2026, este horário tem pausa remunerada") })]),
        },
      }),
    );
  });

  it("lê 13-00 como 13:00 em um par de marcações e agrupa blocos longos em um único aviso", async () => {
    const source = fixture();
    source.input.assignments = source.input.assignments.map(day => (day.kind === "WORK" ? { ...day, locked: false } : day));
    const files = unzipSync(exportEscalaXlsx(source, "both")),
      path = "xl/worksheets/sheet1.xml";
    const xml = strFromU8(files[path]);
    const personLine = /<c r="B(\d+)"[^>]*><is><t[^>]*>0001<\/t>/.exec(xml)?.[1];
    const clock = new RegExp(`(<c r="E${personLine}"[^>]*><is><t[^>]*>)[^<]*(</t>)`);
    expect(xml).toMatch(clock);
    files[path] = strToU8(xml.replace(clock, (_cell, start, end) => `${start}09:00-13-00 / 15:00-19:24${end}`));
    let rows = await readScheduleWorkbook(Buffer.from(zipSync(files)), source.input);
    expect([...workbookClockKeys(rows).values()]).toEqual([["09:00", "13:00", "15:00", "19:24"]]);

    const second = { ...source.input.employees[0], registration: "0002", id: "person-2" };
    source.input.employees.push(second);
    const long = ["09:00", "14:01", "15:01", "18:24"] as const;
    const clocks = new Map(visibleDates(source.input).map(date => [date, long]));
    rows = [
      { ...rows[0], clocks },
      { ...rows[0], registration: "0002", line: 6, clocks },
    ];
    expect(() => planScheduleWorkbook(source.input, rows, new Map())).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("2 linhas com mais de 05:00 no mesmo período"),
        details: {
          issues: [rows[0].line, 6].map(line => ({
            line,
            message: expect.any(String),
            clock: long,
            workMinutes: 504,
            periods: [{ period: "BEFORE", start: "09:00", end: "14:01", minutes: 301, maxMinutes: 300 }],
          })),
        },
      }),
    );
  });

  it.each([
    {
      marks: ["08:00", "13:01", "14:01", "19:02"] as const,
      periods: [
        { period: "BEFORE", start: "08:00", end: "13:01", minutes: 301, maxMinutes: 300 },
        { period: "AFTER", start: "14:01", end: "19:02", minutes: 301, maxMinutes: 300 },
      ],
    },
    { marks: ["08:00", "10:20", "10:20", "13:01"] as const, periods: [{ period: "CONTINUOUS", start: "08:00", end: "13:01", minutes: 301, maxMinutes: 300 }] },
    { marks: ["08:00", "13:01", "00:00", "00:00"] as const, periods: [{ period: "CONTINUOUS", start: "08:00", end: "13:01", minutes: 301, maxMinutes: 300 }] },
  ])("detalha todos os trechos excedentes de $marks sem descontar um intervalo inexistente", async ({ marks, periods }) => {
    const source = fixture();
    source.input.assignments = source.input.assignments.map(day => (day.kind === "WORK" ? { ...day, locked: false } : day));
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "both")), source.input);
    const row = rows[0];
    const invalid = { ...row, clocks: new Map(row.dates.map(date => [date, marks])) };
    expect(() => planScheduleWorkbook(source.input, [invalid], new Map())).toThrow(
      expect.objectContaining({
        status: 422,
        details: { issues: [expect.objectContaining({ line: row.line, clock: marks, periods })] },
      }),
    );
  });

  it("importa jornada reduzida contínua com a permissão de intervalo ativa e recusa sem ela", async () => {
    const source = fixture();
    source.input.assignments = source.input.assignments.map(day => (day.kind === "WORK" ? { ...day, locked: false } : day));
    const [row] = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "both")), source.input);
    const marks = ["08:00", "13:00", "00:00", "00:00"] as const;
    const reduced = { ...row, clocks: new Map(row.dates.map(date => [date, marks])) };
    expect(() => planScheduleWorkbook(source.input, [reduced], new Map())).toThrow(
      expect.objectContaining({
        status: 422,
        details: { issues: [expect.objectContaining({ line: row.line, message: expect.stringMatching(/00:15 de intervalo/) })] },
      }),
    );
    const allowed = { ...source.input, simulation: true, policy: { ...source.input.policy, allowShortMealSimulation: true } };
    const coded = new Map([[markingKey(marks), { code: 1600, archived: false }]]);
    const plan = planScheduleWorkbook(allowed, [reduced], coded);
    expect(plan.usedClocks.size).toBeGreaterThan(0);
    expect(plan.missing).toEqual([]);
  });

  it("recusa já na prévia o horário novo sem intervalo, porque o catálogo global continua estrito na aplicação", async () => {
    const source = fixture();
    source.input.assignments = source.input.assignments.map(day => (day.kind === "WORK" ? { ...day, locked: false } : day));
    const [row] = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "both")), source.input);
    const marks = ["08:00", "13:00", "00:00", "00:00"] as const;
    const reduced = { ...row, clocks: new Map(row.dates.map(date => [date, marks])) };
    const allowed = { ...source.input, simulation: true, policy: { ...source.input.policy, allowShortMealSimulation: true } };
    expect(() => planScheduleWorkbook(allowed, [reduced], new Map())).toThrow(
      expect.objectContaining({
        status: 422,
        details: { issues: [expect.objectContaining({ line: row.line, message: expect.stringMatching(/catálogo global/) })] },
      }),
    );
  });

  it("inclui o diagnóstico de cada linha mesmo quando o resumo abrevia a lista", async () => {
    const source = fixture();
    const [parsed] = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "both")), source.input);
    const marks = ["08:00", "13:01", "14:01", "17:24"] as const;
    const original = source.input.employees[0];
    source.input.employees = Array.from({ length: 12 }, (_, index) => ({
      ...original,
      id: `p${index}`,
      registration: `r${index}`,
    }));
    const rows = source.input.employees.map((person, index) => ({
      ...parsed,
      line: index + 5,
      registration: person.registration,
      clocks: new Map(parsed.dates.map(date => [date, marks])),
    }));
    expect(() => planScheduleWorkbook(source.input, rows, new Map())).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("e mais 2"),
        details: { issues: rows.map(({ line }) => expect.objectContaining({ line, clock: marks })) },
      }),
    );
  });

  it("usa F da aba Escala, ignora Txx e não usa a semana de afastamento para inferir folga fixa", async () => {
    const source = fixture(),
      exported = exportEscalaXlsx(source, "both");
    const daysEdited = changeCell(changeCell(changeCell(changeCell(exported, 21, /T\d+/, "F"), 22, /T\d+/, "T999"), 10, /AF/, "F"), 25, /FE/, "F");
    const rows = await readScheduleWorkbook(daysEdited, source.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const preview = planScheduleWorkbook(source.input, rows, catalog),
      person = preview.input.employees[0];
    const day = (date: string) => preview.input.assignments.find(item => item.date === date);
    expect(preview.stats).toMatchObject({ restChanges: 1, clockChanges: 0, preserved: 2, fixed: [] });
    expect(person).toMatchObject({ offMode: "VARIABLE", fixedOffDays: [] });
    expect(day("2026-12-21")).toEqual({ employeeId: "person-1", date: "2026-12-21", kind: "OFF", locked: false });
    for (const date of ["2026-12-10", "2026-12-11", "2026-12-22", "2026-12-25"]) {
      expect(day(date)).toEqual(source.input.assignments.find(item => item.date === date));
    }
    expect(preview.missing).toEqual([]);
    expect(source.input.employees[0].fixedOffDays).toEqual([]);
    expect(source.input.assignments.find(item => item.date === "2026-12-21")?.kind).toBe("WORK");
  });

  it("recusa planilha de outra filial e não altera um dia de trabalho bloqueado", async () => {
    const source = fixture(),
      bytes = exportEscalaXlsx(source, "rest");
    await expect(readScheduleWorkbook(Buffer.from(bytes), { ...source.input, branchCode: "08" })).rejects.toMatchObject({
      status: 422,
      code: "ESCALA_WORKBOOK_CONTENT",
      message: expect.stringContaining("outra filial"),
    });
    const rows = await readScheduleWorkbook(changeCell(bytes, 11, /T\d+/, "F"), source.input);
    expect(() => planScheduleWorkbook(source.input, rows, new Map())).toThrow(/11\/12\/2026 está bloqueado/);
    expect(source.input.assignments.find(item => item.date === "2026-12-11")).toMatchObject({ kind: "WORK", locked: true });
  });

  it("usa as marcações da coluna Horário proposto e vincula o código permanente após aprovação", async () => {
    const target = fixture(),
      source = structuredClone(target);
    const marks = ["09:00", "13:00", "14:00", "18:24"] as const;
    target.input.assignments = target.input.assignments.map(day => (day.kind === "WORK" ? { ...day, locked: false } : day));
    source.input.shifts[0].segments = source.input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 }));
    const legacy = withManualShiftOverride(
      { ...target.input.employees[0], id: "p2", registration: "0002" },
      { catalogCode: null, shiftId: "legacy-choice", markings: marks, effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-12" },
    );
    target.input.employees.push(legacy);
    const bytes = changeCell(exportEscalaXlsx(source, "both"), 22, /T\d+/, "T999");
    const rows = await readScheduleWorkbook(bytes, target.input);
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    expect(plan.missing).toEqual([marks]);
    expect(plan.stats.clockChanges).toBeGreaterThan(0);
    const choice = plan.input.employees[0].manualShiftOverrides?.find(item => item.effectiveFrom <= "2026-12-22" && item.effectiveUntil >= "2026-12-22");
    expect(choice).toMatchObject({ markings: marks });
    expect(plan.input.assignments.find(item => item.date === "2026-12-22")).toMatchObject({ kind: "WORK", shiftId: choice?.shiftId });
    const approved = bindWorkbookCatalog(plan.input, new Map([...workbookClockKeys(rows).keys()].map(key => [key, 1598])), target.input);
    expect(approved.employees[0].manualShiftOverrides?.length).toBeGreaterThan(0);
    expect(approved.employees[0].manualShiftOverrides?.every(item => item.catalogCode === 1598)).toBe(true);
    expect(approved.employees[1].manualShiftOverrides).toEqual(legacy.manualShiftOverrides);
  });

  it.each([
    { legacy: false, locked: false, alternateMinutes: 240 },
    { legacy: true, locked: false, alternateMinutes: 240 },
    { legacy: false, locked: true, alternateMinutes: 240 },
    { legacy: false, locked: false, alternateMinutes: 239 },
  ])(
    "só troca a jornada reduzida de mesma duração, no recorte e sem bloqueio ($legacy $locked $alternateMinutes)",
    async ({ legacy, locked, alternateMinutes }) => {
      const target = fixture(),
        day = "2026-12-16",
        before = "2026-12-15",
        after = "2026-12-17";
      const original = target.input.shifts[0];
      original.segments = [{ start: 420, end: 660, kind: "WORK" }];
      target.input.employees[0] = withManualShiftOverride(target.input.employees[0], {
        catalogCode: null,
        shiftId: original.id,
        markings: ["07:00", "11:00", "00:00", "00:00"],
        effectiveFrom: before,
        effectiveUntil: after,
      });
      target.input.assignments = target.input.assignments.map(item => (item.date === day ? { ...item, locked } : item));
      const source = structuredClone(target);
      const alternate = { id: "alternate-reduced", name: "Reduzido", segments: [{ kind: "WORK" as const, start: 480, end: 480 + alternateMinutes }] };
      source.input.scheduleWorkbookDates = [day];
      source.input.shifts.push(alternate);
      source.input.employees[0] = {
        ...source.input.employees[0],
        shiftIds: [alternate.id],
        manualShiftOverrides: undefined,
        originalShiftIds: undefined,
        manualShiftBaseIds: undefined,
      };
      source.input.assignments = source.input.assignments.map(item => (item.date === day ? { ...item, shiftId: alternate.id } : item));
      const bytes = Buffer.from(exportEscalaXlsx(source, "rest"));
      const rows = await readScheduleWorkbook(legacy ? legacyGrid(bytes) : bytes, target.input);
      if (alternateMinutes !== 240) {
        expect(() => planScheduleWorkbook(target.input, rows, new Map())).toThrow(/manter a jornada cadastrada de 04:00/);
        return;
      }
      const result = planScheduleWorkbook(target.input, rows, new Map());
      const planned = result.input.assignments.find(item => item.date === day);
      expect(result.input.shifts.find(shift => shift.id === planned?.shiftId)?.segments).toEqual(locked ? original.segments : alternate.segments);
      for (const date of [before, after]) {
        expect(manualShiftAt(result.input.employees[0], date)).toBe(original.id);
        expect(result.input.assignments.find(item => item.date === date)).toEqual(target.input.assignments.find(item => item.date === date));
      }
    },
  );

  it("prioriza a planilha desde a primeira coluna visível, preservando configuração, bloqueios e dias ocultos", async () => {
    const target = fixture(),
      source = structuredClone(target);
    const savedShift = target.input.shifts[0].id;
    target.input.employees[0] = withManualShiftOverride(
      {
        ...target.input.employees[0],
        offMode: "MIXED",
        fixedOffDays: [2],
      },
      { catalogCode: 1510, shiftId: savedShift, markings: ["08:00", "12:00", "13:00", "17:24"], effectiveFrom: "2026-12-16", effectiveUntil: "2026-12-16" },
    );
    target.input.assignments = target.input.assignments.map(day => (day.date === "2026-12-14" ? { ...day, locked: true } : day));
    source.input.shifts[0].segments = source.input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 }));
    const exported = exportEscalaXlsx(source, "both");
    const edited = changeCell(changeCell(changeCell(exported, 8, /T\d+/, "F"), 13, /T\d+/, "F"), 14, /F/, "T999");
    const rows = await readScheduleWorkbook(hideDates(edited, 1, 12), target.input);
    expect([...workbookClockKeys(rows).values()]).toEqual([["09:00", "13:00", "14:00", "18:24"]]);
    const plan = planScheduleWorkbook(target.input, rows, new Map()),
      person = plan.input.employees[0];
    const planDay = (date: string) => plan.input.assignments.find(day => day.date === date);
    for (const old of target.input.assignments.filter(day => day.date <= "2026-12-12" || day.date === "2026-12-14")) {
      expect(planDay(old.date)).toEqual(old);
    }
    expect(planDay("2026-12-13")).toMatchObject({ kind: "OFF" });
    const importedShift = manualShiftAt(person, "2026-12-15");
    expect(importedShift).toEqual(expect.any(String));
    expect(importedShift).not.toBe(savedShift);
    expect(planDay("2026-12-15")).toMatchObject({ kind: "WORK", shiftId: importedShift });
    expect(manualShiftAt(person, "2026-12-08")).toBeUndefined();
    expect(manualShiftAt(person, "2026-12-16")).toBe(importedShift);
    expect(planDay("2026-12-16")).toMatchObject({ kind: "WORK", shiftId: importedShift });
    expect(plan.input.shifts.find(shift => shift.id === importedShift)?.segments).toEqual(source.input.shifts[0].segments);
    expect(person).toMatchObject({ offMode: "MIXED", fixedOffDays: [2] });
    expect(plan.stats).toMatchObject({ fixed: [], restChanges: 1 });
  });

  it.each([false, true])("T da planilha substitui folga e horário manual divergente em dia de preferência fixa; legado=%s", async legacy => {
    const target = fixture(),
      source = structuredClone(target);
    const first = "2026-12-15",
      changed = "2026-12-16",
      last = "2026-12-17";
    const original = target.input.shifts[0];
    const originalMarks = ["08:00", "12:00", "13:00", "17:24"] as const;
    const proposedMarks = ["09:00", "13:00", "14:00", "18:24"] as const;
    target.input.employees[0] = withManualShiftOverride(
      {
        ...target.input.employees[0],
        offMode: "MIXED",
        fixedOffDays: [2],
        fixedRestSlots: [
          { enabled: true, weekday: 2 },
          { enabled: false, weekday: null },
        ],
      },
      { catalogCode: 1510, shiftId: original.id, markings: originalMarks, effectiveFrom: first, effectiveUntil: last },
    );
    target.input.assignments = target.input.assignments.map(day =>
      day.date === changed ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false } : day,
    );
    source.input.scheduleWorkbookDates = [changed];
    source.input.shifts[0].segments = source.input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 }));
    const bytes = Buffer.from(exportEscalaXlsx(source, "rest"));
    const rows = await readScheduleWorkbook(legacy ? legacyGrid(bytes) : bytes, target.input);
    expect(rows[0].works.has(changed)).toBe(true);
    expect(rows[0].clocks.get(changed)).toEqual(proposedMarks);

    const plan = planScheduleWorkbook(target.input, rows, new Map());
    const person = plan.input.employees[0],
      selected = manualShiftAt(person, changed);
    expect(selected).toEqual(expect.any(String));
    expect(selected).not.toBe(original.id);
    expect(plan.input.assignments.find(day => day.date === changed)).toMatchObject({ kind: "WORK", shiftId: selected, locked: false });
    expect(plan.input.shifts.find(shift => shift.id === selected)?.segments).toEqual(source.input.shifts[0].segments);
    expect(plan.manualClockChoices).toEqual([]);
    expect(plan.stats).toMatchObject({ restChanges: 1, clockChanges: 1, fixed: [] });
    expect(person.fixedOffDays).toEqual([2]);
    for (const date of [first, last]) {
      expect(manualShiftAt(person, date)).toBe(original.id);
      expect(plan.input.assignments.find(day => day.date === date)).toEqual(target.input.assignments.find(day => day.date === date));
    }
  });

  it.each([false, true])("corrige a jornada manual de 07:24 pela jornada de 08:24 da linha 83 sintética sem seleção; legado=%s", async legacy => {
    const target = fixture(),
      [original] = target.input.shifts;
    const dates = [13, 14, 15, 16, 17, 18, 19].map(day => `2026-12-${day}`);
    target.input.assignments = target.input.assignments.map(day =>
      !dates.includes(day.date)
        ? day
        : [dates[0], dates[6]].includes(day.date)
          ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false }
          : { ...day, kind: "WORK", shiftId: original.id, locked: false },
    );
    const source = structuredClone(target);
    source.input.scheduleWorkbookDates = dates;
    const short = {
      id: "manual-7h24",
      name: "Horário sintético de 7h24",
      segments: [
        { kind: "WORK" as const, start: 480, end: 720 },
        { kind: "BREAK" as const, start: 720, end: 780 },
        { kind: "WORK" as const, start: 780, end: 984 },
      ],
    };
    target.input.shifts.push(short);
    target.input.employees[0] = withManualShiftOverride(target.input.employees[0], {
      catalogCode: 1510,
      shiftId: short.id,
      markings: ["08:00", "12:00", "13:00", "16:24"],
      effectiveFrom: dates[0],
      effectiveUntil: dates[6],
    });
    target.input.assignments = target.input.assignments.map(day => (dates.includes(day.date) && day.kind === "WORK" ? { ...day, shiftId: short.id } : day));
    const before = validateEscala(target.input, { workbookReview: true });
    expect(before.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "WEEKLY_MINUTES",
          date: dates[0],
          message: expect.stringContaining("37:00"),
        }),
      ]),
    );
    const exported = Buffer.from(exportEscalaXlsx(source, "rest"));
    const bytes = changeGrid(legacy ? legacyGrid(exported) : exported, xml =>
      xml.replace(/<row r="5"[\s\S]*?<\/row>/, row => row.replace(/r="([A-Z]*)5"/g, (_, column) => `r="${column}83"`)),
    );
    const rows = await readScheduleWorkbook(bytes, target.input);
    expect(rows[0].line).toBe(83);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1511, archived: false }]));
    const plan = planScheduleWorkbook(target.input, rows, catalog);
    const person = plan.input.employees[0];
    const working = plan.input.assignments.filter(day => dates.includes(day.date) && day.kind === "WORK");
    expect(working).toHaveLength(5);
    expect(plan.manualClockChoices).toEqual([]);
    expect(plan.stats).toMatchObject({ clockChanges: 5, restChanges: 0 });
    for (const day of working) {
      expect(day.shiftId).toBe(original.id);
      expect(manualShiftAt(person, day.date)).toBe(original.id);
      expect(plan.input.shifts.find(shift => shift.id === day.shiftId)?.segments).toEqual(original.segments);
    }
    expect(validateEscala(plan.input, { workbookReview: true }).issues.filter(issue => issue.code === "WEEKLY_MINUTES" && issue.date === dates[0])).toEqual([]);
    expect(plan.input.assignments.filter(day => !dates.includes(day.date))).toEqual(target.input.assignments.filter(day => !dates.includes(day.date)));
  });

  it.each(["WORK", "OFF"] as const)(
    "reimporta o Horário proposto editado em dia antes salvo como %s, sem tocar no bloqueio nem no dia fora da planilha",
    async previous => {
      const target = fixture(),
        [original] = target.input.shifts;
      const first = "2026-12-15",
        changed = "2026-12-16",
        locked = "2026-12-17";
      const originalMarks = ["08:00", "12:00", "13:00", "17:24"] as const;
      const nextMarks = ["09:00", "13:00", "14:00", "18:24"] as const;
      target.input.employees[0] = withManualShiftOverride(target.input.employees[0], {
        catalogCode: 1510,
        shiftId: original.id,
        markings: originalMarks,
        effectiveFrom: first,
        effectiveUntil: locked,
      });
      target.input.assignments = target.input.assignments.map(day =>
        [first, changed, locked].includes(day.date) ? { ...day, kind: "WORK", shiftId: original.id, locked: day.date === locked } : day,
      );
      const source = structuredClone(target);
      source.input.scheduleWorkbookDates = [changed, locked];
      const bytes = changeGrid(exportEscalaXlsx(source, "both"), xml =>
        xml.replace(/(<c r="E5"[^>]*><is><t[^>]*>)[^<]*(<\/t>)/u, (_, before, after) => `${before}09:00-13:00 / 14:00-18:24${after}`),
      );
      if (previous === "OFF")
        target.input.assignments = target.input.assignments.map(day =>
          day.date === changed ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false } : day,
        );
      const rows = await readScheduleWorkbook(bytes, target.input);
      expect(rows[0].clocks.get(changed)).toEqual(nextMarks);
      expect(rows[0]).toMatchObject({ proposedClockEdited: true, works: new Set([changed, locked]) });
      const result = planScheduleWorkbook(target.input, rows, new Map([...workbookClockKeys(rows)].map(([key]) => [key, { code: 1511, archived: false }])));
      const person = result.input.employees[0];
      expect(result.stats.clockChanges).toBe(1);
      expect(result.input.assignments.find(day => day.date === changed)).toMatchObject({ kind: "WORK", shiftId: manualShiftAt(person, changed) });
      expect(person.manualShiftOverrides).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            catalogCode: 1511,
            markings: nextMarks,
            effectiveFrom: changed,
            effectiveUntil: changed,
          }),
        ]),
      );
      for (const date of [first, locked]) {
        expect(manualShiftAt(person, date)).toBe(original.id);
        expect(result.input.assignments.find(day => day.date === date)).toEqual(target.input.assignments.find(day => day.date === date));
      }
    },
  );

  it("troca a folga de Icaraíma por trabalho no horário manual já vigente, sem distorcer a semana do Natal", async () => {
    const target = fixture("02"),
      [base] = target.input.shifts;
    const dates = ["20", "21", "22", "23", "24", "25", "26"].map(day => `2026-12-${day}`);
    const [sunday, monday, tuesday, oldRest, thursday, christmas, saturday] = dates;
    const markings = ["08:00", "12:00", "13:00", "17:24"] as const;
    const manualId = "manual-december";
    target.input.restRulesVersion = 3;
    target.input.policy.paidHolidayDates = [christmas];
    target.input.shifts.push({ ...base, id: manualId });
    target.input.employees[0] = withManualShiftOverride(target.input.employees[0], {
      catalogCode: 1510,
      shiftId: manualId,
      markings,
      effectiveFrom: monday,
      effectiveUntil: saturday,
    });
    target.input.assignments = target.input.assignments.map(day => {
      if ([sunday, oldRest].includes(day.date)) return { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false };
      if ([monday, tuesday, thursday, saturday].includes(day.date)) return { ...day, shiftId: manualId };
      return day;
    });
    target.input = materializeManualShiftOverrides(target.input);
    const source = structuredClone(target);
    source.input.scheduleWorkbookDates = dates;
    source.input.assignments = source.input.assignments.map(day => {
      if (day.date === thursday) return { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false };
      if ([monday, tuesday, oldRest, saturday].includes(day.date)) return { ...day, kind: "WORK", shiftId: manualId };
      return day;
    });
    const bytes = Buffer.from(exportEscalaXlsx(source, "rest"));
    const rows = await readScheduleWorkbook(bytes, target.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const result = planScheduleWorkbook(target.input, rows, catalog, true);
    // The ordinary shift aliases the same clocks; the newly worked day must still use the manual ID.
    expect(result.input.assignments.find(day => day.date === oldRest)).toMatchObject({ kind: "WORK", shiftId: manualId });
    expect(result.input.assignments.filter(day => dates.includes(day.date) && day.kind === "OFF").map(day => day.date)).toEqual([sunday, thursday]);
    expect(result.input.assignments.find(day => day.date === christmas)).toEqual(target.input.assignments.find(day => day.date === christmas));
    expect(result.input.employees[0].manualShiftOverrides).toEqual(target.input.employees[0].manualShiftOverrides);
    expect(validateEscala(result.input, { workbookReview: true }).issues.filter(issue => issue.date === sunday && issue.severity === "ERROR")).toEqual([]);
    const protectedInput = { ...target.input, assignments: target.input.assignments.map(day => (day.date === oldRest ? { ...day, locked: true } : day)) };
    const locked = planScheduleWorkbook(protectedInput, rows, catalog, true);
    expect(locked.input.assignments.find(day => day.date === oldRest)).toMatchObject({ kind: "OFF", locked: true });
  });

  it("ignora uma coluna oculta no meio sem deslocar as datas ao redor", async () => {
    const target = fixture(),
      source = structuredClone(target);
    source.input.shifts[0].segments = source.input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 }));
    const exported = exportEscalaXlsx(source, "both");
    const edited = [17, 18, 19].reduce((bytes, day) => changeCell(bytes, day, /T\d+/, "F"), exported);
    const rows = await readScheduleWorkbook(hideDates(edited, 18, 18), target.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const plan = planScheduleWorkbook(target.input, rows, catalog);
    expect(plan.input.assignments.filter(day => ["2026-12-17", "2026-12-18", "2026-12-19"].includes(day.date)).map(day => [day.date, day.kind])).toEqual([
      ["2026-12-17", "OFF"],
      ["2026-12-18", "WORK"],
      ["2026-12-19", "OFF"],
    ]);
    const person = plan.input.employees[0];
    expect(manualShiftAt(person, "2026-12-16")).toEqual(expect.any(String));
    expect(manualShiftAt(person, "2026-12-18")).toBeUndefined();
    expect(manualShiftAt(person, "2026-12-20")).toEqual(expect.any(String));
    expect(plan.stats.restChanges).toBe(2);
  });

  it.each([false, true])("reimporta jornadas contínuas sem fragmentar em folgas; legado=%s", async legacy => {
    const target = fixture(),
      [original] = target.input.shifts;
    const left = "2026-12-13",
      right = "2026-12-31",
      locked = "2026-12-21";
    const originalMarks = ["08:00", "12:00", "13:00", "17:24"] as const;
    const nextMarks = ["09:00", "13:00", "14:00", "18:24"] as const;
    target.input.employees[0] = withManualShiftOverride(target.input.employees[0], {
      catalogCode: 1510,
      shiftId: original.id,
      markings: originalMarks,
      effectiveFrom: left,
      effectiveUntil: right,
    });
    const off = new Set([13, 16, 19, 23, 27, 29].map(day => `2026-12-${day}`));
    target.input.assignments = target.input.assignments.map(day =>
      day.date === locked
        ? { ...day, locked: true }
        : day.date >= left && day.date <= right && day.kind !== "HOLIDAY"
          ? off.has(day.date)
            ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false }
            : { ...day, kind: "WORK", shiftId: original.id, locked: false }
          : day,
    );
    const source = structuredClone(target);
    source.input.scheduleWorkbookDates = visibleDates(source.input).filter(date => date > left && date <= right);
    const exported = exportEscalaXlsx(source, "both");
    const bytes = changeGrid(legacy ? legacyGrid(exported) : exported, xml =>
      xml.replace(/(<c r="E5"[^>]*><is><t[^>]*>)[^<]*(<\/t>)/u, (_, before, after) => `${before}09:00-13:00 / 14:00-18:24${after}`),
    );
    const rows = await readScheduleWorkbook(bytes, target.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1511, archived: false }]));
    const plan = planScheduleWorkbook(target.input, rows, catalog);
    expect(plan.manualClockChoices).toEqual([]);
    expect(plan.stats).toMatchObject({ clockChanges: 11, restChanges: 0 });
    const person = plan.input.employees[0];
    expect(person.manualShiftOverrides).toHaveLength(4);
    expect(person.manualShiftOverrides?.filter(choice => choice.catalogCode === 1511)).toEqual([
      expect.objectContaining({ markings: nextMarks, effectiveFrom: "2026-12-14", effectiveUntil: "2026-12-20" }),
      expect.objectContaining({ markings: nextMarks, effectiveFrom: "2026-12-22", effectiveUntil: right }),
    ]);
    expect(manualShiftAt(person, locked)).toBe(original.id);
    for (const day of target.input.assignments.filter(day => day.date < left || day.kind !== "WORK" || day.locked)) {
      expect(plan.input.assignments.find(planned => planned.date === day.date)).toEqual(day);
    }
  });

  it("preserva ausência de registro e folga já salva se a célula da escala estiver vazia ou for NP", async () => {
    const target = fixture(),
      workbook = structuredClone(target);
    const protectedDates = ["2026-12-15", "2026-12-17", "2026-12-19", "2026-12-20", "2026-12-22"];
    target.input.assignments = target.input.assignments.flatMap(day => {
      if (protectedDates.slice(2).includes(day.date)) return [];
      if (!protectedDates.includes(day.date)) return [day];
      return [{ employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false }];
    });
    const source = exportEscalaXlsx(workbook, "both");
    const edited = [
      [15, "NP"],
      [17, ""],
      [19, "NP"],
      [20, ""],
    ].reduce<Uint8Array>((book, [day, value]) => changeCell(book, Number(day), /T\d+/, String(value)), source);
    const [row] = await readScheduleWorkbook(Buffer.from(edited), target.input);
    expect(row.clocks.has("2026-12-22")).toBe(true);
    expect(protectedDates.slice(0, 4).every(date => !row.clocks.has(date))).toBe(true);
    const result = planScheduleWorkbook(target.input, [row], new Map());
    const getDay = (input: EscalaWorkspace["input"], date: string) => input.assignments.find(day => day.date === date);
    for (const date of protectedDates.slice(0, 4)) {
      expect(getDay(result.input, date)).toEqual(getDay(target.input, date));
    }
    expect(getDay(result.input, "2026-12-22")).toMatchObject({ kind: "WORK" });
    expect(protectedDates.slice(0, 4).every(date => !manualShiftAt(result.input.employees[0], date))).toBe(true);
  });

  it("preserva o histórico oculto e confirma uma folga fixa recorrente pelos dias visíveis", async () => {
    const target = fixture();
    const original = target.input.employees[0];
    original.fixedRestSlots = [
      { enabled: false, weekday: null },
      { enabled: false, weekday: null },
    ];
    const snapshot = structuredClone(target.input.assignments.filter(day => day.date < "2026-12-13"));
    const bytes = [15, 22, 29].reduce((book, day) => changeCell(book, day, /T\d+/, "F"), exportEscalaXlsx(target, "both"));
    const rows = await readScheduleWorkbook(hideDates(bytes, 1, 12), target.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const { input, stats } = planScheduleWorkbook(target.input, rows, catalog);
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
    expect(input.assignments.filter(day => day.date < "2026-12-13")).toEqual(snapshot);
    expect(input.scheduleWorkbookLegacyPrefixOmitted).toBeUndefined();
    expect(stats.legacyPrefix).toBeUndefined();
    expect(input.employees[0]).toMatchObject({
      fixedOffDays: [1],
      offMode: "MIXED",
      fixedRestSlots: [
        { enabled: true, weekday: 1 },
        { enabled: false, weekday: null },
      ],
    });
    expect(stats.fixed).toEqual([{ registration: "0001", days: ["terça"] }]);
    expect(validateEscala(input).issues.some(issue => issue.code === "FIXED_OFF")).toBe(false);
    expect(operationalDates(input)).toEqual(visibleDates(input).slice(12));
    const exported = exportEscalaXlsx({ ...target, input }, "both");
    const [roundTrip] = await readScheduleWorkbook(Buffer.from(exported), target.input);
    expect(roundTrip.dates).toEqual(operationalDates(input));
    expect(escalaInputSchema.safeParse({ ...input, scheduleWorkbookDates: ["2026-12-14", "2026-12-13"] }).success).toBe(false);
  });

  it.each([
    { prefix: "sem colunas", preserveImplicitLocks: false, cleared: 10, protectedCount: 2 },
    { prefix: "vazio e NP", preserveImplicitLocks: true, cleared: 9, protectedCount: 3 },
    { prefix: "NP e FV de realocação", preserveImplicitLocks: true, cleared: 9, protectedCount: 3 },
  ])("limpa somente dias editáveis de 01 a 12/12 quando o prefixo está $prefix", async ({ prefix, preserveImplicitLocks, cleared, protectedCount }) => {
    const target = fixture("07"),
      source = structuredClone(target);
    const newPeriod = visibleDates(target.input).slice(12);
    source.input.assignments = source.input.assignments.filter(day => day.date >= "2026-12-13");
    if (prefix === "sem colunas") source.input.scheduleWorkbookDates = newPeriod;
    if (prefix === "NP e FV de realocação") {
      source.input.trainingTransfers = target.input.trainingTransfers = [
        {
          id: "december-transfer",
          direction: "INBOUND",
          peerWorkspaceId: "origin",
          peerBranchCode: "18",
          employeeId: "peer",
          registration: "0912",
          employeeName: "Pessoa em treinamento",
          startDate: "2026-12-15",
          endDate: "2026-12-15",
          days: [{ date: "2026-12-15", kind: "OFF" }],
        },
      ];
    }
    let bytes = Buffer.from(exportEscalaXlsx(source, "both"));
    if (prefix === "vazio e NP") bytes = changeCell(bytes, 2, /NP/, "");
    const old = target.input.assignments.find(day => day.date === "2026-12-09");
    if (old) delete old.locked;
    const rows = await readScheduleWorkbook(bytes, target.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const { input, stats } = planScheduleWorkbook(target.input, rows, catalog, preserveImplicitLocks);
    expect(escalaInputSchema.parse(input).scheduleWorkbookLegacyPrefixOmitted).toBe(true);
    expect(operationalDates(input)).toEqual(newPeriod);
    expect(stats.legacyPrefix).toEqual({ cleared, protected: protectedCount });
    expect(input.assignments.filter(day => day.date < "2026-12-13").map(day => [day.date, day.kind])).toEqual([
      ...(preserveImplicitLocks ? [["2026-12-09", "WORK"]] : []),
      ["2026-12-10", "ABSENCE"],
      ["2026-12-11", "WORK"],
    ]);
    expect(input.assignments.filter(day => day.date >= "2026-12-13")).toEqual(target.input.assignments.filter(day => day.date >= "2026-12-13"));
    expect(target.input.assignments.filter(day => day.date < "2026-12-13")).toHaveLength(12);
  });

  it.each([false, true])("mantém a decisão do histórico ao reimportar menos datas com omissão anterior=%s", async omitted => {
    const target = fixture("06");
    if (omitted) target.input.scheduleWorkbookLegacyPrefixOmitted = true;
    target.input.scheduleWorkbookDates = visibleDates(target.input).slice(12);
    if (omitted) target.input.assignments = target.input.assignments.filter(day => day.date >= "2026-12-13" || day.locked === true);
    const source = structuredClone(target);
    source.input.scheduleWorkbookDates = ["2026-12-15", "2026-12-16"];
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "both")), target.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const { input, stats } = planScheduleWorkbook(target.input, rows, catalog);
    expect(input.scheduleWorkbookLegacyPrefixOmitted).toBe(omitted ? true : undefined);
    expect(operationalDates(input)).toEqual(source.input.scheduleWorkbookDates);
    expect(stats.legacyPrefix).toBeUndefined();
    expect(input.assignments).toEqual(target.input.assignments);
  });

  it.each([
    { locked: false, mode: "modern" },
    { locked: true, mode: "modern" },
    { locked: false, mode: "legacy-coded" },
    { locked: true, mode: "legacy-coded" },
    { locked: false, mode: "legacy-bare" },
    { locked: true, mode: "legacy-bare" },
  ])("trata mudança de folga fixa com bloqueio=$locked em formato $mode", async ({ locked, mode }) => {
    const target = fixture();
    const person = target.input.employees[0];
    person.offMode = "MIXED";
    person.fixedOffDays = [0];
    const mondays = ["2026-12-14", "2026-12-21", "2026-12-28"];
    const tuesdays = ["2026-12-15", "2026-12-22", "2026-12-29"];
    target.input.assignments = target.input.assignments.map(day =>
      mondays.includes(day.date) ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: locked && day.date === mondays[0] } : day,
    );
    const workbook = structuredClone(target),
      shiftId = target.input.shifts[0].id;
    workbook.input.assignments = workbook.input.assignments.map(day =>
      mondays.includes(day.date)
        ? { employeeId: day.employeeId, date: day.date, kind: "WORK", shiftId, locked: false }
        : tuesdays.includes(day.date)
          ? { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false }
          : day,
    );
    const exported = exportEscalaXlsx(workbook, "rest");
    const edited =
      mode === "modern" ? exported : [14, 21, 28].reduce((book, day) => changeCell(book, day, /T/, mode === "legacy-bare" ? "t" : "T01"), legacyGrid(exported));
    const rows = await readScheduleWorkbook(hideDates(edited, 1, 12), target.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    const result = planScheduleWorkbook(target.input, rows, catalog);
    expect(result.input.employees[0].fixedOffDays).toEqual(locked ? [0] : [1]);
    expect(result.input.assignments.filter(day => mondays.includes(day.date)).map(day => day.kind)).toEqual([locked ? "OFF" : "WORK", "WORK", "WORK"]);
    expect(result.input.assignments.filter(day => tuesdays.includes(day.date)).every(day => day.kind === "OFF")).toBe(true);
    expect(result.input.assignments.find(day => day.date === mondays[0])?.locked).toBe(locked);
  });

  it("usa a quarta-feira da última semana incompleta como observação e não deduz duas fixas ambiguamente", async () => {
    const target = fixture(),
      book = exportEscalaXlsx(target, "rest");
    const bytes = [23, 30].reduce((file, day) => changeCell(file, day, /T\d+/, "F"), book);
    const rows = await readScheduleWorkbook(hideDates(bytes, 1, 22), target.input);
    const catalog = new Map([...workbookClockKeys(rows).keys()].map(key => [key, { code: 1510, archived: false }]));
    expect(planScheduleWorkbook(target.input, rows, catalog).input.employees[0].fixedOffDays).toEqual([2]);
    const mixed = [24, 31].reduce((file, day) => changeCell(file, day, /T\d+/, "F"), bytes);
    const ambiguousRows = await readScheduleWorkbook(hideDates(mixed, 1, 22), target.input);
    expect(planScheduleWorkbook(target.input, ambiguousRows, catalog).input.employees[0].fixedOffDays).toEqual([]);
  });

  it("preserva as datas de variantes automáticas no XLSX somente de folgas", async () => {
    const target = fixture(),
      original = target.input.shifts[0];
    const alternate = {
      ...original,
      id: "outro",
      segments: original.segments.map(segment => ({
        ...segment,
        start: segment.start + 60,
        end: segment.end + 60,
      })),
    };
    target.input.shifts.push(alternate);
    target.input.employees[0].shiftIds.push(alternate.id);
    target.input.scheduleWorkbookDates = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-18"];
    target.input.assignments = target.input.assignments.map(day => (day.date === "2026-12-16" ? { ...day, shiftId: alternate.id } : day));
    const [row] = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(target, "rest")), target.input);
    expect([...row.clocks].sort(([first], [second]) => first.localeCompare(second))).toEqual([
      ["2026-12-15", ["08:00", "12:00", "13:00", "17:24"]],
      ["2026-12-16", ["09:00", "13:00", "14:00", "18:24"]],
      ["2026-12-18", ["08:00", "12:00", "13:00", "17:24"]],
    ]);
    expect([...row.rests]).toEqual(["2026-12-14"]);
  });

  it.each(["both", "rest"] as const)("lê o horário reduzido na data certa mesmo quando já cadastrado e omitido de Horarios (%s)", async mode => {
    const target = fixture(),
      regularDate = "2026-12-04",
      reducedDate = "2026-12-05";
    target.input.mixed42Sectors = ["Caixa"];
    target.input.scheduleWorkbookDates = [regularDate, reducedDate];
    target.input.shifts.push({ id: "reduced", name: "Reduzido", segments: [{ start: 420, end: 660, kind: "WORK" }] });
    target.input.employees[0].shiftIds.push("reduced");
    target.input.assignments = target.input.assignments.map(day => (day.date === reducedDate ? { ...day, shiftId: "reduced" } : day));
    const bytes = Buffer.from(exportEscalaXlsx(target, mode, new Set(["reduced"])));
    if (mode === "both") {
      expect(strFromU8(unzipSync(bytes)["xl/workbook.xml"])).not.toContain('name="Horarios"');
      const legacy = (output: Uint8Array, omitted?: ReadonlySet<string>) => {
        const files = unzipSync(output),
          path = "xl/worksheets/sheet1.xml";
        const grid = visibleLegacyReference(strFromU8(files[path]));
        expect(grid.match(/ — Aplicado: /g)).toHaveLength(2);
        files[path] = strToU8(grid.replace(/ — Aplicado: [^<|]+(?= \| T\d+\s|<\/t>)/g, ""));
        const hours = unzipSync(exportEscalaXlsx(target, "hours", omitted));
        files["xl/worksheets/sheet2.xml"] = hours[path];
        files["xl/workbook.xml"] = strToU8(
          strFromU8(files["xl/workbook.xml"]).replace("</sheets>", '<sheet name="Horarios" sheetId="2" r:id="rId2"/></sheets>'),
        );
        files["xl/_rels/workbook.xml.rels"] = strToU8(
          strFromU8(files["xl/_rels/workbook.xml.rels"])
            .replace('Id="rId2"', 'Id="rId3"')
            .replace(
              "</Relationships>",
              '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
            ),
        );
        files["[Content_Types].xml"] = strToU8(
          strFromU8(files["[Content_Types].xml"]).replace(
            "</Types>",
            '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
          ),
        );
        return Buffer.from(zipSync(files));
      };
      const [complete] = await readScheduleWorkbook(legacy(exportEscalaXlsx(target, "both")), target.input);
      expect(complete.clocks.get(reducedDate)).toEqual(["07:00", "11:00", "00:00", "00:00"]);
      await expect(readScheduleWorkbook(legacy(bytes, new Set(["reduced"])), target.input)).rejects.toThrow(/sem indicação clara de datas/);
    }
    const [row] = await readScheduleWorkbook(bytes, target.input);
    expect(row.clocks.get(regularDate)).toEqual(["08:00", "12:00", "13:00", "17:24"]);
    expect(row.clocks.get(reducedDate)).toEqual(["07:00", "11:00", "00:00", "00:00"]);
  });

  it.each([true, false])("importa marcações datadas de jornada reduzida apenas quando mantêm a duração (%s)", async sameDuration => {
    const target = fixture(),
      firstDate = "2026-12-15",
      secondDate = "2026-12-16";
    const original = target.input.shifts[0];
    original.segments = [{ start: 420, end: 660, kind: "WORK" }];
    target.input.scheduleWorkbookDates = [firstDate, secondDate];
    const source = structuredClone(target);
    source.input.shifts.push({
      id: "reduced-alternate",
      name: "Reduzido alternativo",
      segments: sameDuration
        ? [{ start: 480, end: 720, kind: "WORK" }]
        : [
            { start: 480, end: 660, kind: "WORK" },
            { start: 660, end: 675, kind: "BREAK" },
            { start: 675, end: 795, kind: "WORK" },
          ],
    });
    source.input.assignments = source.input.assignments.map(day => (day.date === secondDate ? { ...day, shiftId: "reduced-alternate" } : day));
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "rest")), target.input);
    if (!sameDuration) {
      expect(() => planScheduleWorkbook(target.input, rows, new Map())).toThrow(/manter a jornada cadastrada de 04:00/);
      return;
    }
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    expect(manualShiftAt(plan.input.employees[0], firstDate)).toBe(original.id);
    const selected = manualShiftAt(plan.input.employees[0], secondDate);
    expect(selected).not.toBe(original.id);
    expect(plan.input.shifts.find(shift => shift.id === selected)?.segments).toEqual([{ start: 480, end: 720, kind: "WORK" }]);
    expect(plan.input.assignments.find(day => day.date === secondDate)?.shiftId).toBe(selected);
  });

  it.each([
    { legacy: false, locked: false },
    { legacy: true, locked: false },
    { legacy: false, locked: true },
  ])("troca o horário reduzido em recorte com horário manual anterior (modelo antigo=$legacy, bloqueado=$locked)", async ({ legacy, locked }) => {
    const target = fixture(),
      day = "2026-12-16";
    const before = "2026-12-15",
      after = "2026-12-17";
    const original = target.input.shifts[0];
    original.segments = [{ start: 420, end: 660, kind: "WORK" }];
    target.input.employees[0] = withManualShiftOverride(target.input.employees[0], {
      catalogCode: null,
      shiftId: original.id,
      markings: ["07:00", "11:00", "00:00", "00:00"],
      effectiveFrom: before,
      effectiveUntil: after,
    });
    target.input.assignments = target.input.assignments.map(item => (item.date === day ? { ...item, locked } : item));
    const source = structuredClone(target);
    const alternate = { id: "alternate-reduced", name: "08:00–12:00", segments: [{ kind: "WORK" as const, start: 480, end: 720 }] };
    source.input.scheduleWorkbookDates = [day];
    source.input.shifts.push(alternate);
    source.input.employees[0] = {
      ...source.input.employees[0],
      shiftIds: [alternate.id],
      manualShiftOverrides: undefined,
      originalShiftIds: undefined,
      manualShiftBaseIds: undefined,
    };
    source.input.assignments = source.input.assignments.map(item => (item.date === day ? { ...item, shiftId: alternate.id } : item));
    const xlsx = Buffer.from(exportEscalaXlsx(source, "rest"));
    const rows = await readScheduleWorkbook(legacy ? legacyGrid(xlsx) : xlsx, target.input);
    expect(rows[0].clocks.get(day)).toEqual(["08:00", "12:00", "00:00", "00:00"]);

    const result = planScheduleWorkbook(target.input, rows, new Map());
    const planned = result.input.assignments.find(item => item.date === day);
    expect(result.input.shifts.find(shift => shift.id === planned?.shiftId)?.segments).toEqual(locked ? original.segments : alternate.segments);
    for (const date of [before, after]) {
      expect(manualShiftAt(result.input.employees[0], date)).toBe(original.id);
      expect(result.input.assignments.find(item => item.date === date)).toEqual(target.input.assignments.find(item => item.date === date));
    }
  });

  it.each([
    { modern: false, reference: "ENC" },
    { modern: false, reference: "" },
    { modern: true, reference: "ENC" },
    { modern: true, reference: "" },
    { modern: true, reference: "00:00 00:00 00:00 00:00" },
    { modern: false, reference: "00:00-00:00/00:00-00:00" },
  ])(
    "substitui folgas antigas por T sem horário na Hiper (formato moderno=$modern, referência='$reference')",
    async ({ modern, reference }) => {
      const target = fixture("07"),
        person = target.input.employees[0];
      target.input.employees = [{ ...person, shiftIds: [], scheduleMode: "UNTIMED" }];
      const asDuty = (day: EscalaAssignment): EscalaAssignment => ({ employeeId: day.employeeId, date: day.date, kind: "DUTY", locked: false });
      const previousRests = ["2026-12-15", "2026-12-16"];
      const protectedDates = ["2026-12-07", "2026-12-20", "2026-12-21", "2026-12-25"];
      target.input.assignments = target.input.assignments.map((day): EscalaAssignment => {
        if (previousRests.includes(day.date) || day.date === "2026-12-20") return { ...asDuty(day), kind: "OFF", locked: day.date.endsWith("-20") };
        if (day.date === "2026-12-21") return { ...asDuty(day), kind: "ABSENCE", absenceSource: "MANUAL", locked: true };
        return day.date < "2026-12-13" || day.kind === "HOLIDAY" ? day : asDuty(day);
      });
      const workbook = structuredClone(target);
      workbook.input.assignments = workbook.input.assignments.map(day =>
        day.date < "2026-12-13" ? day : ["2026-12-14", "2026-12-17"].includes(day.date) ? { ...asDuty(day), kind: "OFF" } : asDuty(day),
      );
      const exportBytes = exportEscalaXlsx(workbook, "rest");
      let bytes = changeGrid(modern ? exportBytes : legacyGrid(exportBytes), xml => {
        const row = /<c r="B(\d+)"[^>]*><is><t[^>]*>0001<\/t>/.exec(xml)?.[1];
        const cell = new RegExp(`(<c r="E${row}"[^>]*><is><t[^>]*>)[^<]*(</t>)`);
        expect(xml).toMatch(cell);
        return xml.replace(cell, `$1${reference}$2`);
      });
      for (const day of [13, 15, 16, 18, 19, 20, 21, 25]) bytes = changeCell(bytes, day, /(?:ENC|FE)/, "T");
      const rows = await readScheduleWorkbook(hideDates(bytes, 1, 12), target.input);
      const plan = planScheduleWorkbook(target.input, rows, new Map());
      expect(plan.input.assignments.filter(day => day.date >= "2026-12-13" && day.date <= "2026-12-19").map(day => [day.date, day.kind])).toEqual([
        ["2026-12-13", "DUTY"],
        ["2026-12-14", "OFF"],
        ["2026-12-15", "DUTY"],
        ["2026-12-16", "DUTY"],
        ["2026-12-17", "OFF"],
        ["2026-12-18", "DUTY"],
        ["2026-12-19", "DUTY"],
      ]);
      expect(plan.input.assignments.filter(day => protectedDates.includes(day.date))).toEqual(
        target.input.assignments.filter(day => protectedDates.includes(day.date)),
      );
      expect(plan.input.assignments.filter(day => day.date >= "2026-12-13").every(day => !day.shiftId)).toBe(true);
      expect(plan.input.shifts).toEqual(target.input.shifts);
      expect([...plan.usedClocks]).toEqual([]);
      expect(plan.missing).toEqual([]);
      // Com cobertura, em servidor carregado, o XLSX completo passa dos 5 s padrão; sem ela leva menos de 1 s.
    },
    15_000,
  );

  it.each(["TIMED", "MISSING"] as const)("mantém T sem horário incompatível com o cadastro %s", async scheduleMode => {
    const target = fixture("07"),
      date = "2026-12-14";
    const person = target.input.employees[0];
    target.input.employees = [{ ...person, scheduleMode, shiftIds: scheduleMode === "TIMED" ? person.shiftIds : [] }];
    const workbook = structuredClone(target);
    workbook.input.employees = [{ ...person, shiftIds: [], scheduleMode: "UNTIMED" }];
    workbook.input.assignments = [{ employeeId: person.id, date, kind: "DUTY", locked: false }];
    const modern = changeCell(exportEscalaXlsx(workbook, "rest"), 14, /ENC/, "T");
    await expect(readScheduleWorkbook(modern, target.input)).rejects.toThrow(/Falta um horário/);
    const rows = await readScheduleWorkbook(legacyGrid(modern), target.input);
    const { input } = planScheduleWorkbook(target.input, rows, new Map());
    expect(input.assignments.find(day => day.date === date)).toEqual(target.input.assignments.find(day => day.date === date));
  });

  it.each([undefined, "MISSING"] as const)("valida a presença importada do ENC legado com modo %s", async scheduleMode => {
    const target = fixture("07"),
      date = "2026-12-15";
    const person = {
      ...target.input.employees[0],
      scheduleMode,
      shiftIds: [],
      sourceSchedule: {
        report: "FPRE136" as const,
        code: "ENC",
        description: "Referência sintética sem controle",
        weekday: "00:00-00:00 / 00:00-00:00",
        saturday: "00:00-00:00 / 00:00-00:00",
      },
    };
    const duty = { employeeId: person.id, date, kind: "DUTY" as const, locked: false };
    target.input.employees = [person];
    target.input.assignments = [];
    const workbook = { ...target, input: { ...target.input, employees: [{ ...person, scheduleMode: "UNTIMED" as const }], assignments: [duty] } };
    const bytes = changeCell(exportEscalaXlsx(workbook, "rest"), 15, /ENC/, "T");
    const rows = await readScheduleWorkbook(bytes, target.input);
    const planned = escalaInputSchema.parse(planScheduleWorkbook(target.input, rows, new Map()).input);

    expect(planned.assignments).toEqual([duty]);
    expect(planned.employees[0]).toMatchObject({ scheduleMode: "UNTIMED", shiftIds: [], sourceSchedule: person.sourceSchedule });
    const issues = validateSavedEscala(planned).issues.map(issue => issue.code);
    expect(issues).not.toContain("SCHEDULE_MODE");
    expect(issues).not.toContain("MISSING_SCHEDULE");
    expect(target.input.employees[0].scheduleMode).toBe(scheduleMode);
  });

  it("recusa horário explícito com T para quem não tem controle de horário", async () => {
    const target = fixture("07"),
      workbook = structuredClone(target);
    workbook.input.scheduleWorkbookDates = ["2026-12-15"];
    target.input.employees[0] = { ...target.input.employees[0], shiftIds: [], scheduleMode: "UNTIMED" };
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(workbook, "rest")), target.input);
    expect(() => planScheduleWorkbook(target.input, rows, new Map())).toThrow(/não tem controle de horário/);
  });

  it("usa Txx com referência ENC somente para presença de quem já é cadastrado sem horário", async () => {
    const target = fixture("06"),
      date = "2026-12-19";
    const person = target.input.employees[0];
    target.input.employees = [{ ...person, shiftIds: [], scheduleMode: "UNTIMED" }];
    target.input.assignments = [];
    const exported = exportEscalaXlsx(
      { ...target, input: { ...target.input, assignments: [{ employeeId: person.id, date, kind: "DUTY", locked: false }] } },
      "rest",
    );
    const files = unzipSync(exported),
      path = "xl/worksheets/sheet1.xml";
    const xml = strFromU8(files[path]);
    const line = /<c r="B(\d+)"[^>]*><is><t[^>]*>0001<\/t>/.exec(xml)?.[1];
    const clock = new RegExp(`(<c r="E${line}"[^>]*><is><t[^>]*>)[^<]*(</t>)`);
    expect(xml).toMatch(clock);
    files[path] = strToU8(xml.replace(clock, "$1ENC$2"));
    const bytes = changeCell(zipSync(files), 19, /ENC/, "T12");
    const rows = await readScheduleWorkbook(bytes, target.input);
    expect(rows[0].clocks.size).toBe(0);
    expect(planScheduleWorkbook(target.input, rows, new Map()).input.assignments).toEqual([{ employeeId: person.id, date, kind: "DUTY", locked: false }]);
    target.input.employees = [person];
    expect(planScheduleWorkbook(target.input, rows, new Map()).input.assignments).toEqual([]);
  });

  it("usa o trabalho histórico preservado para conferir o descanso na entrada do período", () => {
    const { input } = fixture();
    input.scheduleWorkbookDates = ["2026-12-13"];
    const normal = input.shifts[0];
    input.shifts.push({
      ...normal,
      id: "turno-historico",
      segments: normal.segments.map(segment => ({
        ...segment,
        start: segment.start + 360,
        end: segment.end + 360,
      })),
    });
    input.employees[0].shiftIds.push("turno-historico");
    input.assignments = [
      { kind: "WORK", employeeId: "person-1", date: "2026-12-12", locked: true, shiftId: "turno-historico" },
      { kind: "WORK", employeeId: "person-1", date: "2026-12-13", locked: false, shiftId: normal.id },
    ];
    const { issues, summaries } = validateEscala(input);
    expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "INTER_SHIFT_REST", date: "2026-12-13" })]));
    expect(issues.some(issue => issue.code === "DAY_PENDING" || issue.code === "STORE_CLOSING_EXCEEDED")).toBe(false);
    expect(summaries[0].workedMinutes).toBe(504);
  });

  it("recusa a importação se todas as colunas de data estão ocultas", async () => {
    const target = fixture(),
      bytes = hideDates(exportEscalaXlsx(target, "both"), 1, 31);
    await expect(readScheduleWorkbook(bytes, target.input)).rejects.toMatchObject({ status: 422, code: "ESCALA_WORKBOOK_CONTENT" });
  });
});
