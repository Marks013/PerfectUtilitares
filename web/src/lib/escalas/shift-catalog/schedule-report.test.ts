import { PDFDocument } from "pdf-lib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaAssignment, EscalaShift, EscalaWorkspace } from "../types";
import { buildScheduleReport } from "./schedule-report";
import { exportScheduleReportPdf } from "./schedule-report-pdf";

const state = vi.hoisted(() => ({
  getEscala: vi.fn(),
  catalog: vi.fn(),
  payroll: vi.fn(),
  fpre113: vi.fn(),
  workforce: vi.fn(),
  capability: vi.fn(),
  edits: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    globalShiftCatalogEntry: { findMany: state.catalog },
    escalaPayrollShiftReference: { findMany: state.payroll },
    auditLog: { findFirst: state.fpre113, findMany: state.edits },
    escalaWorkforce: { findUnique: state.workforce },
  },
}));
vi.mock("../service", () => ({ getEscala: state.getEscala }));
vi.mock("../access/access", () => ({ requireEscalaCapability: state.capability }));

const actor = { userId: "u1", tenantId: "t1", admin: true };
const shift = (id: string, start: number, end: number, second?: [number, number]): EscalaShift => ({
  id,
  name: id,
  segments: [
    { start, end, kind: "WORK" },
    ...(second
      ? [
          { start: end, end: second[0], kind: "BREAK" as const },
          { start: second[0], end: second[1], kind: "WORK" as const },
        ]
      : []),
  ],
});
const regular = shift("regular", 480, 720, [840, 1104]),
  later = shift("later", 540, 780, [900, 1164]),
  saturday = shift("saturday", 480, 720);
const employee = {
  id: "e1",
  registration: "0007",
  name: "Pessoa Exemplo",
  sector: "Loja",
  role: "Repositor",
  weeklyHours: 44 as const,
  shiftIds: ["regular"],
  activeFrom: "2020-01-01",
  offMode: "VARIABLE" as const,
  fixedOffDays: [],
  offPattern: "ANY" as const,
  maxConsecutiveSundays: 1 as const,
  preferredOffDays: [],
  historyKnown: false,
  history: [],
  sourceSchedule: { report: "FPRE136" as const, code: "7", description: "", weekday: "08:00-12:00 / 14:00-18:24", saturday: "08:00-12:00 / 00:00-00:00" },
};
const work = (date: string, shiftId: string): EscalaAssignment => ({ employeeId: "e1", date, kind: "WORK", shiftId });

function workspace(assignments: EscalaAssignment[], person: Partial<typeof employee> = {}): EscalaWorkspace {
  return {
    id: "w1",
    revision: 3,
    status: "PUBLISHED",
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01T00:00:00Z",
    validation: { valid: true, readyToPublish: true, issues: [], summaries: [], minimumCoverageMargin: null },
    input: {
      schemaVersion: 1,
      branchCode: "01",
      branchName: "Matriz",
      startDate: "2026-12-13",
      endDate: "2026-12-31",
      defaultWeeklyHours: 44,
      timeZone: "America/Sao_Paulo",
      policy: {} as never,
      employees: [{ ...employee, ...person }],
      shifts: [regular, later, saturday],
      assignments,
      demands: [],
    },
  };
}
const report = () => buildScheduleReport(actor, "2026-12", [{ workspaceId: "w1", revision: 3 }]);

beforeEach(() => {
  vi.clearAllMocks();
  state.fpre113.mockResolvedValue(null);
  state.edits.mockResolvedValue([]);
  state.workforce.mockResolvedValue(null);
  state.payroll.mockResolvedValue([]);
  state.catalog.mockResolvedValue([{ code: 1510, firstIn: 540, firstOut: 780, secondIn: 900, secondOut: 1164 }]);
});

