import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { operationalReportOptionsSchema } from "./operational-report-contracts";
import { buildOperationalReport, operationalReportContext, coverageObservation, coverageReportRows } from "./operational-report";
import type { EscalaWorkspace } from "../types";
import { planningMonthPeriod } from "../calendar/planning-calendar";

function fixture(): EscalaWorkspace {
  const input = newInput("06", "Loja sintética", "2026-12", 42);
  input.visibleMonth = "2026-12";
  input.shifts = [
    {
      id: "day",
      name: "Dia",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 900, kind: "BREAK" },
        { start: 900, end: 1200, kind: "WORK" },
      ],
    },
  ];
  input.employees = [
    { ...newEmployee(42, "day"), id: "a", registration: "01", name: "Pessoa A", sector: "Setor A", role: "Atendente" },
    { ...newEmployee(42, "day"), id: "b", registration: "02", name: "Pessoa B", sector: "Setor A", role: "Encarregado", scheduleMode: "UNTIMED", shiftIds: [] },
  ];
  input.assignments = [
    { employeeId: "a", date: "2026-12-01", kind: "WORK", shiftId: "day" },
    { employeeId: "b", date: "2026-12-01", kind: "DUTY" },
  ];
  return {
    id: "synthetic",
    revision: 19,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}
describe("read-only operational report adapter", () => {
  it("projects configured and movable OFF without inferring a reason from a lock or an absence", () => {
    const workspace = fixture();
    const employee = workspace.input.employees[0];
    employee.offMode = "MIXED";
    employee.fixedOffDays = [6];
    workspace.input.assignments.push(
      { employeeId: "a", date: "2026-12-06", kind: "OFF" },
      { employeeId: "a", date: "2026-12-12", kind: "OFF", locked: true },
      { employeeId: "a", date: "2026-12-13", kind: "ABSENCE" },
      { employeeId: "a", date: "2026-12-25", kind: "HOLIDAY" },
    );
    const options = operationalReportOptionsSchema.parse({ workspaceId: "synthetic", revision: 19, month: "2026-12", sections: ["calendar"] });
    const before = structuredClone(workspace),
      model = buildOperationalReport(workspace, options);
    const row = model.calendar.people.find(person => person.employeeId === "a");
    if (!row) throw new Error("Missing calendar employee");
    expect(row.cells.find(cell => cell.date === "2026-12-06")?.code).toBe("FF");
    expect(row.cells.find(cell => cell.date === "2026-12-12")?.code).toBe("FM");
    expect(row.cells.find(cell => cell.date === "2026-12-13")?.code).toBe("AF");
    expect(row.cells.find(cell => cell.date === "2026-12-25")?.code).toBe("FE");
    expect(row.totals).toMatchObject({ sundayOff: 1, saturdayOff: 1, worked: 1, absence: 1, holiday: 1 });
    expect(model.calendar.days.find(day => day.date === "2026-12-02")).toMatchObject({ working: null, off: null, knownWorking: 0, unassigned: 2 });
    expect(workspace).toEqual(before);
  });
  it("shows AF after the dismissal without counting it as absence or work", () => {
    const workspace = fixture();
    workspace.input.employees[0].activeUntil = "2026-12-01";
    const options = operationalReportOptionsSchema.parse({ workspaceId: "synthetic", revision: 19, month: "2026-12", sections: ["calendar"] });
    const model = buildOperationalReport(workspace, options);
    const row = model.calendar.people.find(person => person.employeeId === "a");
    if (!row) throw new Error("Missing calendar employee");
    expect(row.cells.find(cell => cell.date === "2026-12-02")).toMatchObject({ code: "AF", kind: null, outside: true });
    expect(row.totals).toMatchObject({ worked: 1, absence: 0, unassigned: 0 });
  });
  it("never subtracts a simultaneous minimum from distinct daily workers", () => {
    const workspace = fixture();
    workspace.input.employees[1].scheduleMode = "TIMED";
    workspace.input.employees[1].shiftIds = ["late"];
    workspace.input.shifts = [
      { id: "day", name: "Manhã", segments: [{ start: 480, end: 720, kind: "WORK" }] },
      { id: "late", name: "Tarde", segments: [{ start: 780, end: 1020, kind: "WORK" }] },
    ];
    workspace.input.assignments[1] = { employeeId: "b", date: "2026-12-01", kind: "WORK", shiftId: "late" };
    workspace.input.demands = [{ id: "required", date: "2026-12-01", sector: "Setor A", start: 480, end: 1020, minimum: 1, estimated: false }];
    const options = operationalReportOptionsSchema.parse({
      workspaceId: "synthetic",
      revision: 19,
      month: "2026-12",
      sections: ["calendar", "presence"],
      date: "2026-12-01",
    });
    const model = buildOperationalReport(workspace, options);
    expect(model.calendar.days[0]).toMatchObject({ working: 2, minimum: null, balance: null });
    expect(Math.max(...model.presenceWindows.map(window => window.present))).toBe(1);
    workspace.input.demands[0].estimated = true;
    expect(buildOperationalReport(workspace, options).calendar.days[0]).toMatchObject({ minimum: null, balance: null });
  });
  it("counts each day independently and includes hidden absence rows in daily totals", () => {
    const workspace = fixture();
    workspace.workforce = { needsSync: false, openEndedAbsenceEmployeeIds: ["b"] };
    workspace.input.assignments.push(
      { employeeId: "a", date: "2026-12-02", kind: "OFF" },
      { employeeId: "b", date: "2026-12-02", kind: "ABSENCE" },
      { employeeId: "b", date: "2026-12-03", kind: "HOLIDAY" },
    );
    const options = operationalReportOptionsSchema.parse({ workspaceId: "synthetic", revision: 19, month: "2026-12", sections: ["calendar"] });
    const { calendar } = buildOperationalReport(workspace, options);
    expect(calendar.people.map(person => person.employeeId)).toEqual(["a"]);
    expect(calendar.days.slice(0, 3)).toMatchObject([
      { date: "2026-12-01", working: 2, knownWorking: 2, duty: 1, off: 0, knownOff: 0, absence: 0, holiday: 0, unassigned: 0 },
      { date: "2026-12-02", working: 0, knownWorking: 0, duty: 0, off: 1, knownOff: 1, absence: 1, holiday: 0, unassigned: 0 },
      { date: "2026-12-03", working: null, knownWorking: 0, duty: 0, off: null, knownOff: 0, absence: 0, holiday: 1, unassigned: 1 },
    ]);
  });
  it.each([
    ["MONDAY", "2026-11-30"],
    ["SUNDAY", "2026-12-01"],
  ] as const)("counts %s civil-week groups and actual DUTY without fabricating clock hours", (weekStartsOn, firstWeek) => {
    const workspace = fixture();
    const period = planningMonthPeriod("2026-12", { planningWeekStartsOn: weekStartsOn });
    workspace.input = {
      ...workspace.input,
      ...period,
      planningWeekStartsOn: weekStartsOn,
      policy: { ...workspace.input.policy, validFrom: period.startDate, validUntil: period.endDate },
    };
    const options = operationalReportOptionsSchema.parse({
      workspaceId: "synthetic",
      revision: 19,
      month: "2026-12",
      sections: ["calendar", "presence"],
      date: "2026-12-01",
    });
    const model = buildOperationalReport(workspace, options);
    expect(model.calendar.weeks[0]).toMatchObject({ start: firstWeek });
    if (weekStartsOn === "SUNDAY") {
      expect(model.planningWeekLabel).toContain("01–05/12 e 27–31/12");
      expect(model.calendar.weeks.map(week => [week.start, week.dates.length])).toEqual([
        ["2026-12-01", 5],
        ["2026-12-06", 7],
        ["2026-12-13", 7],
        ["2026-12-20", 7],
        ["2026-12-27", 5],
      ]);
    }
    expect(model.calendar.weeks.flatMap(week => week.dates)).toEqual(model.dates);
    expect(model.calendar.people.find(row => row.employeeId === "b")?.totals).toMatchObject({ worked: 1, duty: 1, timedWorkMinutes: 0 });
    expect(model.calendar.days[0]).toMatchObject({ working: 2, duty: 1 });
    expect(model.presenceWindows.find(window => window.start === 720)).toMatchObject({ present: 0, pause: 1 });
  });
  it("keeps real variants and excludes paid pauses from exact civil presence totals", () => {
    const workspace = fixture();
    workspace.input.shifts.push({
      id: "night",
      name: "Noturno",
      segments: [
        { start: 1320, end: 1440, kind: "WORK" },
        { start: 1440, end: 1455, kind: "PAID_BREAK" },
        { start: 1455, end: 1800, kind: "WORK" },
      ],
    });
    workspace.input.assignments.push({ employeeId: "a", date: "2026-12-02", kind: "WORK", shiftId: "night" });
    const options = operationalReportOptionsSchema.parse({
      workspaceId: "synthetic",
      revision: 19,
      month: "2026-12",
      sections: ["calendar", "journeys", "presence"],
      date: "2026-12-03",
    });
    const model = buildOperationalReport(workspace, options);
    expect(model.people.find(person => person.employee.id === "a")?.proposedVariants.map(row => row.shiftId)).toEqual(["day", "night"]);
    expect(model.presenceWindows.find(window => window.start === 0)).toMatchObject({ end: 15, present: 0, pause: 1 });
    expect(model.presenceWindows.find(window => window.start === 15)).toMatchObject({ end: 360, present: 1, pause: 0 });
    expect(model.presenceWindows.reduce((sum, window) => sum + window.present * (window.end - window.start), 0)).toBe(345);
    expect(model.calendar.people.find(row => row.employeeId === "a")?.totals).toMatchObject({ worked: 2, timedWorkMinutes: 1005 });
  });
  it("uses the same civil clocks in the aggregate and named views without renumbering an overnight block", () => {
    const workspace = fixture();
    workspace.input.shifts.push({
      id: "night",
      name: "Noturno",
      segments: [
        { start: 1320, end: 1440, kind: "WORK" },
        { start: 1440, end: 1470, kind: "BREAK" },
        { start: 1470, end: 1680, kind: "WORK" },
      ],
    });
    workspace.input.assignments[0].shiftId = "night";
    const options = operationalReportOptionsSchema.parse({
      workspaceId: workspace.id,
      revision: workspace.revision,
      month: "2026-12",
      sections: ["coverage-map", "presence"],
      date: "2026-12-02",
    });
    const result = buildOperationalReport(workspace, options);
    expect(result.coverageMaps[0]?.map.windows).toMatchObject([
      { start: 0, end: 30, meal: 1 },
      { start: 30, end: 240, first: 0, later: 1 },
    ]);
    expect(result.presence.find(row => row.employeeId === "a")?.segments).toEqual([
      { start: 0, end: 30, kind: "BREAK" },
      { start: 30, end: 240, kind: "WORK", block: "LATER" },
    ]);
    expect(result.operations.dates).toEqual(["2026-12-02"]);
  });
  it("isolates presence by employee and sector across overnight work, pauses and untimed statuses", () => {
    const workspace = fixture(),
      input = workspace.input,
      date = "2026-12-02";
    input.shifts.push({
      id: "night",
      name: "Noturno",
      segments: [
        { start: 1320, end: 1440, kind: "WORK" },
        { start: 1440, end: 1455, kind: "PAID_BREAK" },
        { start: 1455, end: 1470, kind: "WORK" },
        { start: 1470, end: 1485, kind: "BREAK" },
        { start: 1485, end: 1560, kind: "WORK" },
      ],
    });
    const [base, enc] = input.employees;
    const people = Array.from({ length: 60 }, (_, index) => ({
      ...base,
      id: `p${index}`,
      registration: String(index + 100),
      name: `Pessoa ${index}`,
      sector: index % 2 === 0 ? "Setor A" : "Setor B",
      scheduleMode: "TIMED" as const,
    }));
    input.employees = [
      ...people,
      enc,
      { ...base, id: "duty", registration: "03", scheduleMode: "TIMED" },
      { ...base, id: "missing", registration: "04", scheduleMode: "MISSING" },
    ];
    input.assignments = [
      ...people.map((employee, index) => ({
        employeeId: employee.id,
        kind: "WORK" as const,
        date: index % 3 === 0 ? "2026-12-01" : date,
        shiftId: index % 3 === 0 ? "night" : "day",
      })),
      { employeeId: enc.id, date, kind: "WORK", shiftId: "day" },
      { employeeId: "duty", date: "2026-12-01", kind: "WORK", shiftId: "night" },
      { employeeId: "duty", date, kind: "DUTY" },
      { employeeId: "missing", date, kind: "WORK", shiftId: "day" },
    ];
    const options = operationalReportOptionsSchema.parse({
      workspaceId: workspace.id,
      revision: workspace.revision,
      month: "2026-12",
      sections: ["presence"],
      sectors: ["Setor A"],
      date,
    });
    const model = buildOperationalReport(workspace, options);
    const byEmployee = new Map(model.presence.map(row => [row.employeeId, row]));
    expect(model.presence).toHaveLength(33);
    expect(byEmployee.has("p1")).toBe(false);
    for (let index = 0; index < 60; index += 2) {
      expect(byEmployee.get(`p${index}`)?.segments).toEqual(
        index % 3 === 0
          ? [
              { start: 0, end: 15, kind: "PAID_BREAK" },
              { start: 15, end: 30, kind: "WORK" },
              { start: 30, end: 45, kind: "BREAK" },
              { start: 45, end: 120, kind: "WORK" },
            ]
          : [
              { start: 480, end: 720, kind: "WORK" },
              { start: 720, end: 900, kind: "BREAK" },
              { start: 900, end: 1200, kind: "WORK" },
            ],
      );
    }
    for (const employeeId of [enc.id, "duty", "missing"]) expect(byEmployee.get(employeeId)?.segments).toEqual([]);
    expect(byEmployee.get("duty")?.state).toBe("Plantão (PL), sem horário informado");
    expect(model.presenceWindows.find(window => window.start === 0)).toEqual({ start: 0, end: 15, present: 0, pause: 10 });
    expect(model.presenceWindows.find(window => window.start === 480)).toEqual({ start: 480, end: 720, present: 20, pause: 0 });
  });
  it("orders the daily map by the common sector, role and actual daily clock before names", () => {
    const workspace = fixture();
    workspace.input.employees[1].scheduleMode = "TIMED";
    workspace.input.employees[1].role = "Atendente";
    workspace.input.shifts.push({ id: "late", name: "Tarde", segments: [{ start: 840, end: 1080, kind: "WORK" }] });
    workspace.input.assignments = [
      { employeeId: "a", date: "2026-12-01", kind: "WORK", shiftId: "late" },
      { employeeId: "b", date: "2026-12-01", kind: "WORK", shiftId: "day" },
    ];
    const options = operationalReportOptionsSchema.parse({
      workspaceId: "synthetic",
      revision: 19,
      month: "2026-12",
      sections: ["presence"],
      date: "2026-12-01",
    });
    expect(buildOperationalReport(workspace, options).presence.map(row => row.employeeId)).toEqual(["b", "a"]);
  });
  it("ignores legacy administrative assignments and mandatory demand without changing a saved revision", () => {
    const control = fixture(),
      workspace = structuredClone(control);
    const date = "2026-12-01";
    workspace.input.employees.push({ ...workspace.input.employees[0], id: "admin", sector: " afastados " });
    workspace.input.assignments.push({ employeeId: "admin", date, kind: "WORK", shiftId: "day", locked: true });
    workspace.input.demands.push({ id: "admin-demand", date, sector: "AFASTADOS", start: 480, end: 540, minimum: 1, estimated: false });
    const before = structuredClone(workspace);
    const options = operationalReportOptionsSchema.parse({
      workspaceId: "synthetic",
      revision: 19,
      month: "2026-12",
      sections: ["journeys", "variants", "calendar", "summary", "presence", "coverage"],
      date,
    });
    expect(operationalReportContext(workspace)).toEqual(operationalReportContext(control));
    expect(buildOperationalReport(workspace, options)).toEqual(buildOperationalReport(control, options));
    expect(workspace).toEqual(before);

    workspace.input.assignments = workspace.input.assignments.filter(day => day.employeeId === "admin");
    expect(operationalReportContext(workspace).hasRoster).toBe(false);
    const result = buildOperationalReport(workspace, { ...options, sections: ["journeys"] });
    expect(result.referencesOnly).toBe(true);
    expect(result.dates).toEqual([]);
  });

  it("exposes a manual period and excluded TIMED references without operational attendance", () => {
    const workspace = fixture();
    workspace.input.assignments = [];
    workspace.input.shifts.push({
      id: "manual",
      name: "Selected",
      segments: [
        { start: 420, end: 660, kind: "WORK" },
        { start: 660, end: 720, kind: "BREAK" },
        { start: 720, end: 984, kind: "WORK" },
      ],
    });
    workspace.input.employees[0].manualShiftOverrides = [
      { catalogCode: 1500, shiftId: "manual", markings: ["07:00", "11:00", "12:00", "16:24"], effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-31" },
    ];
    workspace.input.employees[0].planningEnabled = false;
    const before = structuredClone(workspace);
    const options = operationalReportOptionsSchema.parse({ workspaceId: "synthetic", revision: 19, month: "2026-12", sections: ["journeys", "variants"] });
    const model = buildOperationalReport(workspace, options);
    const person = model.people.find(row => row.employee.id === "a");
    expect(person?.proposedVariants.map(v => v.shiftId)).toEqual(["manual"]);
    expect(person?.proposedSchedule).toContain("Referência manual");
    expect(person?.proposedSchedule).toMatch(/01\/12\/2026.*31\/12\/2026/);
    expect(model.operations.days).toEqual([]);
    expect(model.presence).toEqual([]);
    expect(model.dates).toEqual([]);
    expect(workspace).toEqual(before);
  });
  it.each(["REST_ONLY", "DAYS_AND_HOURS", "HOURS_ONLY"] as const)("keeps real roster clocks and DUTY in %s without changing input", generationMode => {
    const workspace = fixture(),
      before = structuredClone(workspace);
    workspace.input.generationMode = generationMode;
    before.input.generationMode = generationMode;
    const options = operationalReportOptionsSchema.parse({
      workspaceId: "synthetic",
      revision: 19,
      month: "2026-12",
      sections: ["summary", "presence"],
      date: "2026-12-01",
    });
    const model = buildOperationalReport(workspace, options);
    expect(model.dates).toHaveLength(31);
    expect(model.dates[0]).toBe("2026-12-01");
    expect(model.presence.find(row => row.employeeId === "a")?.segments).toContainEqual({ start: 720, end: 900, kind: "BREAK" });
    expect(model.presence.find(row => row.employeeId === "b")?.segments).toEqual([]);
    expect(model.operations.days.find(day => day.date === "2026-12-01")?.counts.duty).toBe(1);
    expect(workspace).toEqual(before);
  });
  it.each([
    ["2026-02", 28],
    ["2028-02", 29],
    ["2026-11", 30],
    ["2026-12", 31],
  ] as const)("uses the real visible dates in %s", (month, count) => {
    const workspace = fixture(),
      previous = workspace.input;
    workspace.input = {
      ...newInput("06", "Loja sintética", month, 42),
      visibleMonth: month,
      shifts: previous.shifts,
      employees: previous.employees,
      assignments: [{ employeeId: "a", date: `${month}-01`, kind: "WORK", shiftId: "day" }],
    };
    const options = operationalReportOptionsSchema.parse({ workspaceId: "synthetic", revision: 19, month, sections: ["calendar"] });
    const model = buildOperationalReport(workspace, options);
    expect(model.dates).toHaveLength(count);
    expect(model.dates.every(date => date.startsWith(month))).toBe(true);
  });
  it("keeps midnight spill canonical, unknown clocks empty, and AF/HOLIDAY distinct", () => {
    const workspace = fixture();
    workspace.input.shifts.push({ id: "night", name: "Noturno", segments: [{ start: 1320, end: 1800, kind: "WORK" }] });
    workspace.input.assignments.push(
      { employeeId: "a", date: "2026-11-30", kind: "WORK", shiftId: "night" },
      { employeeId: "a", date: "2026-12-02", kind: "ABSENCE" },
      { employeeId: "a", date: "2026-12-25", kind: "HOLIDAY" },
    );
    const options = operationalReportOptionsSchema.parse({
      workspaceId: "synthetic",
      revision: 19,
      month: "2026-12",
      sections: ["summary", "presence"],
      date: "2026-12-01",
    });
    const model = buildOperationalReport(workspace, options);
    expect(model.presence.find(row => row.employeeId === "a")?.segments).toContainEqual({ start: 0, end: 360, kind: "WORK" });
    expect(model.operations.days.find(day => day.date === "2026-12-02")?.counts.absence).toBe(1);
    expect(model.operations.days.find(day => day.date === "2026-12-25")?.counts.holiday).toBe(1);
    workspace.input.employees[0].scheduleMode = "MISSING";
    expect(buildOperationalReport(workspace, options).presence.find(row => row.employeeId === "a")?.segments).toEqual([]);
  });
  it.each(["REST_ONLY", "DAYS_AND_HOURS", "HOURS_ONLY"] as const)("exposes only configured references without a roster in %s", generationMode => {
    const workspace = fixture();
    workspace.input.generationMode = generationMode;
    workspace.input.assignments = [];
    const before = structuredClone(workspace);
    const options = operationalReportOptionsSchema.parse({ workspaceId: "synthetic", revision: 19, month: "2026-12", sections: ["journeys", "variants"] });
    const model = buildOperationalReport(workspace, options);
    expect(model.dates).toEqual([]);
    expect(model.operations.days).toEqual([]);
    expect(model.presence).toEqual([]);
    expect(model.people[0].proposedVariants[0].daily).toBe("09:00");
    expect(() => buildOperationalReport(workspace, { ...options, sections: ["calendar"] })).toThrow();
    expect(workspace).toEqual(before);
  });
  it("rejects stale identity/month/sector and infers old monthly revisions canonically", () => {
    const workspace = fixture();
    delete workspace.input.visibleMonth;
    expect(operationalReportContext(workspace).visibleMonth).toBe("2026-12");
    const options = operationalReportOptionsSchema.parse({ workspaceId: "synthetic", revision: 18, month: "2026-12", sections: ["journeys"] });
    expect(() => buildOperationalReport(workspace, options)).toThrow();
    expect(() => buildOperationalReport(workspace, { ...options, revision: 19, sectors: ["Other"] })).toThrow();
    workspace.input.startDate = "2026-12-07";
    workspace.input.endDate = "2026-12-13";
    expect(() => operationalReportContext(workspace)).toThrow();
  });
  it("identifies the observed limiting function without suggesting a staffing change", () => {
    const workspace = fixture();
    workspace.input.demands = [{ id: "role", date: "2026-12-01", sector: "Setor A", role: "Outra função", start: 540, end: 600, minimum: 1, estimated: false }];
    const options = operationalReportOptionsSchema.parse({
      workspaceId: "synthetic",
      revision: 19,
      month: "2026-12",
      sections: ["coverage"],
      date: "2026-12-01",
    });
    const row = coverageReportRows(buildOperationalReport(workspace, options).coverage)[0];
    if (!row?.peak) throw new Error("Expected a known role-limited peak");
    expect(coverageObservation(row)).toContain("Outra função");
    expect(coverageObservation(row)).not.toMatch(/remanejar|contratar/i);
  });
  it("keeps coverage findings in order and prioritizes incomplete data over a zero target", () => {
    const workspace = fixture();
    workspace.input.demands = [{ id: "role", date: "2026-12-01", sector: "Setor A", start: 540, end: 600, minimum: 1, estimated: false }];
    const options = operationalReportOptionsSchema.parse({
      workspaceId: "synthetic",
      revision: 19,
      month: "2026-12",
      sections: ["coverage"],
      date: "2026-12-01",
    });
    const coverage = buildOperationalReport(workspace, options).coverage;
    if (!coverage?.rows.length) throw new Error("Expected coverage data");
    const [base] = coverage.rows;
    const zero = { ...base, requiredPersonMinutes: 0, status: "NO_REFERENCE" as const };
    const unknownZero = { ...zero, sector: "Setor B", status: "UNKNOWN" as const };
    const unknownTarget = { ...zero, requiredPersonMinutes: null, status: "UNKNOWN" as const };
    const firstZero = { ...zero, sector: "Setor C" };
    const rows = [zero, { ...zero, sector: "Setor B" }, firstZero, base, unknownZero, unknownTarget, { ...firstZero }];
    const result = coverageReportRows({ ...coverage, rows });
    expect(result).toHaveLength(4);
    [firstZero, base, unknownZero, unknownTarget].forEach((row, i) => {
      expect(result[i]).toBe(row);
    });
  });
});
