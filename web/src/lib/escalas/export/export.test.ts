import { describe, expect, it } from "vitest";
import { readSheet } from "read-excel-file/node";
import { strFromU8, unzipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { addDays, dateRange, weekStart } from "../dates";
import { exportEscalaPdf, exportEscalaXlsx } from "./export";
import { VACATION_SHEET } from "./export-vacation-sheet";
import type { EscalaWorkspace } from "../types";
import { buildEscalaSchedule, escalaDuration } from "../presentation/presentation";
import { exportedPdfRowPattern, exportedDurationMinutes } from "./export-test-utils";
import { coverageBasis } from "../generation/automatic-coverage";
import { analyzeCoverage } from "../staffing/coverage-analysis";
import { readScheduleWorkbook } from "../workbook/schedule-workbook";
import { SCHEDULE_WORKBOOK_CLOCK_METADATA } from "../workbook/schedule-workbook-contracts";

function fixture(month = "2026-11"): EscalaWorkspace {
  const person = {
    id: "p1",
    registration: "0001",
    name: "Áurea Silva",
    sector: "Reposição",
    role: "Repositor",
    weeklyHours: 42 as const,
    shiftIds: ["day", "unused"],
    activeFrom: "",
    offMode: "VARIABLE" as const,
    fixedOffDays: [],
    offPattern: "ANY" as const,
    maxConsecutiveSundays: 1 as const,
    sundayRestRule: "PROTECTIVE" as const,
    preferredOffDays: [],
    historyKnown: false,
    history: [],
    sourceSchedule: {
      report: "FPRE136" as const,
      code: "011",
      description: "Original importado",
      weekday: "08:00-12:00 / 13:00-17:00",
      saturday: "08:00-12:00 / 00:00-00:00",
    },
  };
  const first = `${month}-01`,
    [year, number] = month.split("-").map(Number);
  const last = new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
  const start = weekStart(first),
    end = addDays(weekStart(last), 6),
    dates = dateRange(start, end);
  return {
    id: "plan",
    revision: 3,
    status: "DRAFT",
    canEdit: true,
    canPublish: true,
    updatedAt: "2026-10-27",
    input: {
      schemaVersion: 1,
      visibleMonth: month,
      branchCode: "08",
      branchName: "Filial de teste",
      startDate: start,
      endDate: end,
      defaultWeeklyHours: 42,
      timeZone: "America/Sao_Paulo",
      policy: {
        source: "Cenário técnico",
        validFrom: "2026-01-01",
        validUntil: "2029-12-31",
        reviewed: false,
        reviewedBy: "",
        weeklyLimit: 44,
        dailyLimitMinutes: 600,
        compensationAuthorized: true,
        minInterShiftMinutes: 660,
        minWeeklyRestMinutes: 2100,
        minMealMinutes: 60,
        maxConsecutiveWorkDays: 5,
        closedDates: [],
        holidayDates: [],
        authorizedHolidayDates: [],
        holidayRestAllowed: false,
        nightWorkReviewed: false,
      },
      employees: [
        person,
        { ...person, id: "manager", registration: "0002", name: "Ana Gerente", role: "Gerente", scheduleMode: "UNTIMED", shiftIds: [] },
        {
          ...person,
          id: "excluded",
          registration: "0003",
          name: "=1+1 Nome integral preservado",
          planningEnabled: false,
          planningExclusionReason: "Conferir a referência noturna",
        },
      ],
      shifts: [
        { id: "unused", name: "Alternativa não selecionada", segments: [{ start: 420, end: 900, kind: "WORK" }] },
        {
          id: "day",
          name: "Horário utilizado",
          segments: [
            { start: 480, end: 720, kind: "WORK" },
            { start: 720, end: 780, kind: "BREAK" },
            { start: 780, end: 1044, kind: "WORK" },
          ],
        },
      ],
      demands: [],
      assignments: dates.flatMap((date, index) => [
        { employeeId: "p1", date, kind: index % 7 < 5 ? ("WORK" as const) : ("OFF" as const), ...(index % 7 < 5 ? { shiftId: "day" } : {}) },
        { employeeId: "manager", date, kind: index % 7 < 5 ? ("DUTY" as const) : ("OFF" as const) },
      ]),
    },
    validation: {
      valid: true,
      readyToPublish: false,
      minimumCoverageMargin: null,
      issues: [{ code: "POLICY_PENDING", severity: "PENDING", message: "Confirmar a norma aplicável." }],
      summaries: [],
    },
  };
}

async function pdfContent(bytes: Uint8Array) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loading = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
  const document = await loading.promise;
  try {
    const pages = [];
    for (let index = 1; index <= document.numPages; index++) {
      const page = await document.getPage(index),
        content = await page.getTextContent();
      const viewport = page.getViewport({ scale: 1 });
      expect(viewport.width).toBe(842);
      expect(viewport.height).toBe(595);
      const items = content.items.filter(item => "str" in item);
      for (const item of items)
        if ("transform" in item) {
          expect(item.transform[4]).toBeGreaterThanOrEqual(25);
          expect(item.transform[4] + item.width).toBeLessThanOrEqual(viewport.width - 25);
          expect(item.transform[5]).toBeGreaterThanOrEqual(16);
        }
      pages.push(items);
    }
    return pages;
  } finally {
    await loading.destroy();
  }
}

function trainingTransferFixture() {
  const control = fixture(),
    workspace = structuredClone(control);
  const date = "2026-11-02",
    endDate = "2026-11-05";
  workspace.input.trainingTransfers = [
    {
      id: "training-1",
      direction: "OUTBOUND",
      peerWorkspaceId: "other-workspace",
      peerBranchCode: "11",
      employeeId: "p1",
      registration: "0001",
      employeeName: "Pessoa em treinamento",
      startDate: date,
      endDate,
      days: [
        { date, kind: "WORK", paidMinutes: 504, clockLabel: "08:00–12:00 / 13:00–17:24" },
        { date: "2026-11-03", kind: "OFF" },
        { date: "2026-11-04", kind: "HOLIDAY" },
        { date: endDate, kind: "WORK", paidMinutes: 504, clockLabel: "09:00–13:00 / 14:00–18:24" },
      ],
    },
  ];
  const destination = fixture();
  destination.input.trainingTransfers = workspace.input.trainingTransfers.map(link => ({
    ...link,
    direction: "INBOUND",
    employeeId: "training-worker",
    registration: "0042",
  }));
  return { control, workspace, destination };
}

function pdfCalendarRows(pages: Awaited<ReturnType<typeof pdfContent>>, identity: string) {
  return pages.flatMap(page =>
    page
      .filter(item => item.str === identity)
      .map(label => ({
        label,
        page,
        codes: page
          .filter(item => item.str.trim() && item.transform[4] > label.transform[4] + label.width && Math.abs(item.transform[5] - label.transform[5]) < 0.01)
          .map(item => item.str.trim()),
      }))
      .filter(({ codes }) => codes.length === 30 && codes.every(code => /^(?:T\d*|F\*?|FE\*?|FV|ENC|AF|NP|X)$/.test(code))),
  );
}

it("exports training clocks without embedding dates in the XLSX clock column", async () => {
  const { control, workspace, destination } = trainingTransferFixture();
  const workbook = Buffer.from(exportEscalaXlsx(workspace, "rest"));
  const normal = await readSheet(Buffer.from(exportEscalaXlsx(control, "rest")), "Escala");
  const origin = await readSheet(workbook, "Escala");
  expect(strFromU8(unzipSync(workbook)["xl/workbook.xml"])).not.toContain('name="Treinamentos"');
  const column = origin[3].findIndex(cell => String(cell).startsWith("02\n"));
  expect(column).toBeGreaterThanOrEqual(5);
  const normalRow = normal.find(row => row[1] === "0001") ?? [];
  const originRow = origin.find(row => row[1] === "0001") ?? [];
  expect(originRow.slice(0, column)).toEqual(normalRow.slice(0, column));
  expect(originRow.slice(column, column + 4)).toEqual(["FV", "FV", "FV", "FV"]);
  expect(originRow.slice(column + 4, -1)).toEqual(normalRow.slice(column + 4));
  expect(JSON.parse(String(originRow.at(-1)).slice(SCHEDULE_WORKBOOK_CLOCK_METADATA.length))).toMatchObject({
    registration: "0001",
    trainingDates: ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"],
  });

  for (const mode of ["rest", "both"] as const) {
    const files = Buffer.from(exportEscalaXlsx(destination, mode));
    expect(strFromU8(unzipSync(files)["xl/workbook.xml"])).not.toContain('name="Treinamentos"');
    const grid = await readSheet(files, "Escala");
    expect(grid[2][0]).toContain("Gerenciar realocação");
    const arrivals = grid.filter(row => row[1] === "0042");
    expect(arrivals).toHaveLength(1);
    expect(arrivals[0].slice(0, 4)).toEqual(["Treinamento", "0042", "Pessoa em treinamento", "—"]);
    expect(arrivals[0][4]).toBe("08:00-12:00 / 13:00-17:24\n09:00-13:00 / 14:00-18:24");
    expect(arrivals[0].slice(column - 1, column + 5)).toEqual(["FV", "T", "F", "FE", "T", "FV"]);
    expect(JSON.parse(String(arrivals[0].at(-1)).slice(SCHEDULE_WORKBOOK_CLOCK_METADATA.length))).toEqual({
      registration: "0042",
      display: "",
      reference: "",
      trainingDates: ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"],
    });
  }
  const hoursFile = Buffer.from(exportEscalaXlsx(destination, "hours"));
  expect(strFromU8(unzipSync(hoursFile)["xl/workbook.xml"])).not.toContain('name="Treinamentos"');
  const hours = (await readSheet(hoursFile, "Horarios")).filter(row => row[1] === "0042");
  expect(hours).toHaveLength(1);
  expect(hours[0][5]).toBe("08:00-12:00 / 13:00-17:24\n09:00-13:00 / 14:00-18:24");
});