describe("payroll schedule report", () => {
  it("dates each change and keeps the usual Saturday clock out of it", async () => {
    // 14/12 is Monday; 19/12 and 26/12 are Saturdays.
    state.getEscala.mockResolvedValue(
      workspace([
        work("2026-12-14", "regular"),
        work("2026-12-19", "saturday"),
        work("2026-12-21", "later"),
        work("2026-12-26", "saturday"),
        work("2026-12-28", "later"),
      ]),
    );
    const result = await report();
    expect(result.changes).toEqual([
      {
        branchCode: "01",
        registration: "0007",
        name: "Pessoa Exemplo",
        role: "Repositor",
        code: "1510",
        clock: "09:00-13:00 / 15:00-19:24",
        date: "2026-12-21",
        previousCode: "0007",
        previousClock: "08:00-12:00 / 14:00-18:24",
      },
    ]);
    expect(result.newShifts).toEqual([{ code: "1510", clock: "09:00-13:00 / 15:00-19:24", minutes: 504, branches: ["01"], people: 1, since: "2026-12-21" }]);
    expect(result.pending).toEqual([]);
  });

  it("follows a code the administrator renumbered and drops a code whose clock changed", async () => {
    const before = ["08:00", "12:00", "14:00", "18:24"],
      after = ["09:00", "13:00", "15:00", "19:24"];
    state.getEscala.mockResolvedValue(workspace([work("2026-12-14", "regular"), work("2026-12-21", "later")]));
    state.edits.mockResolvedValue([{ metadata: { previousCode: 7, code: 9, previousMarkings: before, markings: before } }]);
    expect((await report()).changes.map(row => row.previousCode)).toEqual(["0009"]);
    state.edits.mockResolvedValue([{ metadata: { previousCode: 7, code: 7, previousMarkings: before, markings: after } }]);
    const result = await report();
    expect(result.changes.map(row => [row.date, row.code, row.previousCode])).toEqual([["2026-12-21", "1510", null]]);
  });

  it("reports one row when weekdays and Saturday move together, and the return to the old clock", async () => {
    state.getEscala.mockResolvedValue(
      workspace([work("2026-12-14", "later"), work("2026-12-19", "later"), work("2026-12-21", "regular"), work("2026-12-26", "regular")], {
        sourceSchedule: { ...employee.sourceSchedule, saturday: "" },
      }),
    );
    const result = await report();
    expect(result.changes.map(row => [row.date, row.code, row.day, row.previousCode])).toEqual([
      ["2026-12-14", "1510", undefined, "0007"],
      ["2026-12-21", "0007", undefined, "1510"],
    ]);
  });

  it("labels a Saturday-only change and lists a clock without code as pending", async () => {
    state.catalog.mockResolvedValue([]);
    state.getEscala.mockResolvedValue(workspace([work("2026-12-14", "regular"), work("2026-12-19", "later")]));
    const result = await report();
    expect(result.changes).toMatchObject([{ date: "2026-12-19", day: "Sábado", code: null, previousClock: "08:00-12:00" }]);
    expect(result.pending).toMatchObject([{ reason: "Horário sem código. Cadastre em Administração, Turnos e códigos." }]);
  });

  it("uses the payroll code for a clock payroll already has and does not call it new", async () => {
    state.payroll.mockResolvedValue([{ code: 341, markings: "09:00 13:00 15:00 19:24", linkOnly: false }]);
    state.getEscala.mockResolvedValue(workspace([work("2026-12-14", "later")]));
    const result = await report();
    expect(result.changes).toMatchObject([{ code: "0341" }]);
    expect(result.newShifts).toEqual([]);
  });

  it("takes the manual reference date when the planning has no roster and skips people on leave", async () => {
    const override = {
      shiftId: "later",
      effectiveFrom: "2026-12-16",
      effectiveUntil: "2026-12-31",
      catalogCode: 1510,
      markings: ["09:00", "13:00", "15:00", "19:24"],
    };
    state.getEscala.mockResolvedValue(workspace([], { manualShiftOverrides: [override] } as never));
    expect((await report()).changes).toMatchObject([{ date: "2026-12-16", code: "1510" }]);
    state.getEscala.mockResolvedValue(workspace([{ employeeId: "e1", date: "2026-12-16", kind: "ABSENCE" }], { manualShiftOverrides: [override] } as never));
    expect((await report()).changes).toEqual([]);
  });

  it("refuses an outdated revision and another month", async () => {
    state.getEscala.mockResolvedValue({ ...workspace([]), revision: 4 });
    await expect(report()).rejects.toMatchObject({ code: "TURNO_REVISION_CONFLICT" });
    state.getEscala.mockResolvedValue(workspace([]));
    await expect(buildScheduleReport(actor, "2027-01", [{ workspaceId: "w1", revision: 3 }])).rejects.toMatchObject({ code: "TURNO_MONTH_MISMATCH" });
  });

  it("renders both reports, including long lists, as PDF", async () => {
    state.getEscala.mockResolvedValue(workspace([work("2026-12-14", "later")]));
    const result = await report();
    const [row] = result.changes;
    if (!row) throw new Error("Expected a change");
    const long = { ...result, changes: Array.from({ length: 60 }, () => row), pending: [{ ...row, reason: "Confira" }] };
    expect((await PDFDocument.load(await exportScheduleReportPdf(long, "changes"))).getPageCount()).toBeGreaterThan(1);
    expect((await PDFDocument.load(await exportScheduleReportPdf({ ...result, newShifts: [] }, "new-shifts"))).getPageCount()).toBe(1);
  });
});