it.each(["rest", "both"] as const)("places incoming training in one %s PDF calendar row with compact hours", async mode => {
  const { destination } = trainingTransferFixture();
  const pages = await pdfContent(await exportEscalaPdf(destination, mode, { projection: "BASIC_SCHEDULE" }));
  const rows = pdfCalendarRows(pages, "0042 - Pessoa em treinamento");
  expect(rows).toHaveLength(1);
  const [{ label, page, codes }] = rows;
  expect(codes.slice(0, 6)).toEqual(["FV", "T", "F", "FE", "T", "FV"]);
  expect(page.some(item => item.str === "0001 - Áurea Silva")).toBe(true);
  const hours = page
    .filter(
      item =>
        Math.abs(item.transform[4] - (label.transform[4] - 3)) < 0.01 && item.transform[5] < label.transform[5] && item.transform[5] >= label.transform[5] - 38,
    )
    .map(item => item.str)
    .join(" ")
    .replace(/\s+/g, " ");
  expect(hours).toContain("08:00-12:00 / 13:00-17:24");
  expect(hours).toContain("09:00-13:00 / 14:00-18:24");
  expect(hours).not.toMatch(/Datas:|\d{2}\/11\/2026/);
  expect(
    pages
      .flat()
      .map(item => item.str)
      .join(" "),
  ).not.toContain("Treinamentos — somente consulta");
});

it("keeps origin PDF calendar cells outside the training window unchanged", async () => {
  const { control, workspace } = trainingTransferFixture();
  const originRows = pdfCalendarRows(await pdfContent(await exportEscalaPdf(workspace, "rest")), "0001 - Áurea Silva");
  const controlRows = pdfCalendarRows(await pdfContent(await exportEscalaPdf(control, "rest")), "0001 - Áurea Silva");
  expect(originRows).toHaveLength(1);
  expect(controlRows).toHaveLength(1);
  expect(originRows[0].codes).toEqual([controlRows[0].codes[0], "FV", "FV", "FV", "FV", ...controlRows[0].codes.slice(5)]);
});

it("lists both training clocks once per employee in the hours-only PDF without an appendix", async () => {
  const { destination } = trainingTransferFixture();
  const pages = await pdfContent(await exportEscalaPdf(destination, "hours", { projection: "BASIC_SCHEDULE" }));
  const page = pages.find(items => items.some(item => item.str === "0042 - Pessoa em treinamento"));
  expect(page).toBeDefined();
  expect(pages.flat().filter(item => item.str === "0042 - Pessoa em treinamento")).toHaveLength(1);
  const text = page
    ?.map(item => item.str)
    .join(" ")
    .replace(/\s+/g, " ");
  expect(text).toContain("08:00-12:00 / 13:00-17:24");
  expect(text).toContain("09:00-13:00 / 14:00-18:24");
  expect(text).not.toMatch(/Datas:|Treinamentos — somente consulta/);
});

it("merges destination and native days by registration, even when the transfer has a different employee id", async () => {
  const workspace = fixture();
  const employee = workspace.input.employees[0];
  employee.activeFrom = "2026-11-05";
  const firstNativeWork = "2026-11-06";
  const date = "2026-11-02";
  workspace.input.trainingTransfers = [
    {
      id: "in",
      direction: "INBOUND",
      peerWorkspaceId: "other-workspace",
      peerBranchCode: "11",
      employeeId: "not-destination-id",
      registration: employee.registration,
      employeeName: "Nome da origem",
      startDate: date,
      endDate: date,
      days: [{ date, kind: "WORK", paidMinutes: 504, clockLabel: "09:00–13:00 / 14:00–18:24" }],
    },
  ];
  const grid = await readSheet(Buffer.from(exportEscalaXlsx(workspace, "both")), "Escala");
  const matches = grid.filter(row => row[1] === employee.registration);
  expect(matches).toHaveLength(1);
  expect(matches[0].slice(0, 5)).toEqual([
    "Reposição",
    employee.registration,
    employee.name,
    employee.role,
    "08:00-12:00 / 13:00-17:24\nTreinamento: 09:00-13:00 / 14:00-18:24",
  ]);
  const columnFor = (day: string) => grid[3].findIndex(cell => String(cell).startsWith(`${day.slice(8)}\n`));
  expect(matches[0][columnFor(date)]).toBe("T");
  expect(matches[0][columnFor("2026-11-03")]).toBe("FV");
  expect(matches[0][columnFor(firstNativeWork)]).toBe("T");
  expect(JSON.parse(String(matches[0].at(-1)).slice(SCHEDULE_WORKBOOK_CLOCK_METADATA.length))).toMatchObject({
    registration: employee.registration,
    display: "08:00-12:00 / 13:00-17:24",
    trainingDates: [date],
  });
  const pages = await pdfContent(await exportEscalaPdf(workspace, "rest", { projection: "BASIC_SCHEDULE" }));
  const rows = pdfCalendarRows(pages, `${employee.registration} - ${employee.name}`);
  expect(rows).toHaveLength(1);
  expect(rows[0].codes.slice(1, 6)).toEqual(["T", "FV", "FV", "T", "T"]);
  expect(
    pages
      .flat()
      .map(item => item.str)
      .join(" "),
  ).not.toContain("Nome da origem");
  const hourlyPages = await pdfContent(await exportEscalaPdf(workspace, "hours", { projection: "BASIC_SCHEDULE" }));
  const hourlyRows = hourlyPages.flat().filter(item => item.str === `${employee.registration} - ${employee.name}`);
  expect(hourlyRows).toHaveLength(1);
  const hourlyText = hourlyPages
    .find(page => page.includes(hourlyRows[0]))
    ?.map(item => item.str)
    .join(" ");
  expect(hourlyText).toContain("08:00-12:00 / 13:00-17:24");
  expect(hourlyText).toContain("09:00-13:00 / 14:00-18:24");
});

it("omits a person away throughout the exported calendar from the origin workbook", async () => {
  const workspace = fixture();
  const employee = workspace.input.employees[0];
  const dates = dateRange("2026-11-01", "2026-11-30");
  workspace.input.trainingTransfers = [
    {
      id: "out",
      direction: "OUTBOUND",
      peerWorkspaceId: "other-workspace",
      peerBranchCode: "11",
      employeeId: employee.id,
      registration: employee.registration,
      employeeName: employee.name,
      startDate: dates[0],
      endDate: dates.at(-1) ?? "",
      days: dates.map(date => ({ date, kind: "WORK", paidMinutes: 504, clockLabel: "08:00–12:00 / 13:00–17:24" })),
    },
  ];
  const grid = await readSheet(Buffer.from(exportEscalaXlsx(workspace, "both")), "Escala");
  expect(grid.some(row => row[1] === employee.registration)).toBe(false);
  expect(grid.some(row => row[1] === "0002")).toBe(true);
  const pages = await pdfContent(await exportEscalaPdf(workspace, "both", { projection: "BASIC_SCHEDULE" }));
  expect(pages.flat().map(item => item.str)).not.toContain(`${employee.registration} - ${employee.name}`);
});

it("leaves legacy AFASTADOS data out of all exported rows and preserves the working roster", async () => {
  const control = fixture(),
    workspace = structuredClone(control);
  const [worker, , disabled] = workspace.input.employees;
  workspace.input.employees.push(
    { ...worker, id: "absence-admin", name: "Cadastro administrativo", sector: "  Afástados  " },
    { ...disabled, id: "absence-disabled", name: "Outro cadastro administrativo", sector: "AFASTADOS" },
  );
  workspace.input.assignments.push(
    { employeeId: "absence-admin", date: "2026-11-02", kind: "WORK", shiftId: "day", locked: true },
    { employeeId: "absence-disabled", date: "2026-11-02", kind: "ABSENCE", locked: true },
  );
  workspace.input.demands.push({
    id: "legacy-admin-demand",
    date: "2026-11-02",
    sector: "AFASTADOS",
    role: "Referência administrativa",
    start: 480,
    end: 540,
    minimum: 1,
    estimated: false,
  });
  const original = structuredClone(workspace);

  const workbook = Buffer.from(exportEscalaXlsx(workspace)),
    expectedWorkbook = Buffer.from(exportEscalaXlsx(control));
  for (const sheetName of ["Escala", "Excluidos"]) {
    expect(await readSheet(workbook, sheetName)).toEqual(await readSheet(expectedWorkbook, sheetName));
  }
  expect(await readSheet(Buffer.from(exportEscalaXlsx(workspace, "hours")), "Horarios")).toEqual(
    await readSheet(Buffer.from(exportEscalaXlsx(control, "hours")), "Horarios"),
  );
  const textualPages = async (source: EscalaWorkspace) => (await pdfContent(await exportEscalaPdf(source))).map(page => page.map(item => item.str));
  expect(await textualPages(workspace)).toEqual(await textualPages(control));
  expect(
    buildEscalaSchedule(workspace.input)
      .people.find(row => row.employee.id === worker.id)
      ?.cells.find(day => day.shiftId)?.code,
  ).toBe("T02");
  expect(workspace).toEqual(original);
});

it.each([true, false])("shows the optional December 13-19 rule in the real PDF and XLSX when enabled=%s", async enabled => {
  const workspace = fixture("2026-12");
  Object.assign(workspace.input, {
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    planningWeekStartsOn: "SUNDAY",
    scheduleWorkbookDates: dateRange("2026-12-13", "2026-12-19"),
  });
  workspace.input.policy.allowSingleRestDec2026Transition = enabled;
  const before = structuredClone(workspace),
    label = "Transição de 13 a 19/12/2026";
  const rows = await readSheet(Buffer.from(exportEscalaXlsx(workspace, "rest")), "Escala");
  expect(String(rows[2][0]).includes(label)).toBe(enabled);
  expect(rows[3].slice(5).map(cell => String(cell).split("\n")[0])).toEqual(["13", "14", "15", "16", "17", "18", "19"]);
  const pdf = await pdfContent(await exportEscalaPdf(workspace, "rest"));
  expect(pdf.flat().some(item => item.str.includes(label))).toBe(enabled);
  expect(workspace).toEqual(before);
});

describe("hours references without daily attendance", () => {
  it.each([false, true])("exports only real references with protected absence=%s", async withAbsence => {
    const workspace = fixture();
    workspace.input.generationMode = "HOURS_ONLY";
    workspace.input.employees = [workspace.input.employees[0]];
    workspace.input.employees[0].shiftIds = ["late8", "nine", "early8"];
    workspace.input.mixed42Sectors = ["Reposição"];
    workspace.input.shifts = [
      {
        id: "late8",
        name: "Oito horas tarde",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 780, kind: "BREAK" },
          { start: 780, end: 1020, kind: "WORK" },
        ],
      },
      {
        id: "nine",
        name: "Nove horas",
        segments: [
          { start: 480, end: 720, kind: "WORK" },
          { start: 720, end: 900, kind: "BREAK" },
          { start: 900, end: 1200, kind: "WORK" },
        ],
      },
      {
        id: "early8",
        name: "Oito horas cedo",
        segments: [
          { start: 420, end: 660, kind: "WORK" },
          { start: 660, end: 720, kind: "BREAK" },
          { start: 720, end: 960, kind: "WORK" },
        ],
      },
    ];
    workspace.input.assignments = withAbsence ? [{ employeeId: "p1", date: "2026-11-03", kind: "ABSENCE", locked: true }] : [];
    workspace.input.demands = [{ id: "demand", sector: "Reposição", date: "2026-11-03", start: 480, end: 720, minimum: 6 }];
    const original = JSON.stringify(workspace.input);
    const model = buildEscalaSchedule(workspace.input);
    expect(model.dates).toEqual([]);
    expect(model.people[0].cells).toEqual([]);
    expect(model.restPeople).toEqual([]);
    expect(model.calendarLabel).toBe("");
    expect(model.holidayNotes).toEqual([]);
    expect(model.people[0].proposedVariants.map(row => row.shiftId)).toEqual(["early8", "late8", "nine"]);
    expect(model.people[0].proposedVariants.map(row => row.daily)).toEqual(["08:00", "08:00", "09:00"]);
    const bytes = Buffer.from(exportEscalaXlsx(workspace));
    const archive = unzipSync(bytes),
      workbook = strFromU8(archive["xl/workbook.xml"]);
    expect(workbook).toContain('name="Horarios"');
    for (const name of ["Escala", "Capacidade", "Desfalques"]) expect(workbook).not.toContain(`name="${name}"`);
    const rows = await readSheet(bytes, "Horarios");
    expect(rows[1][0]).toContain("Horários sem escala diária");
    expect(rows[2][0]).toContain("Nenhum dia de trabalho ou folga foi atribuído");
    expect(rows.slice(4).map(row => exportedDurationMinutes(row[7]))).toEqual([480, 480, 540]);
    expect(rows.slice(4).map(row => row[6])).toEqual(["11:00-12:00", "12:00-13:00", "12:00-15:00"]);
    expect(rows.slice(4).map(row => row[5])).toEqual(["07:00-11:00 / 12:00-16:00", "08:00-12:00 / 13:00-17:00", "08:00-12:00 / 15:00-20:00"]);
    const pages = await pdfContent(await exportEscalaPdf(workspace));
    const text = pages
      .flat()
      .map(item => item.str)
      .join(" ");
    expect(text).toContain("Horários sem escala diária");
    expect(text).toContain("Nenhum dia de trabalho ou folga foi atribuído");
    expect(text).toContain("08:00-12:00 / 15:00-20:00");
    for (const forbidden of ["Capacidade nominal", "Desfalques de cobertura", "Escala de folgas", "Calendário:", "5x2", "F = Folga", "Aplicação nas semanas"])
      expect(text).not.toContain(forbidden);
    expect(JSON.stringify(workspace.input)).toBe(original);
  });

  it("keeps distinct clocks of the same duration when both are used in a roster", () => {
    const workspace = fixture();
    const day = workspace.input.shifts.find(shift => shift.id === "day");
    if (!day) throw new Error("Day shift missing from the mixed-clock fixture");
    workspace.input.shifts = [
      day,
      { ...day, id: "earlier", segments: day.segments.map(segment => ({ ...segment, start: segment.start - 60, end: segment.end - 60 })) },
    ];
    workspace.input.employees[0].shiftIds = ["day", "earlier"];
    workspace.input.generationMode = "HOURS_ONLY";
    workspace.input.assignments = [
      { employeeId: "p1", date: "2026-11-03", kind: "WORK", shiftId: "day" },
      { employeeId: "p1", date: "2026-11-04", kind: "WORK", shiftId: "earlier" },
    ];
    const person = buildEscalaSchedule(workspace.input).people.find(row => row.employee.id === "p1");
    if (!person) throw new Error("Timed employee missing from the schedule presentation");
    expect(person.proposedVariants).toHaveLength(2);
    expect(new Set(person.proposedVariants.map(row => row.daily)).size).toBe(1);
    expect(person.proposedVariants.flatMap(row => row.dates).sort()).toEqual(["2026-11-03", "2026-11-04"]);
  });
});

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("Escalas shared monthly presentation and real exports", { timeout: 30_000 }, () => {
  it.each(["rest", "both", "hours"] as const)("distinguishes swapped work dates for equal-duration clocks in the %s PDF", async mode => {
    const workspace = fixture("2026-12");
    const { input } = workspace;
    const original = input.shifts.find(shift => shift.id === "day");
    if (!original) throw new Error("Day shift missing from the fixture");
    input.scheduleWorkbookDates = ["2026-12-14", "2026-12-15", "2026-12-16"];
    input.employees = [{ ...input.employees[0], shiftIds: ["day", "later"] }];
    input.shifts = [
      original,
      { ...original, id: "later", segments: original.segments.map(segment => ({ ...segment, start: segment.start + 60, end: segment.end + 60 })) },
    ];
    input.assignments = [
      { employeeId: "p1", date: "2026-12-14", kind: "WORK", shiftId: "day" },
      { employeeId: "p1", date: "2026-12-15", kind: "WORK", shiftId: "later" },
      { employeeId: "p1", date: "2026-12-16", kind: "OFF" },
    ];
    const read = async () =>
      (await pdfContent(await exportEscalaPdf(workspace, mode, { projection: "BASIC_SCHEDULE" })))
        .flat()
        .map(item => item.str)
        .join(" ")
        .replace(/\s+/g, " ");
    // Só o horário atual aparece, com o dia em que passou a valer; o anterior fica fora para não confundir.
    const initial = await read();
    expect(initial).toMatch(/09:00-13:00 \/ 14:00-18:24 (?:· )?[Úú]ltima alteração dia 15\/12/);
    expect(initial).not.toContain("08:00-12:00 / 13:00-17:24");
    expect(initial).not.toContain("Datas:");
    if (mode !== "hours") expect(initial).toMatch(/ T T F /);

    input.assignments[0].shiftId = "later";
    input.assignments[1].shiftId = "day";
    const swapped = await read();
    expect(swapped).toMatch(/08:00-12:00 \/ 13:00-17:24 (?:· )?[Úú]ltima alteração dia 15\/12/);
    expect(swapped).not.toContain("09:00-13:00 / 14:00-18:24");
  });

  it("prints dates for identical working clocks with distinct paid breaks in the hours PDF", async () => {
    const workspace = fixture("2026-12");
    const { input } = workspace;
    const original = input.shifts.find(shift => shift.id === "day");
    if (!original) throw new Error("Day shift missing from the fixture");
    input.scheduleWorkbookDates = ["2026-12-14", "2026-12-15", "2026-12-16"];
    input.employees = [{ ...input.employees[0], shiftIds: ["day", "paid"] }];
    input.shifts = [
      original,
      { ...original, id: "paid", segments: original.segments.map(segment => (segment.kind === "BREAK" ? { ...segment, kind: "PAID_BREAK" } : segment)) },
    ];
    input.assignments = input.scheduleWorkbookDates.map((date, index) => ({
      employeeId: "p1",
      date,
      kind: "WORK",
      shiftId: index ? "paid" : "day",
    }));
    const text = (await pdfContent(await exportEscalaPdf(workspace, "hours", { projection: "BASIC_SCHEDULE" })))
      .flat()
      .map(item => item.str)
      .join(" ")
      .replace(/\s+/g, " ");
    expect(text).toContain("08:00-12:00 / 13:00-17:24 Datas: 14/12/2026 12:00-13:00 08:24");
    expect(text).toContain("08:00-12:00 / 13:00-17:24 Datas: 15/12/2026 a 16/12/2026 12:00-13:00 (pausa remunerada) 09:24");
  });

  it.each(["hours", "rest"] as const)("leaves the Saturday clock out of the %s export and keeps the Saturday worked", async mode => {
    const workspace = fixture("2026-12");
    const { input } = workspace;
    const original = input.shifts.find(shift => shift.id === "day");
    if (!original) throw new Error("Day shift missing from the fixture");
    input.scheduleWorkbookDates = dateRange("2026-12-14", "2026-12-26");
    input.employees = [{ ...input.employees[0], sector: "ADMINISTRATIVO", shiftIds: ["day", "saturday"] }];
    input.shifts = [original, { id: "saturday", name: "Sábado", segments: [{ start: 510, end: 1050, kind: "WORK" }] }];
    input.assignments = ["2026-12-14", "2026-12-15", "2026-12-19", "2026-12-21", "2026-12-26"].map(date => ({
      employeeId: "p1",
      date,
      kind: "WORK",
      shiftId: ["2026-12-19", "2026-12-26"].includes(date) ? "saturday" : "day",
    }));
    const text = (await pdfContent(await exportEscalaPdf(workspace, mode, { projection: "BASIC_SCHEDULE" })))
      .flat()
      .map(item => item.str)
      .join(" ")
      .replace(/\s+/g, " ");
    expect(text).toContain("08:00-12:00 / 13:00-17:24");
    expect(text).not.toMatch(/08:30|Datas:/);
    expect(text.match(/Áurea Silva/g)).toHaveLength(1);
    const bytes = exportEscalaXlsx(workspace, mode);
    const rows = await readSheet(Buffer.from(bytes), mode === "hours" ? "Horarios" : "Escala");
    const person = rows.filter(row => row[1] === "0001");
    expect(person).toHaveLength(1);
    expect(person[0][mode === "hours" ? 5 : 4]).toBe("08:00-12:00 / 13:00-17:24");
    // Horário que cabe na coluna fica numa linha só, sem altura de sobra.
    expect(strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"])).toContain('<row r="5" ht="22"');
    if (mode !== "rest") return;
    // Ida e volta: o sábado guardado não é apagado nem trocado pelo horário da semana, e nada vira edição.
    const imported = (await readScheduleWorkbook(Buffer.from(bytes), input)).find(row => row.registration === "0001");
    expect(imported?.clocks.get("2026-12-19")).toEqual(imported?.clocks.get("2026-12-26"));
    expect(imported?.clocks.get("2026-12-19")).not.toEqual(imported?.clocks.get("2026-12-21"));
    expect(imported?.clocks.get("2026-12-19")).toBeDefined();
    expect(imported?.proposedClockEdited).toBeUndefined();
    expect(imported?.legacyClock).toBeUndefined();
  });

  it("shows a single current clock instead of a long monthly list in the rest PDF", async () => {
    const workspace = fixture("2026-12");
    const { input } = workspace;
    input.employees = [input.employees[0]];
    input.shifts = dateRange("2026-12-01", "2026-12-31").map((date, index) => ({
      id: date,
      name: `Variante ${index + 1}`,
      segments: Array.from({ length: 12 }, (_, segment) => ({ start: 420 + index + segment * 35, end: 450 + index + segment * 35, kind: "WORK" as const })),
    }));
    input.employees[0].shiftIds = input.shifts.slice(0, 12).map(shift => shift.id);
    input.assignments = input.shifts.map(shift => ({ employeeId: "p1", date: shift.id, kind: "WORK", shiftId: shift.id }));
    const text = (await pdfContent(await exportEscalaPdf(workspace, "rest")))
      .flat()
      .map(item => item.str)
      .join(" ")
      .replace(/\s+/g, " ");
    expect(text).toContain("última alteração dia 31/12");
    expect(text).not.toContain("Horários detalhados a seguir.");
  });

  it("marks inherited monthly rests without changing holiday and rest semantics in PDF or Excel", async () => {
    const workspace = fixture("2026-12");
    workspace.input.policy.holidayDates = ["2026-12-24", "2026-12-25", "2026-12-26"];
    workspace.input.policy.closedDates = ["2026-12-25", "2026-12-26"];
    workspace.input.policy.holidayRestAllowed = true;
    workspace.input.assignments = [
      { employeeId: "p1", date: "2026-12-24", kind: "OFF", carriedHolidayRest: true },
      { employeeId: "p1", date: "2026-12-25", kind: "HOLIDAY", carriedHolidayRest: true },
      { employeeId: "p1", date: "2026-12-26", kind: "HOLIDAY" },
    ];
    const original = structuredClone(workspace.input);
    const model = buildEscalaSchedule(workspace.input);
    const days = model.restPeople.find(person => person.employee.id === "p1")?.cells.filter(cell => cell.date >= "2026-12-24" && cell.date <= "2026-12-26");
    expect(days?.map(cell => [cell.code, cell.shiftId, cell.daily])).toEqual([
      ["F*", undefined, "Não apurada"],
      ["FE*", undefined, "Não apurada"],
      ["FE", undefined, "Não apurada"],
    ]);
    const rows = await readSheet(Buffer.from(exportEscalaXlsx(workspace)), "Escala");
    const rosterRow = rows.find(row => row[1] === "0001");
    expect(rosterRow?.slice(28, 31)).toEqual(["F*", "FE*", "FE"]);
    expect(rows[2][0]).toContain("* na célula: feriado que coincide com folga mensal herdada");
    const items = (await pdfContent(await exportEscalaPdf(workspace, "rest"))).flat().map(item => item.str);
    expect(items).toEqual(expect.arrayContaining(["F*", "FE*", "FE"]));
    expect(items.join(" ")).toContain("* na célula: feriado que coincide com folga mensal herdada");
    expect(workspace.input).toEqual(original);
  });

  it("stores identifiers as text and durations as accumulated numeric time with compact calendar headers", async () => {
    const bytes = exportEscalaXlsx(fixture()),
      archive = unzipSync(bytes),
      hoursBytes = exportEscalaXlsx(fixture(), "hours");
    const main = strFromU8(archive["xl/worksheets/sheet1.xml"]),
      hours = strFromU8(unzipSync(hoursBytes)["xl/worksheets/sheet1.xml"]);
    const styles = strFromU8(archive["xl/styles.xml"]);
    const details = await readSheet(Buffer.from(hoursBytes), "Horarios");
    const employeeIndex = details.findIndex(row => row[1] === "0001");
    expect(employeeIndex).toBeGreaterThanOrEqual(4);
    expect(details.some(row => row[1] === "0003")).toBe(false);
    expect(hours).toMatch(new RegExp(`<c r="B${employeeIndex + 1}"[^>]*t="inlineStr"[^>]*><is><t[^>]*>0001</t></is></c>`));
    const formats = styles.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1].match(/<xf\b[^>]*>/g) ?? [];
    const workedDuration = new RegExp(`<c r="H${employeeIndex + 1}" s="(\\d+)"[^>]*><v>([^<]+)</v></c>`).exec(hours);
    expect(workedDuration).not.toBeNull();
    expect(Number(workedDuration?.[2])).toBeCloseTo(504 / 1440, 12);
    expect(formats[Number(workedDuration?.[1])]).toContain('numFmtId="164"');
    expect(styles).toContain('numFmtId="164" formatCode="[h]:mm"');
    expect(styles).toContain('numFmtId="165" formatCode="#,##0.00"');
    const rows = await readSheet(Buffer.from(bytes), "Escala");
    expect(rows[1][0]).toContain("Jornada escolhida: 42h");
    expect(rows[3][5]).toBe("01\nDom");
    expect(rows[3].at(-1)).toBe("30\nSeg");
    expect(main).toContain('<autoFilter ref="A4:AI6"/>');
    expect(main).toContain('<pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/>');
    expect(main).toContain('<selection pane="bottomLeft" activeCell="A5" sqref="A5"/>');
  });
  it("does not describe an ENC duty day as nobody scheduled in PDF or XLSX", async () => {
    const workspace = fixture();
    workspace.input.policy.closedDates = dateRange("2026-11-01", "2026-11-30").filter(date => date !== "2026-11-03");
    workspace.input.assignments = [
      { employeeId: "p1", date: "2026-11-03", kind: "OFF" },
      { employeeId: "manager", date: "2026-11-03", kind: "DUTY" },
    ];
    workspace.input.demands = [{ id: "unknown", sector: "Reposição", date: "2026-11-03", start: 480, end: 1044, minimum: 0, estimated: true }];
    workspace.input.coverageBasis = coverageBasis(workspace.input);
    const bytes = Buffer.from(exportEscalaXlsx(workspace));
    expect(strFromU8(unzipSync(bytes)["xl/workbook.xml"])).not.toMatch(/Capacidade|Desfalques/);
    expect((await readSheet(Buffer.from(exportEscalaXlsx(workspace, "hours")), "Horarios")).some(row => row[4] === "ENC" && row[7] === "Não apurada")).toBe(
      true,
    );
    const text = (await pdfContent(await exportEscalaPdf(workspace)))
      .flat()
      .map(item => item.str)
      .join(" ");
    expect(text).toContain("Escalados na faixa");
    expect(text).toMatch(exportedPdfRowPattern(["Reposição", "Sem referência", "—", "—", "—", 0, "—", "—", 0, "00:00"]));
    expect(text).toContain("Sem referência");
    expect(text).not.toContain("ninguém escalado");
  });

  it("groups dates without timed presence once per sector in PDF and retains absence codes in XLSX", async () => {
    const workspace = fixture();
    const person = workspace.input.employees[0];
    workspace.input.employees = [
      { ...person, sector: "Zeta" },
      { ...person, id: "p2", registration: "0004", name: "Pessoa Alfa", sector: "Alfa" },
    ];
    workspace.input.policy.closedDates = dateRange("2026-11-01", "2026-11-30").filter(date => !["2026-11-02", "2026-11-03", "2026-11-04"].includes(date));
    workspace.input.assignments = workspace.input.employees.flatMap(employee => [
      { employeeId: employee.id, date: "2026-11-02", kind: "WORK" as const, shiftId: "day" },
      { employeeId: employee.id, date: "2026-11-03", kind: "OFF" as const },
      { employeeId: employee.id, date: "2026-11-04", kind: "ABSENCE" as const },
    ]);
    workspace.input.demands = workspace.input.employees.flatMap(employee =>
      ["2026-11-03", "2026-11-04"].map(date => ({
        id: employee.id + date,
        date,
        sector: employee.sector,
        start: 480,
        end: 1044,
        minimum: employee.sector === "Zeta" && date === "2026-11-03" ? 1 : 0,
        estimated: true,
      })),
    );
    workspace.input.coverageBasis = coverageBasis(workspace.input);
    const before = structuredClone(workspace);
    const table = await readSheet(Buffer.from(exportEscalaXlsx(workspace)), "Escala");
    expect(table.slice(4).map(row => row[0])).toEqual(["Alfa", "Zeta"]);
    expect(table.slice(4).every(row => row.includes("AF"))).toBe(true);
    const pages = await pdfContent(await exportEscalaPdf(workspace));
    const text = pages
      .flat()
      .map(item => item.str)
      .join(" ");
    const summary = text.slice(text.indexOf("Desfalques de cobertura"));
    expect(summary).toMatch(exportedPdfRowPattern(["Alfa", "Sem referência", "—", "—", "—", 0, "—", "—", 0, "00:00"]));
    expect(summary).toMatch(exportedPdfRowPattern(["Zeta", "Estimada", "03/11/2026", "08:00-17:24", 0, 1, 1, "09:24", 1, "09:24"]));
    expect(summary.indexOf("Alfa")).toBeLessThan(summary.indexOf("Zeta"));
    expect(summary).toContain("03/11/2026");
    expect(summary).toContain("Sem referência");
    expect(pages.length).toBeLessThanOrEqual(4);
    expect(workspace).toEqual(before);
  });
  it("keeps every estimated and mandatory analysis sector in PDF without adding Excel analysis sheets", async () => {
    const workspace = fixture();
    workspace.input.demands = Array.from({ length: 80 }, (_, index) => ({
      id: `auto-${index}`,
      date: "2026-11-02",
      sector: `Setor estimado ${String(index).padStart(2, "0")}`,
      role: "Função",
      start: 480,
      end: 540,
      minimum: index + 1,
      estimated: true,
    }));
    workspace.input.demands.push(
      ...Array.from({ length: 28 }, (_, index) => ({
        id: `hard-${index}`,
        date: "2026-11-03",
        sector: `Obrigatório ${String(index).padStart(2, "0")}`,
        role: "Função",
        start: 600,
        end: 660,
        minimum: 1,
        estimated: false,
      })),
    );
    const before = structuredClone(workspace);
    const pages = await pdfContent(await exportEscalaPdf(workspace));
    const text = pages
      .flat()
      .map(item => item.str)
      .join(" ");
    expect(text).not.toContain("24 de");
    for (let index = 0; index < 80; index++) expect(text).toContain(`Setor estimado ${String(index).padStart(2, "0")}`);
    for (let index = 0; index < 28; index++) expect(text).toContain(`Obrigatório ${String(index).padStart(2, "0")}`);
    expect(text.indexOf("Setor estimado 00")).toBeLessThan(text.indexOf("Setor estimado 79"));
    expect(new Set(text.match(/Setor estimado \d{2}/g)).size).toBe(80);
    expect(new Set(text.match(/Obrigatório \d{2}/g)).size).toBe(28);
    const workbook = strFromU8(unzipSync(exportEscalaXlsx(workspace))["xl/workbook.xml"]);
    expect(workbook).not.toMatch(/Capacidade|Desfalques/);
    expect(workspace).toEqual(before);
  });

  it.each(["rest", "hours", "both"] as const)("keeps filters, the Escala header and print areas in %s", mode => {
    const archive = unzipSync(exportEscalaXlsx(fixture(), mode));
    const workbook = strFromU8(archive["xl/workbook.xml"]);
    // As abas calculadas de férias têm layout próprio, coberto em export-vacation-sheet.test.ts.
    const sheets = new Map(
      [...workbook.matchAll(/<sheet name="([^"]+)" sheetId="(\d+)"/g)].flatMap(match =>
        [VACATION_SHEET, "_Ferias"].includes(match[1]) ? [] : [[match[1], match[2]] as const],
      ),
    );
    const vacationPrintAreas = mode === "hours" ? 0 : 1;
    expect(sheets.size).toBeGreaterThan(0);
    expect(workbook).toContain("<bookViews><workbookView/></bookViews>");
    for (const [name, id] of sheets) {
      const sheet = strFromU8(archive[`xl/worksheets/sheet${id}.xml`]);
      expect(sheet).toContain('<sheetView workbookViewId="0"');
      if (name === "Escala") {
        expect(sheet).toContain('<pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/>');
        expect(sheet).not.toContain("xSplit=");
      } else {
        expect(sheet).not.toMatch(/<pane\b|state="frozen"|xSplit=|ySplit=|selection pane=/);
        expect(sheet).toContain('<selection activeCell="A1" sqref="A1"/>');
      }
      expect(sheet).toContain('<row r="4"');
      const headerHeight = Number(sheet.match(/<row r="4" ht="([\d.]+)"/)?.[1]);
      expect(headerHeight).toBeGreaterThanOrEqual(42);
      const filterEnd = sheet.match(/<autoFilter ref="A4:([A-Z]+)(\d+)"\/>/);
      expect(filterEnd).not.toBeNull();
      const last = `$${filterEnd?.[1]}$${filterEnd?.[2]}`;
      const localSheetId = Number(id) - 1;
      expect(workbook).toContain(`<definedName name="_xlnm._FilterDatabase" localSheetId="${localSheetId}" hidden="1">'${name}'!$A$4:${last}</definedName>`);
      expect(sheet).toContain('orientation="landscape" fitToWidth="1" fitToHeight="0"');
    }
    expect(workbook.match(/name="_xlnm.Print_Area"/g)).toHaveLength(sheets.size + vacationPrintAreas);
    expect(workbook.match(/name="_xlnm._FilterDatabase"/g)).toHaveLength(sheets.size);
    expect(workbook).not.toContain("_xlnm.Print_Titles");
  });
  it("writes an actual monthly XLSX grid with ordinary headers, safe text and secondary details", async () => {
    const workspace = fixture(),
      original = structuredClone(workspace),
      bytes = exportEscalaXlsx(workspace);
    const archive = unzipSync(bytes),
      main = strFromU8(archive["xl/worksheets/sheet1.xml"]);
    const rows = await readSheet(Buffer.from(bytes), "Escala");
    expect(rows[3]).toHaveLength(35);
    expect(rows[3].slice(0, 4)).toEqual(["Setor", "Matrícula", "Colaborador", "Cargo"]);
    expect(rows[3][5]).toBe("01\nDom");
    expect(rows[3].at(-1)).toBe("30\nSeg");
    const roster = rows.slice(4).filter(row => row[4] != null && row.slice(5).some(Boolean));
    expect(roster.map(row => row[2])).toEqual(["Ana Gerente", "Áurea Silva"]);
    expect(roster.map(row => row[3])).toEqual(["Gerente", "Repositor"]);
    expect(rows.find(row => row[1] === "0002")).toContain("ENC");
    expect(rows.find(row => row[1] === "0001")).toContain("T");
    expect(rows[4][0]).toBe("Reposição");
    const excluded = await readSheet(Buffer.from(bytes), "Excluidos");
    expect(excluded.find(row => row[0] === "X")).toContain("=1+1 Nome integral preservado");
    expect(excluded[4][1]).toBe("Reposição");
    expect(main).toContain('<pane ySplit="4" topLeftCell="A5"');
    expect(main).toContain('zoomScale="85"');
    const widths = [...main.matchAll(/<col\b[^>]*\bwidth="([\d.]+)"/g)].map(match => Number(match[1]));
    expect(widths[2]).toBeGreaterThanOrEqual(28);
    expect(widths[3]).toBeGreaterThanOrEqual(20);
    // Assert the OOXML widths of all visible days, not the optional hidden metadata column.
    expect(widths.slice(5, rows[3].length)).toEqual(Array(rows[3].length - 5).fill(7.7109375));
    expect(main).toContain('paperSize="9"');
    expect(main).toContain('r="1" ht="20"');
    expect(strFromU8(archive["xl/styles.xml"])).toContain('<left style="thin">');
    expect(main).toContain('orientation="landscape" fitToWidth="1" fitToHeight="0"');
    expect(main).not.toContain("<f>");
    expect(strFromU8(archive["xl/styles.xml"])).toContain('wrapText="1"');
    expect(strFromU8(archive["xl/workbook.xml"])).not.toContain("_xlnm.Print_Titles");
    expect(strFromU8(archive["xl/worksheets/sheet2.xml"])).not.toContain("POLICY_PENDING");
    expect(strFromU8(archive["xl/workbook.xml"])).not.toContain('name="Horarios"');
    const hours = await readSheet(Buffer.from(exportEscalaXlsx(workspace, "hours")), "Horarios");
    expect(hours.flat()).toContain("T02");
    expect(hours.flat().join(" ")).toContain("08:00-12:00 / 13:00-17:24");
    expect(hours.flat().join(" ")).not.toContain("Alternativa não selecionada");
    expect(workspace.input.employees[0].sourceSchedule?.weekday).toBe("08:00-12:00 / 13:00-17:00");
    expect(workspace).toEqual(original);
  });

  it("keeps bold hourly cells and wrapped headings inside their actual PDF columns", async () => {
    const workspace = fixture();
    workspace.input.employees = [
      { ...workspace.input.employees[0], name: "WWWWWW WWWWWW WWWWWW WWWWWW WWWWWW", role: "Encarregado de atendimento e operações de supermercado" },
    ];
    const widths = [0.27, 0.18, 0.05, 0.27, 0.15, 0.08].map(ratio => ratio * 790);
    const starts = widths.map((_, index) => 29 + widths.slice(0, index).reduce((sum, value) => sum + value, 0));
    const pages = await pdfContent(await exportEscalaPdf(workspace, "hours"));
    let checked = 0;
    for (const item of pages.flat()) {
      const index = starts.findIndex(start => Math.abs(start - item.transform[4]) < 0.1);
      if (index < 0) continue;
      expect(item.transform[4] + item.width).toBeLessThanOrEqual(starts[index] + widths[index] - 6 + 0.1);
      checked++;
    }
    expect(checked).toBeGreaterThan(15);
  });

  it("fits workbook headings and metadata without turning every title into a dark band", async () => {
    const bytes = exportEscalaXlsx(fixture()),
      archive = unzipSync(bytes);
    const originalRows = await readSheet(Buffer.from(bytes), "Escala");
    const originalEmployeeIndex = originalRows.findIndex(row => row[1] === "0001");
    expect(originalEmployeeIndex).toBeGreaterThanOrEqual(4);
    const main = strFromU8(archive["xl/worksheets/sheet1.xml"]),
      styles = strFromU8(archive["xl/styles.xml"]);
    const row = (document: string, index: number) => {
      const match = document.match(new RegExp(`<row r="${index}" ht="([\\d.]+)"[^>]*>([\\s\\S]*?)</row>`));
      if (!match) throw new Error(`Workbook row ${index} missing`);
      return { height: Number(match[1]), cells: match[2] };
    };
    const font = styles.match(/<font><sz val="([\d.]+)"/),
      metadata = main.match(/<c r="A2" s="(\d+)"/);
    if (!font || !metadata) throw new Error("Workbook font or metadata cell missing");
    // Two explicit calendar lines must fit the actual 10pt font; taller content must expand.
    const minimumHeight = (lines: number) => lines * Number(font[1]) * 1.3 + 4;
    const header = row(main, 4),
      date = header.cells.match(/<c r="F4"[^>]*><is><t[^>]*>([\s\S]*?)<\/t>/);
    if (!date) throw new Error("First calendar heading missing");
    expect(date[1].split("\n")).toEqual(["01", "Dom"]);
    expect(header.height).toBeGreaterThanOrEqual(minimumHeight(date[1].split("\n").length));
    const expanded = fixture();
    expanded.input.branchName = "Loja\ncom identificação\ncompleta";
    const employee = expanded.input.employees.find(person => person.registration === "0001");
    if (!employee) throw new Error("Employee 0001 missing from the wrapping fixture");
    employee.name = "Nome integral\npreservado em\ntrês linhas";
    const expandedBytes = exportEscalaXlsx(expanded),
      expandedMain = strFromU8(unzipSync(expandedBytes)["xl/worksheets/sheet1.xml"]);
    const expandedRows = await readSheet(Buffer.from(expandedBytes), "Escala");
    const expandedEmployeeIndex = expandedRows.findIndex(record => record[1] === "0001");
    expect(expandedEmployeeIndex).toBeGreaterThanOrEqual(4);
    for (const [originalIndex, expandedIndex, value] of [
      [1, 1, expanded.input.branchName],
      [originalEmployeeIndex + 1, expandedEmployeeIndex + 1, employee.name],
    ] as const) {
      const expandedRow = row(expandedMain, expandedIndex);
      expect(expandedRow.cells).toContain(value);
      expect(expandedRow.height).toBeGreaterThan(row(main, originalIndex).height);
      expect(expandedRow.height).toBeGreaterThanOrEqual(minimumHeight(value.split("\n").length));
    }
    const formats = styles.match(/<cellXfs count="(\d+)">([\s\S]*?)<\/cellXfs>/);
    if (!formats) throw new Error("Workbook cell formats missing");
    const entries = formats[2].match(/<xf\b[^>]*\/>|<xf\b[^>]*>[\s\S]*?<\/xf>/g) ?? [];
    expect(entries).toHaveLength(Number(formats[1]));
    expect(entries[Number(metadata[1])]).toContain('fontId="0" fillId="0" borderId="0"');
    expect(entries[Number(metadata[1])]).toContain('wrapText="1"');
    expect(main).toContain('<c r="A1" s="8"');
    expect(main).toContain('<c r="A5" s="3"');
    expect(main).toContain('<c r="F4" s="10"');
    expect(styles).toContain('<font><b/><sz val="10"/><color rgb="FF243B53"/>');
    expect(styles).not.toMatch(/FF(?:00FF00|FFFF00)/);
  });

  it.each([
    ["2026-02", 28],
    ["2028-02", 29],
    ["2026-11", 30],
    ["2026-12", 31],
  ] as const)("keeps PDF/XLSX dates, people and each assignment identical for %s", async (month, days) => {
    const workspace = fixture(month),
      before = structuredClone(workspace);
    const xlsx = exportEscalaXlsx(workspace),
      rows = await readSheet(Buffer.from(xlsx), "Escala");
    const pdf = await exportEscalaPdf(workspace),
      pages = await pdfContent(pdf),
      all = pages.flat();
    const text = all.map(item => item.str).join(" ");
    expect(rows[3]).toHaveLength(days + 5);
    expect(text).not.toContain("Resumo de carga e turnos");
    expect(text).not.toContain("Horas previstas");
    expect(text).not.toContain("POLICY_PENDING");
    expect(text).toContain("RASCUNHO");
    expect(text).toContain("Escala de horários");
    expect(text).toContain("08:00-12:00 / 13:00-17:24");
    expect(text).not.toContain("Conferência da proposta");
    expect(text).not.toContain("Alternativa não selecionada");
    expect(text).toContain(`01/${month.slice(5)}/${month.slice(0, 4)} a ${days}/${month.slice(5)}/${month.slice(0, 4)}`);
    const gridPage = pages.find(items => items.some(item => item.str === "0001 - Áurea Silva"));
    expect(gridPage).toBeDefined();
    for (const row of rows.slice(4).filter(row => row[4] != null && row.slice(5).some(Boolean))) {
      const identity = gridPage?.find(item => item.str === `${row[1]} - ${row[2]}`);
      expect(identity).toBeDefined();
      const cells = gridPage
        ?.filter(
          item =>
            item.str.trim().length > 0 &&
            "transform" in item &&
            "transform" in (identity ?? {}) &&
            Math.abs(item.transform[5] - (identity as { transform: number[] }).transform[5]) < 0.1 &&
            item.transform[4] > 280,
        )
        .flatMap(item => item.str.trim().split(/\s+/));
      expect(cells).toEqual(row.slice(5));
    }
    expect(workspace).toEqual(before);
  });

  it.each([false, true])("renders only the configured duration markings in the PDF rest grid (mixed=%s)", async mixed => {
    const workspace = fixture(),
      { input } = workspace;
    const employee = input.employees[0],
      dates = ["2026-11-02", "2026-11-03"];
    input.scheduleWorkbookDates = dates;
    input.mixed42Sectors = mixed ? [employee.sector] : ["Outro setor"];
    input.shifts = [
      {
        id: "short",
        name: "Curto",
        segments: [
          { kind: "WORK", start: 480, end: 720 },
          { kind: "BREAK", start: 720, end: 780 },
          { kind: "WORK", start: 780, end: 1020 },
        ],
      },
      {
        id: "long",
        name: "Longo",
        segments: [
          { kind: "WORK", start: 480, end: 750 },
          { kind: "BREAK", start: 750, end: 930 },
          { kind: "WORK", start: 930, end: 1200 },
        ],
      },
    ];
    employee.shiftIds = input.shifts.map(shift => shift.id);
    input.assignments = dates.map((date, index) => ({ employeeId: employee.id, date, kind: "WORK", shiftId: input.shifts[index].id }));
    const pages = await pdfContent(await exportEscalaPdf(workspace, "rest"));
    const page = pages.find(items => items.some(item => item.str === "0001 - Áurea Silva"));
    const identity = page?.find(item => item.str === "0001 - Áurea Silva");
    expect(identity).toBeDefined();
    if (!identity || !("transform" in identity)) return;
    expect(
      page
        ?.filter(item => "transform" in item && item.transform[5] === identity.transform[5] && item.transform[4] > 280)
        .flatMap(item => item.str.trim().split(/\s+/).filter(Boolean)),
    ).toEqual(mixed ? ["T8h", "T9h"] : ["T", "T"]);
  });

  it("wraps complete long names and roles, repeats headers and stays compact across pages", async () => {
    const workspace = fixture();
    const longName = "Pessoa com nome completo muito extenso para comprovar que nenhuma parte do nome foi descartada na impressão profissional";
    workspace.input.employees = Array.from({ length: 65 }, (_, index) => ({
      ...workspace.input.employees[0],
      id: `p${index}`,
      registration: String(index).padStart(4, "0"),
      name: index ? `Pessoa ${index}` : longName,
    }));
    workspace.input.assignments = [];
    const bytes = await exportEscalaPdf(workspace, "rest"),
      document = await PDFDocument.load(bytes);
    expect(document.getPageCount()).toBeLessThanOrEqual(8); // Full names remain readable on A4.
    const pages = await pdfContent(bytes),
      text = pages
        .flat()
        .map(item => item.str)
        .join(" ");
    expect(text.replace(/\s+/g, " ")).toContain(longName);
    expect(pages.filter(items => items.some(item => item.str === "Matrícula / colaborador")).length).toBeGreaterThan(1);
    expect(text).not.toContain("...");
  });

  it("keeps repeated support issues in the source and out of operational files", async () => {
    const workspace = fixture();
    workspace.validation.issues = Array.from({ length: 120 }, (_, index) => ({
      code: "COVERAGE_DEFICIT",
      severity: "ERROR",
      date: `2026-11-${String((index % 30) + 1).padStart(2, "0")}`,
      message: "Suporte: verificar a cobertura.",
    }));
    const before = structuredClone(workspace.validation),
      bytes = exportEscalaXlsx(workspace);
    const archive = unzipSync(bytes),
      workbook = strFromU8(archive["xl/workbook.xml"]);
    expect(workbook).not.toContain('name="Conferencia"');
    expect(
      Object.values(archive)
        .map(value => strFromU8(value))
        .join(" "),
    ).not.toContain("Suporte: verificar a cobertura.");
    const text = (await pdfContent(await exportEscalaPdf(workspace)))
      .flat()
      .map(item => item.str)
      .join(" ");
    expect(text).not.toMatch(/COVERAGE_DEFICIT|120 ocorrências|Conferência da proposta/);
    expect(workspace.validation).toEqual(before);
    expect(workspace.validation.issues).toHaveLength(120);
  });

  it("preserves extensive support messages without adding oversized cells to operational Excel", async () => {
    const workspace = fixture(),
      messages = ["A".repeat(18000), "B".repeat(18000), "C".repeat(35000)];
    workspace.validation.issues = messages.map(message => ({ code: "TEST_REVIEW", severity: "ERROR", message }));
    const archive = unzipSync(exportEscalaXlsx(workspace));
    const cells = Object.entries(archive)
      .filter(([name]) => name.startsWith("xl/worksheets/"))
      .flatMap(([, bytes]) => [...strFromU8(bytes).matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(match => match[1]));
    expect(cells.every(cell => cell.length <= 30000)).toBe(true);
    expect(cells.join(" ")).not.toContain("A".repeat(100));
    expect(workspace.validation.issues.map(issue => issue.message)).toEqual(messages);
  });

  it("keeps legacy weekly drafts readable and handles unsafe XML and unsupported font characters", async () => {
    const workspace = fixture();
    delete workspace.input.visibleMonth;
    workspace.input.endDate = addDays(workspace.input.startDate, 6);
    workspace.status = "PUBLISHED";
    workspace.input.employees = [{ ...workspace.input.employees[0], name: '=Texto <integral> & "seguro" 😀\u0001\uffff' }];
    const rows = await readSheet(Buffer.from(exportEscalaXlsx(workspace)), "Escala");
    expect(rows[3]).toHaveLength(12);
    expect(rows.find(row => row[1] === "0001")?.[2]).toBe('=Texto <integral> & "seguro" 😀');
    const bytes = await exportEscalaPdf(workspace),
      document = await PDFDocument.load(bytes);
    expect(document.getPages().every(page => page.getWidth() === 842 && page.getHeight() === 595)).toBe(true);
    const text = (await pdfContent(bytes))
      .flat()
      .map(item => item.str)
      .join(" ");
    expect(text).toContain("PUBLICADA");
    expect(text).toContain('=Texto <integral> & "seguro"');
  });

  it("exports an empty draft without fake collaborators or hours", async () => {
    const workspace = fixture();
    workspace.input.employees = [];
    workspace.input.assignments = [];
    workspace.input.shifts = [];
    workspace.validation.issues = [];
    const rows = await readSheet(Buffer.from(exportEscalaXlsx(workspace)), "Escala");
    expect(rows).toHaveLength(4);
    const text = (await pdfContent(await exportEscalaPdf(workspace)))
      .flat()
      .map(item => item.str)
      .join(" ");
    expect(text).toContain("Nenhum colaborador");
    expect(text).not.toContain("Conferência da proposta");
    expect(text).not.toContain("Horas previstas");
  });

  it("summarizes affected dates independently by ruler with the actual role-aware peak", async () => {
    const workspace = fixture();
    workspace.input.policy.coverageReview = "SUGGESTED";
    workspace.input.demands = ["2026-11-02", "2026-11-09"].flatMap((date, index) => [
      { id: `first-${index}`, date, sector: "Reposição", role: "Repositor", start: 480, end: 540, minimum: 3, estimated: true },
      { id: `second-${index}`, date, sector: "Reposição", role: "Repositor", start: 540, end: 600, minimum: 3, estimated: true },
    ]);
    workspace.input.demands.push({
      id: "hard",
      date: "2026-11-03",
      sector: "Reposição",
      role: "Balconista",
      start: 600,
      end: 660,
      minimum: 1,
      estimated: false,
    });
    workspace.validation.issues = [
      { code: "ESTIMATED_COVERAGE_GAP", severity: "PENDING", date: "2026-11-02", message: "Mensagem antiga incompleta: a partir de 08:00." },
    ];
    workspace.input.coverageBasis = coverageBasis(workspace.input);
    const central = analyzeCoverage(workspace.input, workspace.input, { referenceOrigin: "PERSISTED", details: true }).sectors[0];
    const { confirmed, estimated } = central;
    if (!confirmed || !estimated) throw new Error("Confirmed and estimated coverage rulers are required");
    const confirmedDeficit = confirmed.deficitPersonMinutes,
      estimatedDeficit = estimated.deficitPersonMinutes;
    if (confirmedDeficit === null || confirmedDeficit === undefined || estimatedDeficit === null || estimatedDeficit === undefined) {
      throw new Error("Confirmed and estimated deficit minutes must be available");
    }
    const before = structuredClone(workspace),
      bytes = await exportEscalaPdf(workspace);
    const pages = await pdfContent(bytes),
      text = pages
        .flat()
        .map(item => item.str)
        .join(" ");
    expect(text).toContain("Desfalques de cobertura");
    expect(text).toContain("Cada linha indica se a referência é confirmada ou estimada.");
    expect(text).not.toContain("Referência estimada dos horários importados");
    expect(text).toContain("Confirmada");
    expect(text).toContain("Estimada");
    expect(text).not.toContain("Funções / cargos a revisar");
    expect(text).not.toContain("Mensagem antiga incompleta");
    expect(text).not.toContain("situações distintas neste grupo");
    expect(text).not.toContain("Repositor: 1 presente(s)");
    expect(text).toContain("Maior falta simultânea (pessoas)");
    expect(text).not.toContain("Geral:");
    expect(text).toContain("08:00-09:00");
    expect(text).toContain("10:00-11:00");
    expect(text).toMatch(
      exportedPdfRowPattern(["Reposição", "Confirmada", "03/11/2026", "10:00-11:00", 1, 1, 1, "01:00", 1, escalaDuration(confirmedDeficit)]),
    );
    expect(text).toMatch(exportedPdfRowPattern(["Reposição", "Estimada", "02/11/2026", "08:00-09:00", 1, 3, 2, "01:00", 2, escalaDuration(estimatedDeficit)]));
    expect(text.match(/Reposição\s+(?:Confirmada|Estimada)\s+/g)).toHaveLength(2);
    expect(workspace).toEqual(before);
  });

  it("preserves critical and boundary diagnostics in application data rather than operational exports", async () => {
    const workspace = fixture();
    workspace.validation.issues = [
      ...Array.from({ length: 9 }, (_, index) => ({
        code: "HISTORY_UNVERIFIED",
        severity: "WARNING" as const,
        employeeId: ["p1", "manager", "excluded"][index % 3],
        date: "2026-10-26",
        message: "Histórico anterior não conferido: detalhe técnico preservado.",
      })),
      { code: "INTER_SHIFT_REST", severity: "ERROR", employeeId: "p1", date: "2026-10-31", message: "Descanso técnico de fronteira: 500 minutos." },
      { code: "WORK_STREAK", severity: "ERROR", employeeId: "p1", date: "2026-11-02", message: "Sequência crítica de 7 jornadas; máximo de 6." },
    ];
    const text = (await pdfContent(await exportEscalaPdf(workspace)))
      .flat()
      .map(item => item.str)
      .join(" ");
    expect(text).not.toContain("Histórico anterior não conferido");
    expect(text).not.toContain("Sequência crítica");
    expect(text).not.toContain("Descanso técnico de fronteira: 500 minutos.");
    expect(text).not.toContain("verificação entre períodos");
    const archive = unzipSync(exportEscalaXlsx(workspace));
    expect(strFromU8(archive["xl/workbook.xml"])).not.toContain('name="Conferencia"');
    expect(workspace.validation.issues).toHaveLength(11);
    expect(workspace.validation.issues.at(-1)?.message).toBe("Sequência crítica de 7 jornadas; máximo de 6.");
    expect(workspace.validation.issues[9].message).toBe("Descanso técnico de fronteira: 500 minutos.");
  });

  it("exports effective hours without turning a simulation target into a contractual claim", async () => {
    const workspace = fixture();
    workspace.input.simulation = true;
    workspace.input.employees[0].simulationDailyMinutes = 350;
    workspace.input.shifts[1].segments = [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 735, kind: "BREAK" },
      { start: 735, end: 845, kind: "WORK" },
    ];
    workspace.validation.issues = ["p1", "manager"].map(employeeId => ({
      code: "SHORT_REFERENCE_PRESERVED",
      severity: "PENDING",
      employeeId,
      message: "Referência curta individual preservada.",
    }));
    const rows = await readSheet(Buffer.from(exportEscalaXlsx(workspace, "hours")), "Horarios");
    const target = rows.find(row => row[1] === "0001");
    expect(target?.[5]).toBe("08:00-12:00 / 12:15-14:05");
    expect(exportedDurationMinutes(target?.[7])).toBe(350);
    expect(rows[3]).not.toContain("Carga contratual");
    const text = (await pdfContent(await exportEscalaPdf(workspace)))
      .flat()
      .map(item => item.str)
      .join(" ");
    expect(text).toContain("05:50");
    expect(text).not.toContain("Referências curtas");
    expect(workspace.input.employees[0].weeklyHours).toBe(42);
    expect(workspace.input.employees[0].simulationDailyMinutes).toBe(350);
    expect(workspace.validation.issues).toHaveLength(2);
  });
});

describe("separate rest and hourly exports", () => {
  it("omits sectors without rest participants rather than creating empty rest pages", async () => {
    const workspace = fixture();
    workspace.input.employees.push({
      ...workspace.input.employees[0],
      id: "apprentice",
      registration: "0004",
      name: "Aprendiz",
      role: "AUX. DE SERVIÇOS EM SUPER",
      sector: "Setor só com aprendiz",
    });
    workspace.input.demands = [{ id: "gap-only", date: "2026-11-02", sector: "Setor só estimado", start: 480, end: 540, minimum: 1, estimated: true }];
    const pages = await pdfContent(await exportEscalaPdf(workspace, "rest"));
    const text = pages
      .flat()
      .map(item => item.str)
      .join(" ");
    expect(pages).toHaveLength(1);
    expect(text).not.toContain("Setor só com aprendiz");
    expect(text).not.toContain("Setor só estimado");
    expect(text).not.toContain("Desfalques de cobertura");
  });
  it.each((["rest", "hours", "both"] as const).flatMap(mode => [true, false].map(separateSectors => ({ mode, separateSectors }))))(
    "exports the requested $mode view with separateSectors=$separateSectors as real PDF and XLSX",
    async ({ mode, separateSectors }) => {
      const workspace = fixture();
      workspace.input.demands = [{ id: "gap", date: "2026-11-02", sector: "Reposição", start: 480, end: 540, minimum: 3, estimated: true }];
      workspace.input.coverageBasis = coverageBasis(workspace.input);
      const before = structuredClone(workspace);
      const bytes = exportEscalaXlsx(workspace, mode),
        archive = unzipSync(bytes),
        workbook = strFromU8(archive["xl/workbook.xml"]);
      expect(workbook).not.toMatch(/name="(?:Desfalques|Capacidade)"/);
      expect([...workbook.matchAll(/<sheet name="([^"]+)"/g)].map(match => match[1])).toEqual([
        ...(mode === "hours" ? ["Horarios"] : ["Escala"]),
        "Excluidos",
        ...(mode === "hours" ? [] : [VACATION_SHEET, "_Ferias"]),
      ]);
      expect(
        Object.values(archive)
          .map(value => strFromU8(value))
          .join(" "),
      ).not.toMatch(/Variantes reais permanecem separadas|Até 3 faixas prioritárias|Não some picos/);
      expect(workbook.includes('name="Escala"')).toBe(mode !== "hours");
      expect(workbook.includes('name="Horarios"')).toBe(mode === "hours");
      const excluded = await readSheet(Buffer.from(bytes), "Excluidos");
      expect(excluded.find(row => row[0] === "X")?.slice(0, 5)).toEqual(["X", "Reposição", "0003", "=1+1 Nome integral preservado", "Repositor"]);
      if (mode === "hours") {
        const rows = await readSheet(Buffer.from(bytes), "Horarios");
        expect(rows.some(row => row[1] === "0003")).toBe(false);
        expect(workspace.input.assignments.filter(row => row.employeeId === "excluded")).toEqual([]);
        const work = rows.find(row => row[1] === "0001" && row[4] === "T02");
        expect(work?.slice(5, 7)).toEqual(["08:00-12:00 / 13:00-17:24", "12:00-13:00"]);
        expect(exportedDurationMinutes(work?.[7])).toBe(504);
        expect(rows.some(row => row[1] === "0002" && row[4] === "ENC" && row[7] === "Não apurada")).toBe(true);
      }
      const text = (await pdfContent(await exportEscalaPdf(workspace, mode, { separateSectors })))
        .flat()
        .map(item => item.str)
        .join(" ");
      expect(text.includes("Desfalques de cobertura")).toBe(mode !== "rest");
      expect(text.includes("Nominal semanal:")).toBe(mode !== "rest");
      expect(text).not.toMatch(/Um resumo por setor, sem repetir cargos|Até 3 faixas prioritárias|Os picos não se somam|Variantes reais permanecem separadas/);
      if (mode !== "rest") expect(text).toContain("Maior falta simultânea (pessoas)");
      expect(text.includes("Escala de folgas")).toBe(mode !== "hours");
      expect(text.includes("Escala de horários")).toBe(mode !== "rest");
      if (mode !== "hours") expect(text).toContain("ENC = Sem horário fixo");
      expect(text).toContain("Conferir a referência noturna");
      expect(workspace).toEqual(before);
    },
  );
});
