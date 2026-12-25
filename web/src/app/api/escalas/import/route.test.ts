import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { readSheet } from "read-excel-file/node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import type { AppSession } from "@/auth";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { addDays, dateRange, dayOfWeek } from "@/lib/escalas/dates";
import { exportEscalaXlsx } from "@/lib/escalas/export/export";
import { ESCALA_IMPORT_TEMPLATE } from "@/lib/escalas/imports/import";
import { emptyMunicipalHolidaySettings } from "@/lib/escalas/holidays/municipal-holiday-settings";
import { scheduleWorkbookDiagnosticsSchema, type ScheduleWorkbookCommand } from "@/lib/escalas/workbook/schedule-workbook-contracts";
import { materializeManualShiftOverrides, withManualShiftOverride } from "@/lib/escalas/shift-catalog/manual-override";
import { escalaInputSchema } from "@/lib/escalas/schema";
import type { EscalaAssignment, EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { validateEscala } from "@/lib/escalas/validation/validation";
import { DELETE, GET, POST } from "./route";

const mocks = vi.hoisted(() => ({
  session: null as AppSession | null,
  rate: vi.fn(),
  grant: vi.fn(),
  workspace: vi.fn(),
  save: vi.fn(),
  catalog: vi.fn(),
  catalogBatch: vi.fn(),
  payrollBatch: vi.fn(),
}));
const workbookDb = vi.hoisted(() => ({
  escalaWorkspace: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  escalaRevision: { findUnique: vi.fn(), create: vi.fn() },
  escalaWorkforce: { findUnique: vi.fn(), updateMany: vi.fn() },
  escalaMunicipalHolidaySettings: { findUnique: vi.fn() },
  auditLog: { create: vi.fn() },
  $executeRaw: vi.fn(),
}));
vi.mock("@/lib/escalas/access/module-session", () => ({ getEscalaModuleSession: vi.fn(async () => null) }));
vi.mock("@/lib/escalas/access/operator-session-store", () => ({ getEscalaScopedModuleSession: vi.fn(async () => null) }));
vi.mock("@/lib/escalas/access/access", async original => {
  const actual = await original<typeof import("@/lib/escalas/access/access")>();
  return {
    ...actual,
    requireEscalaCapability: vi.fn(async (actor: { admin: boolean }, capability: string, branch?: string) => {
      if (
        actor.admin ||
        (branch === "06" && ["import.schedule.xlsx", "workspace.save", "schedule.apply", "shift.manage", "employee.manage"].includes(capability))
      ) {
        return {
          tenantId: "t1",
          branchCode: branch,
          mode: "SCOPED",
          principal: {
            kind: "account",
            id: "u1",
            tenantId: "t1",
            status: "ACTIVE",
            role: actor.admin ? "ADMIN" : "OPERATOR",
            branchGrants: [],
          },
        };
      }
      throw new actual.EscalaError(403, "ESCALA_BRANCH_FORBIDDEN", "Importação restrita ao administrador.");
    }),
    branchPermission: vi.fn(async () => ({ canEdit: true, canPublish: true })),
  };
});
vi.mock("@/auth", () => ({ auth: vi.fn(async () => mocks.session) }));
vi.mock("next/headers", async original => ({
  ...(await original<typeof import("next/headers")>()),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: mocks.rate }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
/** Liga os espiões do cenário às operações do dublê do banco. */
function routeWorkbookDb() {
  const { models } = dbFake;
  models.EscalaWorkspace.first.mockImplementation(workbookDb.escalaWorkspace.findFirst);
  models.EscalaWorkspace.all.mockImplementation(workbookDb.escalaWorkspace.findMany);
  models.EscalaWorkspace.updateAndCount.mockImplementation(workbookDb.escalaWorkspace.updateMany);
  models.EscalaRevision.first.mockImplementation(workbookDb.escalaRevision.findUnique);
  models.EscalaRevision.create.mockImplementation(workbookDb.escalaRevision.create);
  models.EscalaWorkforce.first.mockImplementation(workbookDb.escalaWorkforce.findUnique);
  models.EscalaWorkforce.updateAndCount.mockImplementation(workbookDb.escalaWorkforce.updateMany);
  models.EscalaMunicipalHolidaySettings.first.mockImplementation(workbookDb.escalaMunicipalHolidaySettings.findUnique);
  models.AuditLog.create.mockImplementation(workbookDb.auditLog.create);
  models.EscalaBranchAccess.first.mockImplementation(mocks.grant);
  models.GlobalShiftCatalogEntry.first.mockImplementation(mocks.catalog);
  models.GlobalShiftCatalogEntry.all.mockImplementation(mocks.catalogBatch);
  models.EscalaPayrollShiftReference.all.mockImplementation(mocks.payrollBatch);
  dbFake.execute.mockImplementation(async ({ sql, values }) => (sql.includes("pg_advisory") ? workbookDb.$executeRaw(sql, ...values) : 1));
}
vi.mock("@/lib/escalas/workspace/service", async original => ({
  ...(await original<typeof import("@/lib/escalas/workspace/service")>()),
  getEscala: mocks.workspace,
  saveEscala: mocks.save,
}));
function upload(
  content: BlobPart = ESCALA_IMPORT_TEMPLATE,
  name = "base.csv",
  type = "text/csv",
  fields: Record<string, string> = { branchCode: "2", startDate: "2026-10-26", defaultWeeklyHours: "42" },
) {
  const body = new FormData();
  Object.entries(fields).forEach(([key, value]) => {
    body.set(key, value);
  });
  body.set("file", new File([content], name, { type }));
  return new Request("http://localhost/api/escalas/import", { method: "POST", headers: { origin: "http://localhost" }, body });
}
beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  routeWorkbookDb();
  workbookDb.escalaWorkspace.findMany.mockResolvedValue([]);
  mocks.session = { user: { id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" }, expires: "2099" };
  mocks.rate.mockResolvedValue(null);
  mocks.payrollBatch.mockResolvedValue([]);
  mocks.catalogBatch.mockImplementation(async ({ where: { OR } }: { where: { OR: Record<string, number>[] } }) =>
    (
      await Promise.all(
        OR.map(async geometry => {
          const row = await mocks.catalog({ where: { firstIn_firstOut_secondIn_secondOut: geometry } });
          return row ? { ...row, ...geometry } : null;
        }),
      )
    ).filter(row => row !== null),
  );
});

const absenceFields = {
  purpose: "ABSENCES",
  branchCode: "2",
  startDate: "2026-10-26",
  endDate: "2026-12-06",
  visibleMonth: "2026-11",
  employees: JSON.stringify([{ id: "p1", registration: "0001" }]),
};
const absenceReport =
  "Período,01/11/2026,a,30/11/2026\nEmpresa,Tipo,Cadastro,Nome,Função,Admissão,Afastamento,CID,Situação,Término,Dias\n0001,1,1,Pessoa sintética,Operador,01/01/2020,02/11/2026,MEDICAL-SECRET,MEDICAL-TEXT,2,Férias,04/11/2026,999";

function scheduleUpload(file: BlobPart, command: ScheduleWorkbookCommand) {
  return upload(file, "escala-dezembro.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", {
    purpose: "SCHEDULE_XLSX",
    command: JSON.stringify(command),
  });
}

function scheduleFixture(branchCode = "06"): EscalaWorkspace {
  return {
    id: "workbook-jornada",
    revision: 4,
    status: "DRAFT",
    input: newInput(branchCode, "Loja sintética", "2026-12", 42),
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

function transitionWorkbookFixture(start: string, enabled: boolean, partial = false) {
  const current = scheduleFixture("07"),
    input = current.input,
    standard = input.shifts[0];
  input.policy.calendarMode = "MANUAL";
  input.policy.allowSingleRestDec2026Transition = enabled;
  const days = dateRange(start, addDays(start, 6));
  const person = {
    ...newEmployee(42, standard.id),
    id: "p1",
    registration: "0001",
    name: "Pessoa sintética",
    activeFrom: "2026-12-01",
    scheduleMode: "TIMED" as const,
    sector: "Caixa",
    role: "Operador",
    sex: "M" as const,
  };
  const shorter = {
    id: "transicao-7h",
    name: "07h",
    segments: [
      { kind: "WORK" as const, start: 480, end: 720 },
      { kind: "BREAK" as const, start: 720, end: 780 },
      { kind: "WORK" as const, start: 780, end: 960 },
    ],
  };
  input.shifts.push(shorter);
  input.employees = [{ ...person, shiftIds: [partial ? shorter.id : standard.id] }];
  input.assignments = days.map(
    (date, index): EscalaAssignment =>
      index === 2 || (!partial && index === 3)
        ? { employeeId: person.id, date, kind: "OFF", locked: false }
        : { employeeId: person.id, date, kind: "WORK", shiftId: partial ? shorter.id : standard.id, locked: false },
  );
  const source = structuredClone(current);
  // The rule in the file is informational. This file never grants the exception to the target.
  source.input.policy.allowSingleRestDec2026Transition = true;
  source.input.employees[0].shiftIds = [shorter.id];
  source.input.scheduleWorkbookDates = partial ? days.slice(2, 4) : days;
  source.input.assignments = days.map(
    (date, index): EscalaAssignment =>
      index === 3
        ? { employeeId: person.id, date, kind: "OFF", locked: false }
        : { employeeId: person.id, date, kind: "WORK", shiftId: shorter.id, locked: false },
  );
  return { current, source, days };
}

function holidayRestWorkbookFixture() {
  const current = scheduleFixture("06"),
    holiday = "2026-12-25",
    extraRest = "2026-12-23";
  const input = current.input,
    dates = dateRange("2026-12-20", "2026-12-26");
  input.policy = { ...input.policy, calendarMode: "MANUAL", closedDates: ["2026-12-20", holiday], holidayDates: [holiday], paidHolidayDates: [holiday] };
  input.scheduleWorkbookDates = dates;
  input.employees = [
    {
      ...newEmployee(42),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "UNTIMED",
    },
  ];
  input.assignments = dates.map(
    (date): EscalaAssignment =>
      date === holiday
        ? { employeeId: "p1", date, kind: "HOLIDAY", locked: true, holidayRestApproved: true }
        : { employeeId: "p1", date, kind: date === "2026-12-20" || date === extraRest ? "OFF" : "DUTY", locked: false },
  );
  const source = structuredClone(current);
  source.input.assignments = source.input.assignments.map(({ holidayRestApproved: _approval, ...day }) => day);
  return { current, source, holiday, extraRest };
}

async function useRealWorkbookSave(current: EscalaWorkspace) {
  const createdAt = new Date(current.updatedAt);
  workbookDb.escalaWorkspace.findFirst.mockResolvedValue({
    id: current.id,
    tenantId: "t1",
    branchCode: current.input.branchCode,
    branchName: current.input.branchName,
    startDate: current.input.startDate,
    endDate: current.input.endDate,
    revision: current.revision,
    status: current.status,
    updatedAt: createdAt,
  });
  workbookDb.escalaWorkspace.updateMany.mockResolvedValue(1);
  workbookDb.escalaWorkspace.findMany.mockResolvedValue([]);
  workbookDb.escalaRevision.findUnique.mockResolvedValue({
    input: current.input,
    revision: current.revision,
    status: current.status,
    createdAt,
    approvedPolicyVersionId: null,
  });
  workbookDb.escalaWorkforce.findUnique.mockResolvedValue(null);
  mocks.workspace.mockResolvedValue(current);
  const real = await vi.importActual<typeof import("@/lib/escalas/workspace/service")>("@/lib/escalas/workspace/service");
  mocks.save.mockImplementation(real.saveEscala);
}

// These cases exercise the optional coverage advisories, which production keeps off by default.
// Assigned directly: the per-test vi.unstubAllEnvs() cleanup must not switch it off.
process.env.NEXT_PUBLIC_ESCALAS_COVERAGE_ADVISORIES = "1";

describe("multipart SCHEDULE_XLSX", () => {
  const command = { action: "PREVIEW", workspaceId: "workbook-jornada", expectedRevision: 4 } as const;

  it("aceita a data da mudança e a limpeza dos horários salvos na conferência e as inclui na prova da prévia", async () => {
    const current = scheduleFixture();
    const dates = ["2026-12-14", "2026-12-15", "2026-12-16"];
    current.input.policy.calendarMode = "MANUAL";
    current.input.scheduleWorkbookDates = dates;
    current.input.employees = [
      {
        ...newEmployee(42),
        id: "p1",
        registration: "0001",
        name: "Pessoa da equipe",
        activeFrom: "2026-12-01",
        sector: "Caixa",
        role: "Operador",
        scheduleMode: "UNTIMED",
      },
    ];
    current.input.assignments = dates.map(date => ({ employeeId: "p1", date, kind: "DUTY", locked: false }));
    const source = structuredClone(current);
    source.input.assignments[1] = { ...source.input.assignments[1], kind: "OFF" };
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    await useRealWorkbookSave(current);
    const plain = await POST(scheduleUpload(file, command));
    expect(plain.status, await plain.clone().text()).toBe(200);
    const withChoices = await POST(scheduleUpload(file, { ...command, clockChangeFrom: "2026-12-13", removeSavedClocks: true }));
    expect(withChoices.status, await withChoices.clone().text()).toBe(200);
    const [first, second] = [(await plain.json()).preview, (await withChoices.json()).preview];
    expect(second).toMatchObject({ people: first.people, restChanges: first.restChanges });
    expect(second.previewId).not.toBe(first.previewId);
    const invalid = await POST(scheduleUpload(file, { ...command, clockChangeFrom: "13/12/2026" } as never));
    expect(invalid.status).toBe(400);
  });

  it.each(["rest", "both"] as const)("confere e grava a planilha (%s) de quem foi recontratado, com uma linha por vínculo", async mode => {
    const current = scheduleFixture("07");
    const input = newInput("07", "Loja sintética", "2026-11", 42);
    input.policy = { ...input.policy, calendarMode: "MANUAL", closedDates: [], holidayDates: [] };
    const person = { ...newEmployee(42), registration: "0001", name: "Pessoa sintética", role: "Operador", scheduleMode: "UNTIMED" as const };
    input.employees = [
      { ...person, id: "antigo", sector: "Padaria", activeFrom: "2026-01-01", activeUntil: "2026-11-08" },
      { ...person, id: "novo", sector: "Caixa", activeFrom: "2026-11-16" },
    ];
    input.assignments = input.employees.flatMap(employee =>
      dateRange(input.startDate, input.endDate)
        .filter(date => date >= employee.activeFrom && (!employee.activeUntil || date <= employee.activeUntil))
        .map((date): EscalaAssignment => ({ employeeId: employee.id, date, kind: [5, 6].includes(dayOfWeek(date)) ? "OFF" : "DUTY", locked: false })),
    );
    current.input = input;
    const source = structuredClone(current);
    // Uma troca de folga só na linha do vínculo encerrado precisa cair nele.
    source.input.assignments = source.input.assignments.map(day =>
      day.employeeId === "antigo" && (day.date === "2026-11-04" || day.date === "2026-11-07")
        ? { ...day, kind: day.date === "2026-11-04" ? "OFF" : "DUTY" }
        : day,
    );
    const file = Uint8Array.from(exportEscalaXlsx(source, mode));
    await useRealWorkbookSave(current);
    const review = await POST(scheduleUpload(file, command));
    expect(review.status, await review.clone().text()).toBe(200);
    const { preview } = await review.json();
    expect(preview).toMatchObject({ people: 2, restChanges: 2 });
    expect(preview.identityChanges).toBeUndefined();
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const saved = workbookDb.escalaRevision.create.mock.calls[0][0].data.input as EscalaInput;
    expect(saved.employees.map(employee => [employee.id, employee.sector])).toEqual([
      ["antigo", "Padaria"],
      ["novo", "Caixa"],
    ]);
    expect(saved.assignments.find(day => day.employeeId === "antigo" && day.date === "2026-11-04")?.kind).toBe("OFF");
    expect(saved.assignments.find(day => day.employeeId === "novo" && day.date === "2026-11-18")?.kind).toBe("DUTY");
  });

  it("importa uma mudança da equipe e mantém a realocação da mesma planilha sem cadastrar AF", async () => {
    const current = scheduleFixture();
    const dates = ["2026-12-14", "2026-12-15", "2026-12-16"];
    current.input.policy.calendarMode = "MANUAL";
    current.input.scheduleWorkbookDates = dates;
    current.input.employees = [
      {
        ...newEmployee(42),
        id: "p1",
        registration: "0001",
        name: "Pessoa da equipe",
        activeFrom: "2026-12-01",
        sector: "Caixa",
        role: "Operador",
        scheduleMode: "UNTIMED",
      },
    ];
    current.input.assignments = dates.map(date => ({ employeeId: "p1", date, kind: "DUTY", locked: false }));
    const transfers: EscalaInput["trainingTransfers"] = [
      {
        id: "training-01",
        direction: "INBOUND",
        peerWorkspaceId: "origin-draft",
        peerBranchCode: "18",
        employeeId: "visitor",
        registration: "0002",
        employeeName: "Pessoa em treinamento",
        startDate: dates[0],
        endDate: dates[1],
        days: [
          { date: dates[0], kind: "WORK", clockLabel: "08:00–12:00 / 13:00–17:24", paidMinutes: 504 },
          { date: dates[1], kind: "OFF" },
        ],
      },
    ];
    current.input.trainingTransfers = transfers;
    const source = structuredClone(current);
    source.input.assignments[1] = { ...source.input.assignments[1], kind: "OFF" };
    const original = Buffer.from(exportEscalaXlsx(source, "rest"));
    const grid = await readSheet(original, "Escala");
    const trainingRows = grid.flatMap((row, index) => (row[1] === "0002" ? [{ row, line: index + 1 }] : []));
    expect(trainingRows).toHaveLength(1);
    const { row, line } = trainingRows[0];
    expect(row.slice(5, 8)).toEqual(["T", "F", "FV"]);
    const sheet = "xl/worksheets/sheet1.xml",
      parts = unzipSync(original);
    const trainingCell = new RegExp(`(<c r="F${line}"[^>]*><is><t[^>]*>)T(</t>)`, "u");
    const xml = strFromU8(parts[sheet]);
    expect(xml).toMatch(trainingCell);
    parts[sheet] = strToU8(xml.replace(trainingCell, "$1AF$2"));
    const file = Uint8Array.from(zipSync(parts));
    await useRealWorkbookSave(current);

    const reviewed = await POST(scheduleUpload(file, command));
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    const { preview, absenceRequests } = await reviewed.json();
    expect(absenceRequests ?? preview.absenceRequests ?? []).toEqual([]);
    expect(preview).toMatchObject({
      people: 2,
      restChanges: 1,
      clockChanges: 0,
      markingWarnings: { issues: [{ line, checks: [{ title: "Realocação preservada", dates: [dates[0]] }] }] },
    });
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    expect(workbookDb.escalaWorkforce.updateMany).not.toHaveBeenCalled();

    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace.revision).toBe(current.revision + 1);
    expect(workspace.input.trainingTransfers).toEqual(transfers);
    expect(workspace.input.employees.map((person: { registration: string }) => person.registration)).toEqual(["0001"]);
    expect(workspace.input.assignments).toEqual(source.input.assignments);
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ input: expect.objectContaining({ trainingTransfers: transfers }) }),
      }),
    );
    expect(workbookDb.escalaWorkforce.updateMany).not.toHaveBeenCalled();
  });

  it("confere um XLSX composto só por treinamentos sem criar outra revisão", async () => {
    const current = scheduleFixture(),
      date = "2026-12-14";
    current.input.policy.calendarMode = "MANUAL";
    current.input.scheduleWorkbookDates = [date];
    current.input.trainingTransfers = [
      {
        id: "training-02",
        direction: "INBOUND",
        peerWorkspaceId: "origin-draft",
        peerBranchCode: "18",
        employeeId: "visitor",
        registration: "0002",
        employeeName: "Pessoa em treinamento",
        startDate: date,
        endDate: date,
        days: [{ date, kind: "DUTY" }],
      },
    ];
    const file = Uint8Array.from(exportEscalaXlsx(current, "rest"));
    await useRealWorkbookSave(current);

    const reviewed = await POST(scheduleUpload(file, command));
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    const { preview } = await reviewed.json();
    expect(preview).toMatchObject({ people: 1, preserved: 1, restChanges: 0, clockChanges: 0 });
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace.revision).toBe(current.revision);
    expect(workspace.input.trainingTransfers).toEqual(current.input.trainingTransfers);
    expect(workspace.input.employees).toEqual([]);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])("compara o rodízio de janeiro nas mesmas semanas com AF (mudança real: %s, reduzida legada: %s)", async (genuineChange, legacyReduced) => {
    const current = scheduleFixture("07");
    const input = newInput("07", "Hiper sintético", "2027-01", 42);
    current.input = input;
    input.restRulesVersion = 3;
    input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [], closedDates: [] };
    const shiftId = input.shifts[0].id;
    input.employees = [
      {
        ...newEmployee(42, shiftId),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        activeFrom: "2027-01-01",
        scheduleMode: "TIMED",
        sector: "Caixa",
        role: "Operador",
        sex: "M",
        offMode: "MIXED",
        fixedOffDays: [0],
      },
    ];
    const dateOfAbsence = "2027-01-05";
    input.assignments = dateRange("2027-01-01", "2027-01-31").map((date): EscalaAssignment => {
      const day = { employeeId: "p1", date, locked: false };
      const variable = genuineChange ? date === "2027-01-15" : date === "2027-01-08";
      const thursday = dayOfWeek(date) === 3 && date !== (genuineChange ? "2027-01-14" : "2027-01-07");
      return dayOfWeek(date) === 0 || variable || thursday ? { ...day, kind: "OFF" } : { ...day, kind: "WORK", shiftId };
    });
    const source = structuredClone(current);
    source.input.assignments = source.input.assignments.map(day => {
      if (day.date === dateOfAbsence) return { employeeId: day.employeeId, date: day.date, kind: "ABSENCE", locked: false };
      if (!genuineChange) return day;
      if (day.date === "2027-01-14") return { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false };
      if (day.date === "2027-01-15") return { ...day, kind: "WORK", shiftId };
      return day;
    });
    if (legacyReduced) {
      const reducedShift = { id: "reduced", name: "Jornada reduzida", segments: [{ kind: "WORK" as const, start: 480, end: 720 }] };
      input.shifts.push(reducedShift);
      input.employees.push({
        ...input.employees[0],
        id: "p2",
        registration: "0002",
        shiftIds: [reducedShift.id],
        simulationDailyMinutes: 240,
        planningEnabled: false,
        planningExclusionReason:
          "Jornada principal importada de até 6h, inclusive: fora da geração, sem ampliar horários. Cadastro e registros protegidos permanecem guardados.",
      });
      input.assignments.push(
        ...dateRange("2027-01-01", "2027-01-31").map((date): EscalaAssignment => {
          const day = { employeeId: "p2", date, locked: false };
          return [0, 3].includes(dayOfWeek(date)) ? { ...day, kind: "OFF" } : { ...day, kind: "WORK", shiftId: reducedShift.id };
        }),
      );
      expect(validateEscala(input, { workbookReview: true }).issues).not.toContainEqual(
        expect.objectContaining({
          code: "VARIABLE_REST_PATTERN_FIXED",
        }),
      );
    }
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    const [first, second] = input.shifts[0].segments.filter(segment => segment.kind === "WORK");
    mocks.catalog.mockResolvedValue({ code: 1510, firstIn: first.start, firstOut: first.end, secondIn: second.start, secondOut: second.end, archivedAt: null });
    mocks.workspace.mockResolvedValue(current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, next: EscalaInput) => ({ ...current, revision: revision + 1, input: next }));
    const initial = await POST(scheduleUpload(file, command));
    expect(initial.status, await initial.clone().text()).toBe(200);
    const { absenceRequests } = await initial.json();
    expect(absenceRequests).toMatchObject([{ line: 5, startDate: dateOfAbsence }]);
    const absenceConfirmations = [
      { line: 5, markedStartDate: dateOfAbsence, startDate: dateOfAbsence, returnDate: addDays(dateOfAbsence, 1), reason: "VACATION" as const },
    ];
    const reviewed = await POST(scheduleUpload(file, { ...command, absenceConfirmations }));
    expect(mocks.save).not.toHaveBeenCalled();
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    const { preview } = await reviewed.json();
    const applied = await POST(
      scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false, absenceConfirmations }),
    );
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = (await applied.json()) as { workspace: EscalaWorkspace };
    expect(workspace.input.employees[0]).toMatchObject({ offMode: "MIXED", fixedOffDays: [0] });
    expect(workspace.input.assignments.find(day => day.employeeId === "p1" && day.date === dateOfAbsence)?.kind).toBe("ABSENCE");
    const rests = (value: EscalaInput) => value.assignments.filter(day => day.employeeId === "p1" && day.kind === "OFF");
    // A sheet that moves a rest is imported as is, even when the same two weekdays then repeat.
    const imported = !genuineChange
      ? input
      : {
          ...input,
          assignments: input.assignments.map((day): EscalaAssignment => {
            if (day.date === "2027-01-14") return { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false };
            return day.date === "2027-01-15" ? { ...day, kind: "WORK", shiftId } : day;
          }),
        };
    expect(rests(workspace.input)).toEqual(rests(imported));
    if (legacyReduced) {
      expect(workspace.input.employees.find(person => person.id === "p2")).toEqual(input.employees[1]);
      expect(workspace.input.assignments.filter(day => day.employeeId === "p2")).toEqual(input.assignments.filter(day => day.employeeId === "p2"));
    }
  });

  it("pede para conferir feriados somente quando a mudança alcança um dia da planilha", async () => {
    const { current, source, days } = transitionWorkbookFixture("2026-12-13", true, true);
    const settings = emptyMunicipalHolidaySettings();
    mocks.workspace.mockResolvedValue(current);
    mocks.catalog.mockResolvedValue({ code: 1511, archivedAt: null });
    const bytes = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    settings.ICARAIMA.holidayDates = [days[2]];
    workbookDb.escalaMunicipalHolidaySettings.findUnique.mockResolvedValue({ revision: 1, snapshot: settings });
    const unrelated = await POST(scheduleUpload(bytes, command));
    expect(unrelated.status, await unrelated.clone().text()).toBe(200);
    settings.UMUARAMA.holidayDates = [days[2]];
    const response = await POST(scheduleUpload(bytes, command));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_MUNICIPAL_CALENDAR_CHANGED" } });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("aplica a planilha com três folgas na virada da semana sem alterar o feriado e mantém o aviso na conferência", async () => {
    const current = scheduleFixture("02"),
      input = current.input,
      shiftId = input.shifts[0].id;
    input.restRulesVersion = 3;
    const holiday = "2026-12-25";
    input.policy = { ...input.policy, calendarMode: "MANUAL", closedDates: [holiday], holidayDates: [holiday], paidHolidayDates: [holiday] };
    const dates = dateRange("2026-12-20", "2026-12-31");
    input.scheduleWorkbookDates = dates;
    const person = {
      ...newEmployee(42, shiftId),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      activeFrom: "2026-12-01",
      sector: "Caixa",
      role: "Operador",
      sex: "M" as const,
      scheduleMode: "TIMED" as const,
    };
    input.employees = [person];
    const createAssignments = (off: string[]): EscalaAssignment[] =>
      dates.map(date => ({
        employeeId: person.id,
        date,
        locked: false,
        ...(date === holiday ? { kind: "HOLIDAY" as const } : off.includes(date) ? { kind: "OFF" as const } : { kind: "WORK" as const, shiftId }),
      }));
    input.assignments = createAssignments(["2026-12-20", "2026-12-24", "2026-12-28", "2026-12-30"]);
    const triple = ["2026-12-26", "2026-12-27", "2026-12-28"];
    const source = { ...current, input: { ...input, assignments: createAssignments(["2026-12-20", ...triple]) } };
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    await useRealWorkbookSave(current);
    const [first, second] = input.shifts[0].segments.filter(segment => segment.kind === "WORK");
    mocks.catalog.mockResolvedValue({ code: 1510, firstIn: first.start, firstOut: first.end, secondIn: second.start, secondOut: second.end, archivedAt: null });
    const response = await POST(scheduleUpload(file, command));
    expect(response.status, await response.clone().text()).toBe(200);
    const { preview } = await response.json();
    expect(preview).not.toHaveProperty("restBoundaryWarnings");
    expect(mocks.save).not.toHaveBeenCalled();
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace.validation.issues).toContainEqual(
      expect.objectContaining({
        code: "CONSECUTIVE_REST_WEEK_BOUNDARY",
        severity: "WARNING",
      }),
    );
    const saved = mocks.save.mock.calls[0][3] as EscalaInput;
    expect(saved.assignments.filter(day => triple.includes(day.date)).map(day => day.kind)).toEqual(["OFF", "OFF", "OFF"]);
    expect(saved.assignments.find(day => day.date === holiday)?.kind).toBe("HOLIDAY");
  });

  it("prioriza o horário explícito de uma planilha antiga e exige a prévia correspondente antes de aplicar", async () => {
    const current = scheduleFixture("02"),
      date = "2026-12-18",
      [shift] = current.input.shifts;
    const marks = ["08:00", "12:00", "13:00", "17:24"] as const;
    const nextMarks = ["09:00", "13:00", "14:00", "18:24"] as const;
    current.input.employees = [
      withManualShiftOverride(
        { ...newEmployee(42, shift.id), id: "p1", registration: "0001", name: "Pessoa sintética", sector: "Caixa", role: "Operador", activeFrom: date },
        {
          catalogCode: 1510,
          shiftId: shift.id,
          markings: marks,
          effectiveFrom: date,
          effectiveUntil: date,
        },
      ),
    ];
    current.input.assignments = [{ employeeId: "p1", date, kind: "WORK", shiftId: shift.id, locked: false }];
    const source = structuredClone(current);
    source.input.scheduleWorkbookDates = [date];
    const entries = unzipSync(exportEscalaXlsx(source, "both")),
      grid = "xl/worksheets/sheet1.xml";
    entries[grid] = strToU8(
      strFromU8(entries[grid])
        .replace(" | Formato Escalas 2", "")
        .replace(/<c r="[A-Z]+5"[^>]*><is><t[^>]*>ESCALAS_CLOCK_V1:[^<]+<\/t><\/is><\/c>/u, "")
        .replace(/(<c r="E5"[^>]*><is><t[^>]*>)[^<]*(<\/t>)/u, (_, before, after) => `${before}09:00-13:00 / 14:00-18:24${after}`),
    );
    const file = zipSync(entries);
    await useRealWorkbookSave(current);
    mocks.catalog.mockResolvedValue({ code: 1511, firstIn: 540, firstOut: 780, secondIn: 840, secondOut: 1104, archivedAt: null });

    const review = await POST(scheduleUpload(file, command));
    expect(review.status, await review.clone().text()).toBe(200);
    const { preview } = await review.json();
    expect(preview).toMatchObject({ clockChanges: 1, restChanges: 0 });
    expect(preview.manualClockChoices ?? []).toEqual([]);
    const apply = { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false } as const;
    const stale = await POST(scheduleUpload(file, { ...apply, previewId: "0".repeat(64) }));
    expect(stale.status).toBe(409);
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    const applied = await POST(scheduleUpload(file, apply));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace.input.employees[0].manualShiftOverrides).toEqual([expect.objectContaining({ catalogCode: 1511, markings: nextMarks })]);
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it("prioriza as marcações explícitas da planilha sem somar folgas antigas e mantém regras e bloqueios", async () => {
    const current = scheduleFixture("18"),
      input = current.input,
      [shift] = input.shifts;
    const dates = dateRange("2026-12-13", "2026-12-31"),
      holiday = "2026-12-25";
    input.restRulesVersion = 3;
    input.policy = {
      ...input.policy,
      calendarMode: "MANUAL",
      closedDates: [holiday],
      holidayDates: [holiday],
      paidHolidayDates: [holiday],
      allowSingleRestDec2026Transition: true,
    };
    const person = {
      ...newEmployee(42, shift.id),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      sector: "Caixa",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "TIMED" as const,
    };
    input.employees = [
      withManualShiftOverride(person, {
        catalogCode: 1510,
        shiftId: shift.id,
        markings: ["08:00", "12:00", "13:00", "17:24"],
        effectiveFrom: dates[0],
        effectiveUntil: dates.at(-1) ?? dates[0],
      }),
    ];
    const assignments = (off: string[]): EscalaAssignment[] =>
      dates.map(date => ({
        employeeId: person.id,
        date,
        ...(date === holiday
          ? { kind: "HOLIDAY" as const, locked: true }
          : off.includes(date)
            ? { kind: "OFF" as const, locked: false }
            : { kind: "WORK" as const, shiftId: shift.id, locked: false }),
      }));
    input.assignments = assignments(["2026-12-16", "2026-12-19", "2026-12-21", "2026-12-22", "2026-12-27"]);
    const source = structuredClone(current);
    source.input.scheduleWorkbookDates = dates;
    source.input.assignments = assignments(["2026-12-13", "2026-12-19", "2026-12-20", "2026-12-26", "2026-12-27"]);
    const parts = unzipSync(exportEscalaXlsx(source, "rest")),
      grid = "xl/worksheets/sheet1.xml";
    // The file retains its modern header but lacks provenance, as when saved by another spreadsheet editor.
    parts[grid] = strToU8(
      strFromU8(parts[grid])
        .replace(/<c r="[A-Z]+5"[^>]*><is><t[^>]*>ESCALAS_CLOCK_V1:[^<]+<\/t><\/is><\/c>/u, "")
        .replace(/(<c r="E5"[^>]*><is><t[^>]*>)[^<]*(<\/t>)/u, (_, before, after) => `${before}07:00-11:00 / 13:00-17:24${after}`),
    );
    const file = zipSync(parts),
      original = structuredClone(input);
    await useRealWorkbookSave(current);
    mocks.catalog.mockImplementation(async ({ where }: { where: { code?: number; firstIn_firstOut_secondIn_secondOut?: { firstIn: number } } }) =>
      where.code === 1510 || where.firstIn_firstOut_secondIn_secondOut?.firstIn === 480
        ? { code: 1510, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044, archivedAt: null }
        : { code: 1511, firstIn: 420, firstOut: 660, secondIn: 780, secondOut: 1044, archivedAt: null },
    );

    const reviewed = await POST(scheduleUpload(file, command));
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    const { preview } = await reviewed.json();
    expect(preview.manualClockChoices ?? []).toEqual([]);
    expect(preview).toMatchObject({ clockChanges: 13, restChanges: 6 });
    expect(input).toEqual(original);
    expect(mocks.save).not.toHaveBeenCalled();
    const invalidParts = unzipSync(file);
    const extraRest = /(<c r="G5"[^>]*><is><t[^>]*>)T(\d+|[89]h)?(<\/t>)/u;
    expect(strFromU8(invalidParts[grid])).toMatch(extraRest);
    invalidParts[grid] = strToU8(strFromU8(invalidParts[grid]).replace(extraRest, "$1F$3"));
    const invalid = await POST(scheduleUpload(zipSync(invalidParts), command));
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({ error: { code: "ESCALA_WORKBOOK_CONFLICT" } });
    const locked = structuredClone(current);
    const protectedDay = locked.input.assignments.find(day => day.date === "2026-12-16");
    if (!protectedDay) throw new Error("Fixture missing locked day");
    protectedDay.locked = true;
    mocks.workspace.mockResolvedValueOnce(locked);
    const blocked = await POST(scheduleUpload(file, command));
    expect(blocked.status).toBe(422);
    expect(protectedDay).toMatchObject({ kind: "OFF", locked: true });
    expect(mocks.save).not.toHaveBeenCalled();
    const apply = { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false } as const;
    const stale = await POST(scheduleUpload(file, { ...apply, previewId: "0".repeat(64) }));
    expect(stale.status).toBe(409);
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();

    const applied = await POST(scheduleUpload(file, apply));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = (await applied.json()) as { workspace: EscalaWorkspace };
    const saved = workspace.input.assignments;
    const kinds = (from: string, until: string, kind: EscalaAssignment["kind"]) =>
      saved.filter(day => day.date >= from && day.date <= until && day.kind === kind).length;
    expect([kinds("2026-12-13", "2026-12-19", "WORK"), kinds("2026-12-13", "2026-12-19", "OFF")]).toEqual([5, 2]);
    expect([kinds("2026-12-20", "2026-12-26", "WORK"), kinds("2026-12-20", "2026-12-26", "OFF")]).toEqual([4, 2]);
    expect(saved.find(day => day.date === holiday)).toEqual(original.assignments.find(day => day.date === holiday));
    expect(workspace.input.employees[0].manualShiftOverrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          catalogCode: 1511,
          markings: ["07:00", "11:00", "13:00", "17:24"],
          effectiveFrom: "2026-12-14",
          effectiveUntil: "2026-12-31",
        }),
      ]),
    );
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it.each([false, true])("aceita uma folga na semana de transição integral ou com dias preservados (importação parcial: %s)", async partial => {
    const { current, source, days } = transitionWorkbookFixture("2026-12-13", true, partial);
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    mocks.catalog.mockResolvedValue({ code: 1511, archivedAt: null });
    mocks.workspace.mockResolvedValue(current);
    const response = await POST(scheduleUpload(file, command));
    expect(response.status, await response.clone().text()).toBe(200);
    const { preview } = await response.json();
    expect(preview.fixed).toEqual([]);
    expect(preview).not.toHaveProperty("singleRestTransition");
    expect(mocks.save).not.toHaveBeenCalled();
    const original = structuredClone(current.input);
    mocks.save.mockResolvedValue({ ...current, revision: 5 });
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const next = mocks.save.mock.calls[0][3] as EscalaInput;
    expect(next.policy.allowSingleRestDec2026Transition).toBe(true);
    expect(next.assignments.filter(day => days.includes(day.date) && day.kind === "WORK")).toHaveLength(6);
    expect(next.assignments.find(day => day.date === days[3])?.kind).toBe("OFF");
    expect(next.employees[0].fixedOffDays).toEqual([]);
    expect(current.input).toEqual(original);
  });

  it("confere e grava 6 × 8h24 como rascunho, sem bloquear a publicação quando a exceção está ativa", async () => {
    const { current, source, days } = transitionWorkbookFixture("2026-12-13", true);
    const standard = current.input.shifts[0];
    Object.assign(current.input.employees[0], { offMode: "FIXED", fixedOffDays: [1, 2] });
    source.input.employees[0].shiftIds = [standard.id];
    source.input.assignments = source.input.assignments.map(day => (day.kind === "WORK" ? { ...day, shiftId: standard.id } : day));
    await useRealWorkbookSave(current);
    mocks.catalog.mockResolvedValue({ code: 1510, firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044, archivedAt: null });
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    const reviewed = await POST(scheduleUpload(file, command));
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    const { preview } = await reviewed.json();
    expect(preview).not.toHaveProperty("publicationIssues");
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace).toMatchObject({
      status: "DRAFT",
      validation: {
        valid: true,
        readyToPublish: true,
        issues: expect.arrayContaining([
          expect.objectContaining({ code: "DECEMBER_TRANSITION_EXTRA_HOURS", severity: "WARNING", actualMinutes: 3024, referenceMinutes: 2520 }),
        ]),
      },
    });
    expect(workspace.input.assignments.filter((day: EscalaAssignment) => days.includes(day.date) && day.kind === "WORK")).toHaveLength(6);
    expect(workspace.input.defaultWeeklyHours).toBe(42);
    expect(workspace.input.employees[0]).toMatchObject({ offMode: "FIXED", fixedOffDays: [1, 2] });
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it("confere e grava seis marcações ENC na transição sem criar horários", async () => {
    const { current, source, days } = transitionWorkbookFixture("2026-12-13", true);
    for (const { input } of [current, source]) {
      Object.assign(input.employees[0], { scheduleMode: "UNTIMED", shiftIds: [] });
      input.assignments = input.assignments.map(({ shiftId: _shiftId, ...day }) => (day.kind === "WORK" ? { ...day, kind: "DUTY" } : day));
    }
    await useRealWorkbookSave(current);
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    const checked = await POST(scheduleUpload(file, command));
    expect(checked.status, await checked.clone().text()).toBe(200);
    const { preview } = await checked.json();
    expect(preview.newShifts).toEqual([]);
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    const duty = workspace.input.assignments.filter((day: EscalaAssignment) => days.includes(day.date) && day.kind === "DUTY");
    expect(duty).toHaveLength(6);
    expect(duty.every((day: EscalaAssignment) => day.shiftId === undefined)).toBe(true);
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it("confronta a semana partida com a publicação vizinha e invalida uma prévia antiga", async () => {
    const current = scheduleFixture("06");
    const input = newInput("06", "Loja sintética", "2027-06", 42);
    current.input = input;
    const person = {
      ...newEmployee(42),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      activeFrom: "2020-01-01",
      scheduleMode: "UNTIMED" as const,
      sector: "Caixa",
      role: "Encarregado",
    };
    input.employees = [person];
    input.policy.calendarMode = "MANUAL";
    const dates = dateRange("2027-06-01", "2027-06-05");
    input.scheduleWorkbookDates = dates;
    input.assignments = dates.map((date, index) => ({ employeeId: person.id, date, kind: index === 1 ? "OFF" : "DUTY" }));
    const prior = newInput("06", "Loja sintética", "2027-05", 42);
    prior.employees = [person];
    prior.assignments = [
      { employeeId: person.id, date: "2027-05-30", kind: "OFF" },
      { employeeId: person.id, date: "2027-05-31", kind: "DUTY" },
    ];
    workbookDb.escalaWorkspace.findMany.mockResolvedValue([{ revisions: [{ input: prior }] }]);
    mocks.workspace.mockResolvedValue(current);
    const valid = Uint8Array.from(exportEscalaXlsx(current, "rest"));
    const previewResponse = await POST(scheduleUpload(valid, command));
    expect(previewResponse.status, await previewResponse.clone().text()).toBe(200);
    const { preview } = await previewResponse.json();
    const changed = structuredClone(current);
    changed.input.assignments[2].kind = "OFF";
    const response = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(changed, "rest")), command));
    expect(response.status, await response.clone().text()).toBe(422);
    const { error } = await response.json();
    expect(error.details.issues[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Distribuição da semana 5×2",
          source: "HISTORY",
          message: expect.stringContaining("30/05/2027 a 05/06/2027"),
        }),
      ]),
    );
    workbookDb.escalaWorkspace.findMany.mockResolvedValue([]);
    const stale = await POST(scheduleUpload(valid, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(stale.status, await stale.clone().text()).toBe(409);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it.each([
    ["2026-12-13", false],
    ["2026-12-20", true],
  ] as const)("recusa uma folga fora da exceção de 13 a 19/12 (%s, opção %s)", async (start, enabled) => {
    const { current, source } = transitionWorkbookFixture(start, enabled);
    mocks.catalog.mockResolvedValue({ code: 1511, archivedAt: null });
    mocks.workspace.mockResolvedValue(current);
    const response = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "rest")), command));
    expect(response.status, await response.clone().text()).toBe(422);
    const { error } = await response.json();
    expect(error.code).toBe("ESCALA_WORKBOOK_CONFLICT");
    expect(error.details.issues[0].checks).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Distribuição da semana 5×2" })]));
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("não perde mínimo de cobertura confirmado na transição de uma folga", async () => {
    const { current, source, days } = transitionWorkbookFixture("2026-12-13", true, true);
    current.input.demands = [{ id: "minimo", date: days[3], sector: "Caixa", start: 500, end: 520, minimum: 1, estimated: false }];
    mocks.catalog.mockResolvedValue({ code: 1511, archivedAt: null });
    mocks.workspace.mockResolvedValue(current);
    const response = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "rest")), command));
    expect(response.status, await response.clone().text()).toBe(422);
    const { error } = await response.json();
    expect(error.details.general).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("mínimo 1") })]));
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("continua aceitando duas folgas e não aceita sete dias mesmo quando seis estão fora do arquivo", async () => {
    const normal = transitionWorkbookFixture("2026-12-13", true);
    normal.current.input.scheduleWorkbookDates = normal.days;
    mocks.catalog.mockResolvedValue({ code: 1511, archivedAt: null });
    mocks.workspace.mockResolvedValue(normal.current);
    const preview = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(normal.current, "rest")), command));
    expect(preview.status, await preview.clone().text()).toBe(200);
    expect((await preview.json()).preview).toMatchObject({ restChanges: 0 });

    const { current, source, days } = transitionWorkbookFixture("2026-12-13", true, true);
    source.input.scheduleWorkbookDates = [days[2]];
    mocks.workspace.mockResolvedValue(current);
    const response = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "rest")), command));
    expect(response.status, await response.clone().text()).toBe(422);
    const { error } = await response.json();
    expect(error.details.issues[0].checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Distribuição da semana 5×2",
          message: expect.stringContaining("fora da planilha"),
        }),
      ]),
    );
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("recusa ampliar o recorte quando a Base Global registra afastamento num dia histórico com trabalho", async () => {
    const current = scheduleFixture("07");
    const shiftId = current.input.shifts[0].id,
      date = "2026-12-17";
    const employee = {
      ...newEmployee(42, shiftId),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      activeFrom: "2026-12-01",
      scheduleMode: "TIMED" as const,
      sector: "Caixa",
    };
    current.input.employees = [employee];
    current.input.scheduleWorkbookDates = ["2026-12-16"];
    current.input.assignments = [{ employeeId: "p1", date, kind: "WORK", shiftId, locked: false }];
    current.workforce = { needsSync: false };
    mocks.workspace.mockResolvedValue(current);
    workbookDb.escalaWorkforce.findUnique.mockResolvedValue({
      revision: 2,
      snapshot: {
        version: 1,
        people: [{ branchCode: "07", employee, dismissedFrom: null }],
        catalogs: [{ branchCode: "07", shifts: current.input.shifts }],
        absences: [{ registration: employee.registration, startDate: date, endDate: date, source: "MANUAL" }],
      },
    });
    const source: EscalaWorkspace = { ...current, input: { ...current.input, scheduleWorkbookDates: ["2026-12-16", date] } };
    const response = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "rest")), command));
    expect(response.status, await response.clone().text()).toBe(409);
    expect((await response.json()).error).toMatchObject({
      code: "ESCALA_WORKBOOK_ABSENCE_SCOPE",
      message: expect.stringContaining("17/12/2026"),
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("confere AF novo, avisa sobre divergência e pessoa fora do arquivo, e só lança ao aplicar a prévia exata", async () => {
    const current = scheduleFixture(),
      first = "2026-12-14",
      second = "2026-12-15",
      returnDate = "2026-12-16";
    const dates = [first, second, returnDate];
    current.input.scheduleWorkbookDates = dates;
    current.input.policy.calendarMode = "MANUAL";
    current.input.employees = ["Pessoa A", "Pessoa B", "Pessoa C"].map((name, index) => ({
      ...newEmployee(42),
      id: `p${index + 1}`,
      registration: `000${index + 1}`,
      name,
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "UNTIMED",
    }));
    const saved = (employeeId: string, date: string): EscalaAssignment => ({
      employeeId,
      date,
      kind: employeeId === "p2" && date === second ? "ABSENCE" : "DUTY",
      locked: false,
    });
    current.input.assignments = current.input.employees.flatMap(person => dates.map(date => saved(person.id, date)));
    const source = structuredClone(current);
    source.input.employees = source.input.employees.slice(0, 2);
    source.input.assignments = source.input.assignments
      .filter(day => day.employeeId !== "p3")
      .map(day => ({
        ...day,
        kind: day.employeeId === "p1" && day.date !== returnDate ? "ABSENCE" : "DUTY",
      }));
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    await useRealWorkbookSave(current);

    const firstPreview = await POST(scheduleUpload(file, command));
    expect(firstPreview.status, await firstPreview.clone().text()).toBe(200);
    const waiting = await firstPreview.json();
    expect(waiting).toMatchObject({
      absenceRequests: [{ line: 5, registration: "0001", startDate: first, lastMarkedDate: second }],
      absenceWarnings: { issues: [{ line: 6, checks: [{ dates: [second] }] }] },
      missingPeopleWarnings: { general: [{ title: "0003 - Pessoa C" }] },
    });
    expect(waiting.preview).toBeUndefined();
    const beforeConfirmation = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: "0".repeat(64), confirmNewShifts: false }));
    expect(beforeConfirmation.status).toBe(422);

    const details = [{ line: 5, markedStartDate: first, startDate: first, returnDate, reason: "VACATION" as const }];
    const reviewed = await POST(scheduleUpload(file, { ...command, absenceConfirmations: details }));
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    const { preview } = await reviewed.json();
    expect(preview).toHaveProperty("absenceWarnings");
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();

    const apply = { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false } as const;
    const changed = await POST(scheduleUpload(file, { ...apply, absenceConfirmations: [{ ...details[0], reason: "ABSENCE" }] }));
    expect(changed.status).toBe(409);
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();

    const applied = await POST(scheduleUpload(file, { ...apply, absenceConfirmations: details }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace.input.assignments).toEqual(
      expect.arrayContaining([
        ...[first, second].map(date =>
          expect.objectContaining({ employeeId: "p1", date, kind: "ABSENCE", absenceSource: "MANUAL", absenceReason: "VACATION" }),
        ),
        saved("p1", returnDate),
        saved("p2", second),
        ...dates.map(date => saved("p3", date)),
      ]),
    );
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it.each([
    { stage: "leitura", registration: "", message: "Matrícula" },
    { stage: "planejamento", registration: "9999", message: "Matrícula fora da equipe ativa" },
    { stage: "regras da escala", registration: "0002", message: undefined },
  ])("mostra os bloqueios do XLSX antes de pedir novo afastamento ($stage)", async ({ registration, message }) => {
    const current = scheduleFixture("08");
    const input = newInput("08", "Loja sintética", "2027-02", 42);
    current.input = input;
    input.policy = { ...input.policy, calendarMode: "MANUAL", holidayDates: [], closedDates: [] };
    const [shift] = input.shifts;
    input.employees = [1, 2].map(index => ({
      ...newEmployee(42, shift.id),
      id: `p${index}`,
      registration: `000${index}`,
      name: `Pessoa sintética ${index}`,
      sector: "Caixa",
      role: "Operador",
      activeFrom: input.startDate,
      scheduleMode: "TIMED",
      offMode: "FIXED",
      fixedOffDays: [0, 3],
    }));
    const days = dateRange(input.startDate, input.endDate);
    input.assignments = input.employees.flatMap(person =>
      days.map((date): EscalaAssignment => {
        const item = { employeeId: person.id, date, locked: false };
        return [0, 3].includes(dayOfWeek(date)) ? { ...item, kind: "OFF" } : { ...item, kind: "WORK", shiftId: shift.id };
      }),
    );
    const source = structuredClone(current);
    const targetDate = "2027-02-09",
      falseRest = "2027-02-10",
      realRest = "2027-02-17";
    source.input.assignments = source.input.assignments.map(day => {
      if (day.employeeId !== "p1") return day;
      if (day.date === targetDate) return { employeeId: day.employeeId, date: day.date, kind: "ABSENCE", locked: false };
      if (day.date === falseRest || day.date === realRest) return { employeeId: day.employeeId, date: day.date, kind: "OFF", locked: false };
      return day;
    });
    const files = unzipSync(exportEscalaXlsx(source, "rest")),
      grid = "xl/worksheets/sheet1.xml";
    const xml = strFromU8(files[grid]);
    const broken = xml.replace(/(<c r="B6"[^>]*><is><t[^>]*>)0002(<\/t>)/u, (_, start, end) => start + registration + end);
    if (message) expect(broken).not.toBe(xml);
    files[grid] = strToU8(broken);
    const [first, second] = shift.segments.filter(segment => segment.kind === "WORK");
    mocks.catalog.mockResolvedValue({ code: 1510, firstIn: first.start, firstOut: first.end, secondIn: second.start, secondOut: second.end, archivedAt: null });
    mocks.workspace.mockResolvedValue(current);
    const response = await POST(scheduleUpload(Uint8Array.from(zipSync(files)), command));
    expect(response.status, await response.clone().text()).toBe(422);
    const blocked = await response.json();
    const details = scheduleWorkbookDiagnosticsSchema.parse(blocked.error.details);
    expect(blocked.absenceRequests).toBeUndefined();
    expect(details.general ?? []).toEqual([]);
    if (message) expect(details.issues).toContainEqual(expect.objectContaining({ line: 6, message: expect.stringContaining(message) }));
    else expect(blocked.error.code).toBe("ESCALA_WORKBOOK_CONFLICT");
    const detailsText = JSON.stringify(details);
    expect(detailsText).toContain("14/02/2027 a 20/02/2027");
    expect(detailsText).not.toContain("07/02/2027 a 13/02/2027");
    const corrected = structuredClone(current);
    corrected.input.assignments = corrected.input.assignments.map(day =>
      day.employeeId === "p1" && day.date === targetDate ? { employeeId: "p1", date: targetDate, kind: "ABSENCE" } : day,
    );
    const review = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(corrected, "rest")), command));
    expect(review.status, await review.clone().text()).toBe(200);
    expect((await review.json()).absenceRequests).toEqual([
      expect.objectContaining({
        line: 5,
        startDate: targetDate,
        lastMarkedDate: targetDate,
      }),
    ]);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(workbookDb.escalaWorkforce.updateMany).not.toHaveBeenCalled();
  });

  it("reaproveita o AF da Base Global fora do recorte antigo sem exigir confirmação nem cadastrar de novo", async () => {
    const current = scheduleFixture("06"),
      prior = "2026-12-14",
      covered = "2026-12-15";
    const employee = {
      ...newEmployee(42),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "UNTIMED" as const,
    };
    current.input.scheduleWorkbookDates = [prior];
    current.input.policy.calendarMode = "MANUAL";
    current.input.employees = [employee];
    current.input.assignments = [{ employeeId: employee.id, date: prior, kind: "DUTY", locked: false }];
    current.workforce = { needsSync: false };
    const source = structuredClone(current);
    source.input.scheduleWorkbookDates = [prior, covered];
    source.input.assignments.push({ employeeId: employee.id, date: covered, kind: "ABSENCE" });
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    await useRealWorkbookSave(current);
    const workspace = {
      id: current.id,
      tenantId: "t1",
      branchCode: "06",
      branchName: current.input.branchName,
      startDate: current.input.startDate,
      endDate: current.input.endDate,
      revision: current.revision,
      status: current.status,
      updatedAt: new Date(current.updatedAt),
      workforceState: { baseRevision: 6, managedAbsenceKeys: [], managedEmploymentEnds: [] },
    };
    workbookDb.escalaWorkspace.findFirst.mockResolvedValue(workspace);
    const snapshot = {
      version: 1,
      people: [{ branchCode: "06", employee, dismissedFrom: null }],
      catalogs: [{ branchCode: "06", shifts: current.input.shifts }],
      absences: [{ registration: "0001", startDate: covered, endDate: null, source: "FPHI105", reason: "MEDICAL_CERTIFICATE" }],
    };
    workbookDb.escalaWorkforce.findUnique.mockResolvedValue({ revision: 6, snapshot });
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };

    const protectedDraft = structuredClone(current);
    protectedDraft.input.assignments.push({ employeeId: employee.id, date: covered, kind: "DUTY", locked: true });
    mocks.workspace.mockResolvedValue(protectedDraft);
    const protectedResponse = await POST(scheduleUpload(file, command));
    expect(protectedResponse.status, await protectedResponse.clone().text()).toBe(409);
    expect((await protectedResponse.json()).error.code).toBe("ESCALA_ABSENCE_CONFLICT");
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    mocks.workspace.mockResolvedValue(current);

    const response = await POST(scheduleUpload(file, command));
    expect(response.status, await response.clone().text()).toBe(200);
    const { preview, absenceRequests } = await response.json();
    expect(absenceRequests).toBeUndefined();
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    const apply = { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false } as const;

    const mixed = structuredClone(source);
    mixed.input.assignments[0] = { employeeId: "p1", date: prior, kind: "ABSENCE" };
    const mixedFile = Uint8Array.from(exportEscalaXlsx(mixed, "rest"));
    const review = await POST(scheduleUpload(mixedFile, command));
    expect(review.status, await review.clone().text()).toBe(200);
    expect((await review.json()).absenceRequests).toEqual([
      expect.objectContaining({
        line: 5,
        startDate: prior,
        lastMarkedDate: prior,
      }),
    ]);
    const confirmation = { line: 5, markedStartDate: prior, startDate: prior, returnDate: covered, reason: "VACATION" as const };
    const overlap = await POST(scheduleUpload(mixedFile, { ...command, absenceConfirmations: [{ ...confirmation, returnDate: addDays(covered, 1) }] }));
    expect(overlap.status, await overlap.clone().text()).toBe(409);
    expect((await overlap.json()).error.code).toBe("ESCALA_WORKFORCE_CONFLICTING_ABSENCE");
    const reviewed = await POST(scheduleUpload(mixedFile, { ...command, absenceConfirmations: [confirmation] }));
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    expect((await reviewed.json()).preview).toBeDefined();
    expect(workbookDb.escalaWorkforce.updateMany).not.toHaveBeenCalled();

    workbookDb.escalaWorkforce.findUnique.mockResolvedValue({ revision: 7, snapshot });
    const stale = await POST(scheduleUpload(file, apply));
    expect(stale.status, await stale.clone().text()).toBe(409);
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    workbookDb.escalaWorkforce.findUnique.mockResolvedValue({ revision: 6, snapshot });

    const applied = await POST(scheduleUpload(file, apply));
    expect(applied.status, await applied.clone().text()).toBe(200);
    expect((await applied.json()).workspace.input.assignments).toEqual([
      current.input.assignments[0],
      { employeeId: "p1", date: covered, kind: "ABSENCE", absenceReason: "MEDICAL_CERTIFICATE" },
    ]);
    expect(workbookDb.escalaWorkspace.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workforceState: { baseRevision: 6, managedAbsenceKeys: [["p1", covered]], managedEmploymentEnds: [] },
        }),
      }),
    );
    expect(workbookDb.escalaWorkforce.updateMany).not.toHaveBeenCalled();
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it("lança AF sobre horário manual do mês e presença sem marca; com um dia fixado, aponta a linha e importa só as outras", async () => {
    const current = scheduleFixture("06"),
      dates = ["2027-01-04", "2027-01-05"];
    current.input = newInput("06", "Loja sintética", "2027-01", 42);
    const [shift] = current.input.shifts;
    const person = (index: number) => ({
      ...newEmployee(42, shift.id),
      id: `p${index}`,
      registration: `000${index}`,
      name: `Pessoa sintética ${index}`,
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-12-01",
      ...(index === 2 ? { scheduleMode: "UNTIMED" as const, shiftIds: [] } : { scheduleMode: "TIMED" as const }),
    });
    current.input.scheduleWorkbookDates = dates;
    current.input.policy.calendarMode = "MANUAL";
    current.input.employees = [
      withManualShiftOverride(person(1), {
        catalogCode: 1500,
        shiftId: "catalog-1500",
        markings: ["08:00", "12:00", "13:00", "17:24"],
        effectiveFrom: "2027-01-01",
        effectiveUntil: "2027-01-31",
        continues: true,
      }),
      person(2),
    ];
    // p2 é o caso "sem horário fixo": presença gravada sem marca de fixação.
    current.input.assignments = dates.flatMap((date): EscalaAssignment[] => [
      { employeeId: "p1", date, kind: "WORK", shiftId: "catalog-1500", locked: false },
      { employeeId: "p2", date, kind: "DUTY" },
    ]);
    current.input = materializeManualShiftOverrides(current.input);
    current.workforce = { needsSync: false };
    const source = structuredClone(current);
    source.input.assignments = source.input.assignments.map(day => ({ employeeId: day.employeeId, date: day.date, kind: "ABSENCE" }));
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    await useRealWorkbookSave(current);
    workbookDb.escalaWorkspace.findFirst.mockResolvedValue({
      id: current.id,
      tenantId: "t1",
      branchCode: "06",
      branchName: current.input.branchName,
      startDate: current.input.startDate,
      endDate: current.input.endDate,
      revision: current.revision,
      status: current.status,
      updatedAt: new Date(current.updatedAt),
      workforceState: { baseRevision: 6, managedAbsenceKeys: [], managedEmploymentEnds: [] },
    });
    workbookDb.escalaWorkforce.findUnique.mockResolvedValue({
      revision: 6,
      snapshot: {
        version: 1,
        people: [person(1), person(2)].map(employee => ({ branchCode: "06", employee, dismissedFrom: null })),
        catalogs: [{ branchCode: "06", shifts: current.input.shifts }],
        absences: [],
      },
    });
    workbookDb.escalaWorkforce.updateMany.mockResolvedValue(1);
    const rows = [5, 6].map(line => ({ line, markedStartDate: dates[0], startDate: dates[0], returnDate: "2027-01-06", reason: "VACATION" as const }));
    const request = { ...command, absenceConfirmations: rows };

    const clean = await POST(scheduleUpload(file, request));
    expect(clean.status, await clean.clone().text()).toBe(200);
    expect((await clean.json()).preview).toBeDefined();

    const locked = structuredClone(current);
    locked.input.assignments = locked.input.assignments.map(day => (day.employeeId === "p2" && day.date === dates[0] ? { ...day, locked: true } : day));
    mocks.workspace.mockResolvedValue(locked);
    const blocked = await POST(scheduleUpload(file, request));
    expect(blocked.status, await blocked.clone().text()).toBe(409);
    const { error } = await blocked.json();
    expect(error).toMatchObject({ code: "ESCALA_ABSENCE_CONFLICT", message: expect.stringContaining("Matrícula 0002, 04/01/2027") });
    expect(scheduleWorkbookDiagnosticsSchema.parse(error.details).issues).toMatchObject([{ line: 6, source: "DRAFT" }]);

    const partial = { ...request, allowPartial: true };
    const reviewed = await POST(scheduleUpload(file, partial));
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    const { preview } = await reviewed.json();
    expect(preview.ignoredRows.issues).toMatchObject([{ line: 6 }]);
    const applied = await POST(scheduleUpload(file, { ...partial, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = (await applied.json()) as { workspace: EscalaWorkspace };
    expect(workspace.input.assignments.filter(day => day.employeeId === "p1").map(day => day.kind)).toEqual(["ABSENCE", "ABSENCE"]);
    expect(workspace.input.assignments.filter(day => day.employeeId === "p2")).toEqual(locked.input.assignments.filter(day => day.employeeId === "p2"));
    expect(workspace.input.employees[0].manualShiftOverrides).toEqual(current.input.employees[0].manualShiftOverrides);
  });

  it("grava AF sem retorno da filial vinculada na Base Global e no rascunho pela aplicação autenticada", async () => {
    const current = scheduleFixture("06"),
      dates = ["2026-12-14", "2026-12-15"];
    const employee = {
      ...newEmployee(42),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "UNTIMED" as const,
    };
    current.input.scheduleWorkbookDates = dates;
    current.input.policy.calendarMode = "MANUAL";
    current.input.employees = [employee];
    current.input.assignments = dates.map(date => ({ employeeId: employee.id, date, kind: "DUTY", locked: false }));
    current.workforce = { needsSync: false };
    const source = structuredClone(current);
    source.input.assignments = source.input.assignments.map(day => ({ ...day, kind: "ABSENCE" }));
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    await useRealWorkbookSave(current);
    const workspace = {
      id: current.id,
      tenantId: "t1",
      branchCode: "06",
      branchName: current.input.branchName,
      startDate: current.input.startDate,
      endDate: current.input.endDate,
      revision: current.revision,
      status: current.status,
      updatedAt: new Date(current.updatedAt),
      workforceState: { baseRevision: 6, managedAbsenceKeys: [], managedEmploymentEnds: [] },
    };
    workbookDb.escalaWorkspace.findFirst.mockResolvedValue(workspace);
    workbookDb.escalaWorkforce.findUnique.mockResolvedValue({
      revision: 6,
      snapshot: {
        version: 1,
        people: [{ branchCode: "06", employee, dismissedFrom: null }],
        catalogs: [{ branchCode: "06", shifts: current.input.shifts }],
        absences: [],
      },
    });
    workbookDb.escalaWorkforce.updateMany.mockResolvedValue(1);
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };

    const details = [{ line: 5, markedStartDate: dates[0], startDate: "2026-12-13", returnDate: null, reason: "MEDICAL_CERTIFICATE" as const }];
    const response = await POST(scheduleUpload(file, { ...command, absenceConfirmations: details }));
    expect(response.status, await response.clone().text()).toBe(200);
    expect(workbookDb.escalaWorkforce.updateMany).not.toHaveBeenCalled();
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    const { preview } = await response.json();
    const apply = await POST(
      scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false, absenceConfirmations: details }),
    );
    expect(apply.status, await apply.clone().text()).toBe(200);
    expect(workbookDb.escalaWorkforce.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { tenantId: "t1", revision: 6 },
      data: {
        revision: 7,
        snapshot: expect.objectContaining({
          absences: [{ registration: "0001", startDate: "2026-12-13", endDate: null, source: "MANUAL", reason: "MEDICAL_CERTIFICATE" }],
        }),
      },
    });
    const { workspace: saved } = await apply.json();
    expect(saved).toMatchObject({
      revision: 5,
      input: {
        assignments: dates.map(date => ({
          employeeId: employee.id,
          date,
          kind: "ABSENCE",
          absenceReason: "MEDICAL_CERTIFICATE",
        })),
      },
    });
    expect(workbookDb.escalaWorkspace.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workforceState: { baseRevision: 7, managedAbsenceKeys: dates.map(date => [employee.id, date]), managedEmploymentEnds: [] },
        }),
      }),
    );
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  describe("cargo e setor diferentes do cadastro", () => {
    const dates = ["2026-12-14", "2026-12-15"];
    function identityFixture(branchCode = "06") {
      const current = scheduleFixture(branchCode);
      const employee = {
        ...newEmployee(42),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Loja",
        role: "Operador",
        activeFrom: "2026-12-01",
        scheduleMode: "UNTIMED" as const,
      };
      current.input.scheduleWorkbookDates = dates;
      current.input.policy.calendarMode = "MANUAL";
      current.input.employees = [employee];
      current.input.assignments = dates.map(date => ({ employeeId: employee.id, date, kind: "DUTY", locked: false }));
      const source = structuredClone(current);
      // A planilha chega com setor e cargo novos; o setor repete o cadastro com outras maiúsculas e não conta.
      source.input.employees = [{ ...employee, sector: "Padaria", role: "Chefe de Padaria" }];
      return { current, employee, file: Uint8Array.from(exportEscalaXlsx(source, "rest")) };
    }
    const apply = (file: BlobPart, previewId: string, confirmIdentityChanges?: boolean) =>
      POST(
        scheduleUpload(file, {
          ...command,
          action: "APPLY",
          previewId,
          confirmNewShifts: false,
          ...(confirmIdentityChanges === undefined ? {} : { confirmIdentityChanges }),
        }),
      );

    it("mostra a diferença na prévia e só atualiza o cadastro quando o administrador confirma", async () => {
      const { current, file } = identityFixture();
      await useRealWorkbookSave(current);
      const reviewed = await POST(scheduleUpload(file, command));
      expect(reviewed.status, await reviewed.clone().text()).toBe(200);
      const { preview } = await reviewed.json();
      expect(preview.identityChanges).toEqual({
        canConfirm: true,
        people: [
          {
            line: 5,
            registration: "0001",
            name: "Pessoa sintética",
            before: { sector: "Loja", role: "Operador" },
            after: { sector: "Padaria", role: "Chefe de Padaria" },
          },
        ],
      });
      expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();

      const unchanged = await apply(file, preview.previewId);
      expect(unchanged.status, await unchanged.clone().text()).toBe(200);
      const kept = (await unchanged.json()).workspace;
      expect(kept.input.employees[0]).toMatchObject({ sector: "Loja", role: "Operador" });
      expect(workbookDb.auditLog.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ action: "IMPORT_WORKBOOK_IDENTITY" }) }),
      );
    });

    it("grava cargo e setor da planilha com a confirmação, sem mexer nos afastamentos nem na filial", async () => {
      const { current, file } = identityFixture();
      current.input.assignments[0] = {
        ...current.input.assignments[0],
        kind: "ABSENCE",
        absenceSource: "MANUAL",
        absenceReason: "MEDICAL_CERTIFICATE",
        locked: true,
      };
      await useRealWorkbookSave(current);
      const reviewed = await POST(scheduleUpload(file, command));
      expect(reviewed.status, await reviewed.clone().text()).toBe(200);
      const { preview } = await reviewed.json();
      const applied = await apply(file, preview.previewId, true);
      expect(applied.status, await applied.clone().text()).toBe(200);
      const { workspace } = await applied.json();
      expect(workspace.revision).toBe(current.revision + 1);
      expect(workspace.input.branchCode).toBe("06");
      expect(workspace.input.employees[0]).toMatchObject({ registration: "0001", sector: "Padaria", role: "Chefe de Padaria" });
      expect(workspace.input.assignments[0]).toMatchObject({ kind: "ABSENCE", absenceReason: "MEDICAL_CERTIFICATE" });
      expect(workbookDb.escalaWorkforce.updateMany).not.toHaveBeenCalled();
      expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
    });

    it("mantém a grade pronta e tira a prioridade do setor que ficou sem ninguém", async () => {
      const { current, file } = identityFixture();
      current.input.movementPriorities = [
        { startDate: dates[0], endDate: dates[1], sector: "Loja", level: "HIGH" },
        { startDate: dates[0], endDate: dates[1], level: "LOW" },
      ];
      await useRealWorkbookSave(current);
      const { preview } = await (await POST(scheduleUpload(file, command))).json();
      const applied = await apply(file, preview.previewId, true);
      expect(applied.status, await applied.clone().text()).toBe(200);
      const { workspace } = await applied.json();
      expect(workspace.input.needsRegeneration).toBeFalsy();
      expect(workspace.validation.issues.map((issue: { code: string }) => issue.code)).not.toContain("SCENARIO_OUTDATED");
      expect(workspace.input.movementPriorities).toEqual([{ startDate: dates[0], endDate: dates[1], level: "LOW" }]);
      expect(escalaInputSchema.safeParse(workspace.input).success).toBe(true);
    });

    it("não deixa o operador confirmar a atualização e avisa que depende do administrador", async () => {
      const { current, file } = identityFixture();
      await useRealWorkbookSave(current);
      mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
      const reviewed = await POST(scheduleUpload(file, command));
      expect(reviewed.status, await reviewed.clone().text()).toBe(200);
      const { preview } = await reviewed.json();
      expect(preview.identityChanges).toMatchObject({ canConfirm: false, people: [{ registration: "0001" }] });
      const forbidden = await apply(file, preview.previewId, true);
      expect(forbidden.status).toBe(403);
      expect(await forbidden.json()).toMatchObject({ error: { code: "ESCALA_WORKBOOK_IDENTITY_ADMIN_ONLY" } });
      expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
      const without = await apply(file, preview.previewId);
      expect(without.status, await without.clone().text()).toBe(200);
      expect((await without.json()).workspace.input.employees[0]).toMatchObject({ sector: "Loja", role: "Operador" });
    });

    it("na filial com Base Global grava o cargo e o setor na base e no rascunho na mesma transação", async () => {
      const { current, employee, file } = identityFixture();
      current.workforce = { needsSync: false };
      await useRealWorkbookSave(current);
      workbookDb.escalaWorkspace.findFirst.mockResolvedValue({
        id: current.id,
        tenantId: "t1",
        branchCode: "06",
        branchName: current.input.branchName,
        startDate: current.input.startDate,
        endDate: current.input.endDate,
        revision: current.revision,
        status: current.status,
        updatedAt: new Date(current.updatedAt),
        workforceState: { baseRevision: 6, managedAbsenceKeys: [], managedEmploymentEnds: [] },
      });
      workbookDb.escalaWorkforce.findUnique.mockResolvedValue({
        revision: 6,
        snapshot: {
          version: 1,
          people: [{ branchCode: "06", employee, dismissedFrom: null }],
          catalogs: [{ branchCode: "06", shifts: current.input.shifts }],
          absences: [],
        },
      });
      workbookDb.escalaWorkforce.updateMany.mockResolvedValue(1);
      const reviewed = await POST(scheduleUpload(file, command));
      expect(reviewed.status, await reviewed.clone().text()).toBe(200);
      const { preview } = await reviewed.json();
      expect(preview.identityChanges.canConfirm).toBe(true);
      expect(workbookDb.escalaWorkforce.updateMany).not.toHaveBeenCalled();

      const applied = await apply(file, preview.previewId, true);
      expect(applied.status, await applied.clone().text()).toBe(200);
      expect(workbookDb.escalaWorkforce.updateMany).toHaveBeenCalledExactlyOnceWith({
        where: { tenantId: "t1", revision: 6 },
        data: {
          revision: 7,
          snapshot: expect.objectContaining({
            people: [
              expect.objectContaining({
                branchCode: "06",
                employee: expect.objectContaining({ registration: "0001", sector: "Padaria", role: "Chefe de Padaria" }),
              }),
            ],
          }),
        },
      });
      expect(workbookDb.escalaWorkspace.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            workforceState: { baseRevision: 7, managedAbsenceKeys: [], managedEmploymentEnds: [] },
          }),
        }),
      );
      expect(workbookDb.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: "IMPORT_WORKBOOK_IDENTITY",
            metadata: expect.objectContaining({ branchCode: "06", count: 1, previousRevision: 6, revision: 7 }),
          }),
        }),
      );
      const { workspace } = await applied.json();
      expect(workspace.input.employees[0]).toMatchObject({ sector: "Padaria", role: "Chefe de Padaria" });
    });
  });

  it("mantém o feriado sem abrir lançamento de afastamento se o único AF cai em dia fechado", async () => {
    const current = scheduleFixture("06"),
      holiday = "2026-12-25";
    const employee = {
      ...newEmployee(42),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "UNTIMED" as const,
    };
    current.input.scheduleWorkbookDates = [holiday];
    current.input.policy = { ...current.input.policy, calendarMode: "MANUAL", holidayDates: [holiday], closedDates: [holiday], paidHolidayDates: [holiday] };
    current.input.employees = [employee];
    current.input.assignments = [{ employeeId: employee.id, date: holiday, kind: "HOLIDAY" }];
    const source = structuredClone(current);
    source.input.assignments[0].kind = "ABSENCE";
    mocks.workspace.mockResolvedValue(current);
    const response = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "rest")), command));
    expect(response.status, await response.clone().text()).toBe(200);
    const result = await response.json();
    expect(result.absenceRequests).toBeUndefined();
    expect(result.preview.markingWarnings.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("não cria afastamento") })]),
    );
    expect(mocks.save).not.toHaveBeenCalled();
    expect(workbookDb.escalaWorkforce.updateMany).not.toHaveBeenCalled();
  });

  it("permite ao operador retirar F laranja por FE sem desbloquear o feriado nem habilitar novas aprovações", async () => {
    const { current, source, holiday } = holidayRestWorkbookFixture();
    const original = structuredClone(current.input),
      file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    await useRealWorkbookSave(current);
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
    vi.stubEnv("ESCALAS_HOLIDAY_REST_WRITES", "0");
    try {
      const reviewed = await POST(scheduleUpload(file, command));
      expect(reviewed.status, await reviewed.clone().text()).toBe(200);
      const { preview } = await reviewed.json();
      expect(preview).toMatchObject({ restChanges: 1, clockChanges: 0, holidayRestRemovals: 1 });
      expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
      expect(workbookDb.auditLog.create).not.toHaveBeenCalled();

      const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
      expect(applied.status, await applied.clone().text()).toBe(200);
      const { workspace } = (await applied.json()) as { workspace: EscalaWorkspace };
      expect(workspace.revision).toBe(current.revision + 1);
      expect(workspace.input.assignments.find(day => day.date === holiday)).toEqual({
        employeeId: "p1",
        date: holiday,
        kind: "HOLIDAY",
        locked: true,
      });
      expect(workspace.input.assignments).toEqual(source.input.assignments);
      expect(current.input).toEqual(original);
      expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
      expect(workbookDb.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            metadata: expect.objectContaining({ importedScheduleWorkbook: expect.objectContaining({ holidayRestRemovals: 1 }) }),
          }),
        }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("mantém a regra 5×2 quando retirar a aprovação deixa só uma folga comum", async () => {
    const { current, source, extraRest } = holidayRestWorkbookFixture();
    for (const workspace of [current, source])
      workspace.input.assignments = workspace.input.assignments.map(day => (day.date === extraRest ? { ...day, kind: "DUTY" } : day));
    await useRealWorkbookSave(current);
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };

    const reviewed = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "rest")), command));
    expect(reviewed.status, await reviewed.clone().text()).toBe(422);
    const body = await reviewed.json();
    expect(body.error.code).toBe("ESCALA_WORKBOOK_CONFLICT");
    expect(JSON.stringify(body)).toContain("4 dias de trabalho e 2 folgas regulares");
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
  });

  it("continua exigindo aprovação administrativa quando o operador importa F em feriado", async () => {
    const { current, source, holiday } = holidayRestWorkbookFixture();
    current.input.assignments = source.input.assignments.map(day => ({ ...day }));
    source.input.assignments = source.input.assignments.map(day => (day.date === holiday ? { ...day, kind: "OFF" } : day));
    await useRealWorkbookSave(current);
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };

    const reviewed = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "rest")), command));
    expect(reviewed.status, await reviewed.clone().text()).toBe(422);
    expect(await reviewed.text()).toContain("Aceitar folga neste feriado");
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
  });

  it("não aceita uma lista de retiradas enviada pelo cliente no comando da planilha", async () => {
    const { current, source, holiday } = holidayRestWorkbookFixture();
    await useRealWorkbookSave(current);
    const forged = { ...command, holidayRestRemovals: [{ employeeId: "p1", date: holiday }] };
    const reviewed = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "rest")), forged));
    expect(reviewed.status).toBe(400);
    expect(await reviewed.json()).toMatchObject({ error: { code: "ESCALA_WORKBOOK_COMMAND" } });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
  });

  it("não permite retirar a aprovação por gravação comum sem a intenção interna da planilha", async () => {
    const { current, source } = holidayRestWorkbookFixture();
    await useRealWorkbookSave(current);
    const real = await vi.importActual<typeof import("@/lib/escalas/workspace/service")>("@/lib/escalas/workspace/service");
    await expect(real.saveEscala({ tenantId: "t1", userId: "u1", admin: false }, current.id, current.revision, source.input)).rejects.toMatchObject({
      code: "ESCALA_HOLIDAY_REST_ADMIN_ONLY",
    });
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
  });

  it.each([
    { approved: false, markedRest: true, expected: 422 },
    { approved: true, markedRest: true, expected: 200 },
    { approved: false, markedRest: false, expected: 422 },
  ])("trata aprovação individual no Natal (F=$markedRest, aprovado=$approved)", async ({ approved, markedRest, expected }) => {
    const current = scheduleFixture("02");
    const holiday = "2026-12-25",
      savedRest = "2026-12-23",
      sunday = "2026-12-20";
    const dates = dateRange(sunday, "2026-12-26");
    const input = current.input;
    input.policy = { ...input.policy, calendarMode: "MANUAL", closedDates: [sunday, holiday], holidayDates: [holiday], paidHolidayDates: [holiday] };
    input.scheduleWorkbookDates = dates;
    input.employees = [
      {
        ...newEmployee(42),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Loja",
        role: "Operador",
        activeFrom: "2026-12-01",
        scheduleMode: "UNTIMED",
        fixedOffDays: [],
      },
    ];
    input.assignments = dates.map(
      (date): EscalaAssignment => ({
        employeeId: "p1",
        date,
        locked: false,
        kind: date === holiday ? "HOLIDAY" : date === savedRest || date === sunday ? "OFF" : "DUTY",
        ...(date === holiday && approved ? { holidayRestApproved: true } : {}),
      }),
    );
    const source: EscalaWorkspace = {
      ...current,
      input: {
        ...input,
        assignments: input.assignments.map(({ holidayRestApproved: _approval, ...day }) => ({
          ...day,
          kind: day.date === savedRest ? "DUTY" : day.date === holiday && markedRest ? "OFF" : day.kind,
        })),
      },
    };
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    await useRealWorkbookSave(current);

    const response = await POST(scheduleUpload(file, command));
    expect(response.status, await response.clone().text()).toBe(expected);
    const result = await response.json();
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    if (expected === 422) {
      expect(result.error.code).toBe(markedRest ? "ESCALA_WORKBOOK_CONTENT" : "ESCALA_WORKBOOK_CONFLICT");
      if (markedRest) expect(JSON.stringify(result)).toContain("Aceitar folga neste feriado");
      return;
    }
    expect(result.preview.holidayRestWarnings).toBeUndefined();
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: result.preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace).toMatchObject({
      revision: 5,
      input: {
        assignments: expect.arrayContaining([
          expect.objectContaining({ date: holiday, kind: "HOLIDAY", holidayRestApproved: true }),
          expect.objectContaining({ date: savedRest, kind: "DUTY" }),
        ]),
        employees: [{ fixedOffDays: [] }],
      },
    });
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it.each([
    { clock: "Horário antigo inválido", hidden: false },
    { clock: "Varia no mês: T01 08:00-12:00 | T02 13:00-17:00", hidden: true },
  ])("avisa sobre linha vazia, preserva suas marcações e aplica as demais com coluna oculta=$hidden", async ({ clock, hidden }) => {
    const current = scheduleFixture(),
      date = "2026-12-14",
      nextDate = "2026-12-15",
      hiddenDate = "2026-12-16";
    current.input.policy.calendarMode = "MANUAL";
    current.input.employees = ["Aline", "Bia", "Clara"].map((name, index) => ({
      ...newEmployee(42),
      id: `p${index + 1}`,
      registration: `000${index + 1}`,
      name,
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "UNTIMED",
      offMode: "VARIABLE",
      fixedOffDays: [],
    }));
    const roster = (employeeId: string, date: string, kind: EscalaAssignment["kind"]): EscalaAssignment => ({ employeeId, date, kind, locked: false });
    const visibleRetained = [roster("p1", date, "OFF"), roster("p1", nextDate, "DUTY")];
    const retained = hidden ? [...visibleRetained, roster("p1", hiddenDate, "DUTY")] : visibleRetained;
    const absence = roster("p3", date, "ABSENCE");
    current.input.assignments = [...retained, roster("p2", date, "DUTY"), absence];
    const plannedRest = roster("p2", date, "OFF");
    const source: EscalaWorkspace = {
      ...current,
      input: {
        ...current.input,
        scheduleWorkbookDates: hidden ? [date, nextDate, hiddenDate] : [date, nextDate],
        assignments: [...visibleRetained, ...(hidden ? [roster("p1", hiddenDate, "OFF")] : []), plannedRest, absence],
      },
    };
    const parts = unzipSync(exportEscalaXlsx(source, "rest")),
      sheet = "xl/worksheets/sheet1.xml";
    let xml = strFromU8(parts[sheet]);
    const blankLine = /<c r="B(\d+)"[^>]*><is><t[^>]*>0001<\/t>/.exec(xml)?.[1];
    expect(blankLine).toBeDefined();
    const dayCells = new RegExp(`(<c r="[FG]${blankLine}"[^>]*><is><t[^>]*>)[^<]*(</t>)`, "g");
    expect([...xml.matchAll(dayCells)]).toHaveLength(2);
    xml = xml.replace(dayCells, "$1$2");
    const clockCell = new RegExp(`(<c r="E${blankLine}"[^>]*><is><t[^>]*>)[^<]*(</t>)`);
    expect(xml).toMatch(clockCell);
    xml = xml.replace(clockCell, (_, start, end) => start + clock + end);
    if (hidden) {
      const column = /<col min="8" max="8"[^>]*\/>/;
      expect(xml).toMatch(column);
      expect(xml).toMatch(new RegExp(`<c r="H${blankLine}"[^>]*><is><t[^>]*>F</t>`));
      xml = xml.replace(column, tag => tag.replace("/>", ' hidden="1"/>'));
    }
    parts[sheet] = strToU8(xml);
    const file = Uint8Array.from(zipSync(parts));
    await useRealWorkbookSave(current);

    const response = await POST(scheduleUpload(file, command));
    expect(response.status, await response.clone().text()).toBe(200);
    const { preview } = await response.json();
    expect(scheduleWorkbookDiagnosticsSchema.parse(preview.markingWarnings)).toEqual({
      issues: [
        {
          line: Number(blankLine),
          source: "FILE",
          registration: "0001",
          name: "Aline",
          message: expect.stringMatching(/Aline \(matrícula 0001\).+rascunho serão mantidas/),
        },
      ],
    });
    expect(preview).toMatchObject({ restChanges: 1, newShifts: [], dateRanges: [{ from: date, to: nextDate }] });
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();

    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace).toMatchObject({
      revision: 5,
      input: {
        assignments: expect.arrayContaining([...retained, plannedRest, absence]),
      },
    });
    expect(workspace.input.assignments).toHaveLength(retained.length + 2);
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it.each([false, true])("valida os conflitos de horários semanais apenas da pessoa que usa a aba legada (linha marcada=%s)", async marked => {
    const current = scheduleFixture(),
      dates = ["2026-12-14", "2026-12-15"];
    const first = current.input.shifts[0];
    first.segments[2].end = 1020;
    const second = {
      ...first,
      id: "alternativo",
      segments: first.segments.map(segment => ({
        ...segment,
        start: segment.start + 60,
        end: segment.end + 60,
      })),
    };
    current.input.shifts.push(second);
    current.input.mixed42Sectors = ["Loja"];
    current.input.scheduleWorkbookDates = dates;
    current.input.policy.calendarMode = "MANUAL";
    current.input.employees = ["Aline", "Bia"].map((name, index) => ({
      ...newEmployee(42, [first.id, second.id]),
      id: `p${index + 1}`,
      registration: `000${index + 1}`,
      name,
      sector: "Loja",
      role: "Operador",
      activeFrom: "2026-12-01",
      scheduleMode: "TIMED",
    }));
    current.input.assignments = current.input.employees.flatMap(person =>
      dates.map(date => ({ employeeId: person.id, date, kind: "WORK", shiftId: first.id, locked: false })),
    );
    const source: EscalaWorkspace = {
      ...current,
      input: { ...current.input, assignments: current.input.assignments.map(day => ({ ...day, shiftId: day.date === dates[0] ? first.id : second.id })) },
    };
    const parts = unzipSync(exportEscalaXlsx(source, "rest")),
      grid = "xl/worksheets/sheet1.xml";
    let xml = strFromU8(parts[grid]);
    const legacyClocks = "Varia no mês: T01 08:00-12:00 / 13:00-17:00 | T02 09:00-13:00 / 14:00-18:00";
    xml = xml
      .replace(/(<c r="E[56]"[^>]*><is><t[^>]*>)[^<]*(<\/t>)/g, `$1${legacyClocks}$2`)
      .replace(/<c r="H[56]"[^>]*><is><t[^>]*>ESCALAS_CLOCK_V1:[^<]*<\/t><\/is><\/c>/g, "");
    expect(xml.match(/Varia no mês: T01/g)).toHaveLength(2);
    const blankLine = /<c r="B(\d+)"[^>]*><is><t[^>]*>0002<\/t>/.exec(xml)?.[1];
    expect(blankLine).toBeDefined();
    if (!marked) xml = xml.replace(new RegExp(`(<c r="[FG]${blankLine}"[^>]*><is><t[^>]*>)[^<]*(</t>)`, "g"), "$1$2");
    parts[grid] = strToU8(xml);
    const hours = unzipSync(exportEscalaXlsx(source, "hours"));
    const originalHours = strFromU8(hours[grid]);
    const conflictingRow = /<row r="(\d+)"[^>]*>(?:(?!<\/row>)[\s\S])*?<c r="B\d+"[^>]*><is><t[^>]*>0002<\/t>(?:(?!<\/row>)[\s\S])*?<\/row>/.exec(
      originalHours,
    )?.[0];
    expect(conflictingRow).toBeDefined();
    const row = conflictingRow
      ?.replace(/(?<=\br=")([A-Z]?)\d+"/g, (_, column) => `${column}9"`)
      .replace("08:00-12:00 / 13:00-17:00", "10:00-14:00 / 15:00-19:00");
    expect(row).toContain("10:00-14:00");
    parts["xl/worksheets/sheet2.xml"] = strToU8(originalHours.replace("</sheetData>", `${row}</sheetData>`));
    parts["xl/workbook.xml"] = strToU8(strFromU8(parts["xl/workbook.xml"]).replace("</sheets>", '<sheet name="Horarios" sheetId="2" r:id="rId2"/></sheets>'));
    parts["xl/_rels/workbook.xml.rels"] = strToU8(
      strFromU8(parts["xl/_rels/workbook.xml.rels"])
        .replace('Id="rId2"', 'Id="rId3"')
        .replace(
          "</Relationships>",
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
        ),
    );
    parts["[Content_Types].xml"] = strToU8(
      strFromU8(parts["[Content_Types].xml"]).replace(
        "</Types>",
        '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
      ),
    );
    const file = Uint8Array.from(zipSync(parts));
    await useRealWorkbookSave(current);
    mocks.catalog.mockResolvedValue({ code: 1501, archivedAt: null });

    const response = await POST(scheduleUpload(file, command));
    expect(response.status, await response.clone().text()).toBe(marked ? 422 : 200);
    const result = await response.json();
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    if (marked) {
      expect(result.error).toMatchObject({ code: "ESCALA_WORKBOOK_CONTENT", message: expect.stringContaining("A aba Horarios informa dois horários para") });
      return;
    }
    expect(result.preview.markingWarnings.issues).toEqual([
      expect.objectContaining({ line: Number(blankLine), message: expect.stringContaining("Bia (matrícula 0002)") }),
    ]);
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: result.preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace.input.assignments.filter((day: EscalaAssignment) => day.employeeId === "p2")).toEqual(
      current.input.assignments.filter(day => day.employeeId === "p2"),
    );
    const changed = workspace.input.assignments.find((day: EscalaAssignment) => day.employeeId === "p1" && day.date === dates[1]);
    expect(workspace.input.shifts).toContainEqual(expect.objectContaining({ id: changed?.shiftId, segments: second.segments }));
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it.each([true, false])("previews only publication blockers in the imported December range, with the employee in the XLSX=%s", async inWorksheet => {
    const current = scheduleFixture(),
      dates = dateRange("2026-12-13", "2026-12-31"),
      missing = "2026-12-28";
    const shiftId = current.input.shifts[0].id;
    current.input.policy.calendarMode = "MANUAL";
    current.input.employees = Array.from({ length: 10 }, (_, index) => ({
      ...newEmployee(42, shiftId),
      id: `p${index}`,
      registration: `000${index}`,
      name: `Pessoa sintética ${index}`,
      role: "Operador",
      sector: `Setor sintético ${index}`,
      activeFrom: "2026-12-01",
      scheduleMode: "TIMED",
    }));
    current.input.assignments = current.input.employees.flatMap(({ id }) =>
      dates.filter(date => id !== "p0" || date !== missing).map(date => ({ employeeId: id, date, kind: "ABSENCE" as const, locked: false })),
    );
    const editable: EscalaAssignment = { employeeId: "p1", date: "2026-12-14", kind: "OFF", locked: false };
    current.input.assignments = current.input.assignments.filter(day => day.employeeId !== editable.employeeId || day.date !== editable.date);
    current.input.demands = [{ id: "estimated", date: missing, sector: current.input.employees[0].sector, start: 480, end: 600, minimum: 1, estimated: true }];
    const source = structuredClone(current);
    if (!inWorksheet) source.input.employees = source.input.employees.slice(1);
    source.input.assignments.push(editable);
    source.input.scheduleWorkbookDates = dates;
    await useRealWorkbookSave(current);
    const [first, , second] = current.input.shifts[0].segments;
    mocks.catalog.mockResolvedValue({ code: 1501, firstIn: first.start, firstOut: first.end, secondIn: second.start, secondOut: second.end, archivedAt: null });

    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    const response = await POST(scheduleUpload(file, command));
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.preview.dateRanges).toEqual([{ from: dates[0], to: dates.at(-1) }]);
    const { issues, general = [] } = scheduleWorkbookDiagnosticsSchema.parse(body.preview.publicationIssues);
    const checks = [...issues.flatMap(issue => issue.checks ?? []), ...general];
    const blank = { title: "Dia sem marcação", dates: [missing] };
    expect(checks.filter(check => check.title === blank.title)).toEqual([expect.objectContaining(blank)]);
    if (inWorksheet) expect(issues).toMatchObject([{ line: 5, checks: [blank] }]);
    else expect(general).toContainEqual(expect.objectContaining({ ...blank, message: expect.stringContaining("Pessoa sintética 0 (matrícula 0000)") }));
    expect(checks.filter(check => check.title === "Faixas sem estimativa de cobertura")).toEqual([]);
    expect(body.preview).not.toHaveProperty("coverageWarnings");
    expect(checks.every(check => check.dates?.every(date => dates.includes(date)) ?? true)).toBe(true);
    expect(checks.some(check => check.message.includes("sem presença horária conhecida") || check.message.includes("estimativa 1"))).toBe(false);
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();

    const applied = await POST(
      scheduleUpload(file, {
        ...command,
        action: "APPLY",
        previewId: body.preview.previewId,
        confirmNewShifts: false,
      }),
    );
    expect(applied.status, JSON.stringify(await applied.clone().json())).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace).toMatchObject({
      revision: 5,
      status: "DRAFT",
      input: { scheduleWorkbookDates: dates, assignments: expect.arrayContaining([editable]) },
      validation: { readyToPublish: false },
    });
    expect(workspace.validation.issues.filter((issue: { code: string }) => issue.code === "DAY_PENDING")).toEqual([expect.objectContaining({ date: missing })]);
    expect(workspace.validation.issues.filter((issue: { code: string }) => issue.code === "COVERAGE_PENDING")).toHaveLength(10);
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it.each(["2026-12-24", "2026-12-25", "2026-12-26"])("respects the holiday itself when importing a variable rest on %s", async date => {
    const current = scheduleFixture(),
      holiday = "2026-12-25";
    current.input.policy.calendarMode = "MANUAL";
    current.input.policy.holidayDates = [holiday];
    current.input.employees = [
      {
        ...newEmployee(42),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Loja",
        role: "Operador",
        activeFrom: "2026-12-01",
        scheduleMode: "UNTIMED",
        offMode: "VARIABLE",
        fixedOffDays: [],
      },
    ];
    const rest = { employeeId: "p1", date, kind: "OFF" as const, locked: false };
    current.input.assignments = [{ ...rest, kind: "DUTY" }];
    const source = { ...current, input: { ...current.input, assignments: [rest], scheduleWorkbookDates: [date] } };
    await useRealWorkbookSave(current);

    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    const preview = await POST(scheduleUpload(file, command));
    const body = await preview.json();
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
    if (date === holiday) {
      expect(preview.status).toBe(422);
      expect(body.error.message).toContain("cadastrado como feriado");
      return;
    }

    expect(preview.status, JSON.stringify(body)).toBe(200);
    expect(body.preview).toMatchObject({ restChanges: 1, newShifts: [] });
    const applied = await POST(
      scheduleUpload(file, {
        ...command,
        action: "APPLY",
        previewId: body.preview.previewId,
        confirmNewShifts: false,
      }),
    );
    const result = await applied.json();
    expect(applied.status, JSON.stringify(result)).toBe(200);
    expect(result.workspace).toMatchObject({ revision: 5, input: { assignments: [rest] } });
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        revision: 5,
        input: expect.objectContaining({ assignments: [rest] }),
      }),
    });
  });

  it.each([false, true])("imports the Icaraíma closing week without moving a fixed Friday rest (includes Christmas=%s)", async includesChristmas => {
    const current = scheduleFixture("02");
    const dates = dateRange("2026-12-27", "2026-12-31");
    const christmas = "2026-12-25";
    const shiftId = current.input.shifts[0].id;
    current.input.policy.calendarMode = "MANUAL";
    current.input.policy.closedDates = includesChristmas ? [christmas, dates[0]] : [dates[0]];
    current.input.policy.holidayDates = includesChristmas ? [christmas] : [];
    current.input.policy.paidHolidayDates = current.input.policy.holidayDates;
    current.input.employees = [
      {
        ...newEmployee(42, shiftId),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Loja",
        role: "Operador",
        activeFrom: "2026-12-01",
        scheduleMode: "TIMED",
        offMode: "MIXED",
        fixedOffDays: [4],
      },
    ];
    current.input.assignments = [{ employeeId: "p1", date: dates[0], kind: "OFF", locked: true }];
    if (includesChristmas) current.input.assignments.push({ employeeId: "p1", date: christmas, kind: "HOLIDAY" });
    const source = structuredClone(current);
    source.input.scheduleWorkbookDates = includesChristmas ? [christmas, ...dates] : dates;
    source.input.assignments.push(...dates.slice(1).map(date => ({ employeeId: "p1", date, kind: "WORK" as const, shiftId, locked: false })));
    await useRealWorkbookSave(current);
    const [first, , second] = current.input.shifts[0].segments;
    mocks.catalog.mockResolvedValue({ code: 1501, firstIn: first.start, firstOut: first.end, secondIn: second.start, secondOut: second.end, archivedAt: null });

    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    const preview = await POST(scheduleUpload(file, command));
    const body = await preview.json();
    expect(preview.status, JSON.stringify(body)).toBe(200);
    expect(body.preview).toMatchObject({
      dateRanges: [...(includesChristmas ? [{ from: christmas, to: christmas }] : []), { from: dates[0], to: dates[4] }],
      fixed: [],
      newShifts: [],
    });
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();

    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: body.preview.previewId, confirmNewShifts: false }));
    const result = await applied.json();
    expect(applied.status, JSON.stringify(result)).toBe(200);
    expect(result.workspace).toMatchObject({ revision: 5, input: { employees: [expect.objectContaining({ fixedOffDays: [4] })] } });
    const assignments: EscalaAssignment[] = result.workspace.input.assignments;
    expect(assignments.filter(day => dates.includes(day.date))).toEqual(source.input.assignments.filter(day => dates.includes(day.date)));
    expect(assignments.find(day => day.date === christmas)?.kind).toBe(includesChristmas ? "HOLIDAY" : undefined);
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
  });

  it.each([false, true])("imports a Saturday after the transition while preserving the 6×1 history with hidden columns=%s", async hideHistory => {
    const current = scheduleFixture(),
      day = { employeeId: "p1", date: "2026-12-19", locked: false };
    current.input.restRulesVersion = 3;
    const hiddenDay = { ...day, date: "2026-12-08", kind: "DUTY" as const };
    current.input.employees = [
      {
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Administrativo",
        role: "Gestor",
        activeFrom: "2026-12-01",
        weeklyHours: 42,
        shiftIds: [],
        scheduleMode: "UNTIMED",
        planningEnabled: true,
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        preferredOffDays: [],
        maxConsecutiveSundays: 1,
        historyKnown: false,
        history: [],
      },
    ];
    current.input.assignments = [hiddenDay, { ...day, kind: "DUTY" }];
    const source: EscalaWorkspace = {
      ...current,
      input: {
        ...current.input,
        assignments: [
          { ...hiddenDay, kind: "OFF" },
          { ...day, kind: "OFF" },
        ],
      },
    };
    const parts = unzipSync(exportEscalaXlsx(source, "rest")),
      part = "xl/worksheets/sheet1.xml";
    if (hideHistory)
      parts[part] = strToU8(
        strFromU8(parts[part]).replace(/<col min="(\d+)"[^>]*\/>/g, (tag, value) => {
          const column = Number(value);
          return column >= 6 && column <= 17 ? tag.replace("/>", ' hidden="1"/>') : tag;
        }),
      );
    const file = Uint8Array.from(zipSync(parts));
    mocks.workspace.mockResolvedValue(current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => ({ ...current, revision: revision + 1, input }));
    const previewResponse = await POST(scheduleUpload(file, command));
    expect(previewResponse.status, JSON.stringify(await previewResponse.clone().json())).toBe(200);
    expect(previewResponse.headers.get("cache-control")).toBe("private, no-store");
    const { preview } = await previewResponse.json();
    expect(preview).toMatchObject({
      previewId: expect.stringMatching(/^[a-f0-9]{64}$/),
      people: 1,
      restChanges: 1,
      newShifts: [],
      dateRanges: [{ from: "2026-12-13", to: "2026-12-31" }],
    });
    expect(preview).not.toHaveProperty("legacyPrefix");
    expect(mocks.save).not.toHaveBeenCalled();
    const response = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
    const assignments = [hiddenDay, { ...day, kind: "OFF" }];
    expect((await response.json()).workspace).toMatchObject({
      revision: 5,
      input: { assignments, scheduleWorkbookDates: expect.arrayContaining(["2026-12-13", "2026-12-31"]) },
    });
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenantId: "t1", admin: true }),
      "workbook-jornada",
      4,
      expect.objectContaining({ assignments }),
      false,
      expect.any(Object),
    );
  });

  it.each(["absent", "blank"] as const)("clears the editable 6×1 prefix only on APPLY when its columns are %s", async columns => {
    const current = scheduleFixture(columns === "absent" ? "06" : "07");
    const shiftId = current.input.shifts[0].id;
    const person = {
      ...newEmployee(42, shiftId),
      id: "p1",
      registration: "0001",
      name: "Pessoa sintética",
      sector: "Administrativo",
      role: "Gestor",
      activeFrom: "2026-12-01",
      scheduleMode: "UNTIMED" as const,
      shiftIds: [],
    };
    current.input.employees = [person, { ...person, id: "p2", registration: "0002", scheduleMode: "TIMED", shiftIds: [shiftId] }];
    current.input.restRulesVersion = 3;
    const protectedDays: EscalaAssignment[] = [
      { employeeId: "p1", date: "2026-12-04", kind: "ABSENCE", locked: false, absenceSource: "MANUAL" },
      { employeeId: "p1", date: "2026-12-05", kind: "HOLIDAY", locked: false },
      { employeeId: "p1", date: "2026-12-12", kind: "OFF", locked: true },
    ];
    const imported: EscalaAssignment = { employeeId: "p1", date: "2026-12-19", kind: "OFF", locked: false };
    current.input.assignments = [
      { employeeId: "p2", date: "2026-12-01", kind: "WORK", shiftId, locked: false },
      { employeeId: "p1", date: "2026-12-02", kind: "OFF", locked: false },
      { employeeId: "p1", date: "2026-12-03", kind: "DUTY", locked: false },
      ...protectedDays,
      { ...imported, kind: "DUTY" },
    ];
    const dates = dateRange("2026-12-13", "2026-12-31");
    const source: EscalaWorkspace = {
      ...current,
      input: { ...current.input, employees: [person], assignments: [imported], scheduleWorkbookDates: columns === "absent" ? dates : undefined },
    };
    const parts = unzipSync(exportEscalaXlsx(source, "rest"));
    if (columns === "blank") {
      const part = "xl/worksheets/sheet1.xml";
      const xml = strFromU8(parts[part]);
      expect(xml).toContain('<t xml:space="preserve">NP</t>');
      parts[part] = strToU8(xml.replaceAll('<t xml:space="preserve">NP</t>', '<t xml:space="preserve"></t>'));
    }
    const file = Uint8Array.from(zipSync(parts));
    mocks.workspace.mockResolvedValue(current);
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => ({ ...current, revision: revision + 1, input }));

    const response = await POST(scheduleUpload(file, command));
    expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
    const { preview } = await response.json();
    expect(preview).toMatchObject({ dateRanges: [{ from: dates[0], to: dates.at(-1) }], legacyPrefix: { cleared: 2, protected: 3, untouched: 1 } });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(current.input.assignments).toHaveLength(7);

    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, JSON.stringify(await applied.clone().json())).toBe(200);
    const input = {
      assignments: [current.input.assignments[0], ...protectedDays, imported],
      scheduleWorkbookDates: dates,
      scheduleWorkbookLegacyPrefixOmitted: true,
    };
    expect((await applied.json()).workspace).toMatchObject({ revision: 5, input });
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenantId: "t1", admin: true }),
      "workbook-jornada",
      4,
      expect.objectContaining(input),
      false,
      expect.any(Object),
    );
  });

  it.each([false, true])("checks only the imported weekly distribution and retains the actual weekly ceiling (exceeds=%s)", async exceeds => {
    const current = scheduleFixture(),
      shiftId = current.input.shifts[0].id;
    current.input.employees = [
      {
        ...newEmployee(42, shiftId),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-12-13",
        activeUntil: "2026-12-19",
        scheduleMode: "TIMED",
      },
    ];
    const date = (day: number) => `2026-12-${day}`;
    const work = (day: number) => ({ employeeId: "p1", date: date(day), kind: "WORK" as const, shiftId, locked: false });
    const off = (day: number) => ({ employeeId: "p1", date: date(day), kind: "OFF" as const, locked: false });
    const history = exceeds ? [work(13), off(14), work(15)] : [off(13), work(14), off(15)];
    current.input.assignments = [...history, work(16), work(17), work(18), exceeds ? off(19) : work(19)];
    const source = structuredClone(current);
    source.input.scheduleWorkbookDates = [16, 17, 18, 19].map(date);
    source.input.assignments = [work(16), work(17), exceeds ? work(18) : off(18), work(19)];
    await useRealWorkbookSave(current);
    const [first, , second] = current.input.shifts[0].segments;
    mocks.catalog.mockResolvedValue({ code: 1501, firstIn: first.start, firstOut: first.end, secondIn: second.start, secondOut: second.end, archivedAt: null });
    const file = Uint8Array.from(exportEscalaXlsx(source, "both"));
    const response = await POST(scheduleUpload(file, command));
    const body = await response.json();
    if (exceeds) {
      expect(response.status).toBe(422);
      const { issues } = scheduleWorkbookDiagnosticsSchema.parse(body.error.details);
      expect(issues).toMatchObject([
        {
          line: 5,
          checks: expect.arrayContaining([
            expect.objectContaining({
              title: "Carga semanal acima do limite",
              message: expect.stringMatching(/50:24.+42:00.+16:48 já registradas fora da planilha/),
            }),
          ]),
        },
      ]);
      expect(mocks.save).not.toHaveBeenCalled();
      return;
    }
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.preview).toMatchObject({ restChanges: 1, dateRanges: [{ from: date(16), to: date(19) }] });
    expect(body.preview).not.toHaveProperty("coverageWarnings");
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: body.preview.previewId, confirmNewShifts: false }));
    expect(applied.status, JSON.stringify(await applied.clone().json())).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace.input.assignments).toEqual([...history, ...source.input.assignments]);
    expect(workspace.validation.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "ESTIMATED_COVERAGE_GAP", severity: "WARNING" }),
        expect.objectContaining({ code: "ESTIMATED_SECTOR_EMPTY", severity: "WARNING" }),
      ]),
    );
    const estimates = (workspace.input as EscalaInput).demands.filter(demand => demand.estimated === true);
    expect(estimates.length).toBeGreaterThan(0);
    expect(estimates.every(demand => source.input.scheduleWorkbookDates?.includes(demand.date))).toBe(true);
    expect(workspace.input.needsRegeneration).toBe(false);
  });

  it("reports a real short interval from saved history into the imported dates without applying it", async () => {
    const current = scheduleFixture();
    const normal = current.input.shifts[0];
    const late = {
      ...normal,
      id: "late",
      segments: normal.segments.map(segment => ({
        ...segment,
        start: segment.start + 360,
        end: segment.end + 360,
      })),
    };
    current.input.shifts.push(late);
    current.input.employees = [
      {
        ...newEmployee(42, normal.id),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-12-12",
        activeUntil: "2026-12-13",
        scheduleMode: "TIMED",
        shiftIds: [late.id, normal.id],
      },
    ];
    current.input.assignments = [{ employeeId: "p1", date: "2026-12-12", kind: "WORK", shiftId: late.id, locked: true }];
    const source = structuredClone(current);
    source.input.scheduleWorkbookDates = ["2026-12-13"];
    source.input.assignments = [{ employeeId: "p1", date: "2026-12-13", kind: "WORK", shiftId: normal.id, locked: false }];
    mocks.workspace.mockResolvedValue(current);
    mocks.catalog.mockResolvedValue({ code: 1501, archivedAt: null });
    const response = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "both")), command));
    expect(response.status, JSON.stringify(await response.clone().json())).toBe(422);
    const { error } = await response.json();
    const { issues } = scheduleWorkbookDiagnosticsSchema.parse(error.details);
    expect(issues).toMatchObject([
      {
        line: 5,
        checks: [
          {
            source: "HISTORY",
            title: "Descanso entre jornadas",
            message: expect.stringMatching(/12\/12\/2026 e 13\/12\/2026.+08:36.+11:00/),
          },
        ],
      },
    ]);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("rejects an XLSX for another branch without writing a revision", async () => {
    mocks.workspace.mockResolvedValue(scheduleFixture());
    const file = Uint8Array.from(exportEscalaXlsx(scheduleFixture("08"), "rest"));
    const response = await POST(scheduleUpload(file, command));
    expect(response.status).toBe(422);
    expect((await response.json()).error).toMatchObject({ code: "ESCALA_WORKBOOK_CONTENT", message: expect.stringContaining("outra filial") });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it.each(["atual", "legado"])("requer código global no XLSX %s do operador, sem permitir acesso a outra filial", async format => {
    if (mocks.session) mocks.session.user.role = "OPERATOR";
    const current = scheduleFixture(),
      date = "2026-12-15",
      shiftId = current.input.shifts[0].id;
    current.input.employees = [
      {
        ...newEmployee(42, shiftId),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: date,
        activeUntil: date,
        scheduleMode: "TIMED",
      },
    ];
    current.input.assignments = [{ employeeId: "p1", date, kind: "WORK", shiftId, locked: false }];
    const source = structuredClone(current);
    source.input.shifts[0].segments = [
      { kind: "WORK", start: 540, end: 780 },
      { kind: "BREAK", start: 780, end: 840 },
      { kind: "WORK", start: 840, end: 1104 },
    ];
    let file = Uint8Array.from(exportEscalaXlsx(source, "both"));
    if (format === "legado") {
      const parts = unzipSync(file),
        sheet = "xl/worksheets/sheet1.xml";
      const original = strFromU8(parts[sheet]);
      const legacy = original.replace(" | Formato Escalas 2", "").replace(/(<t[^>]*>)T(<\/t>)/, "$1T01$2");
      parts[sheet] = strToU8(legacy);
      file = Uint8Array.from(zipSync(parts));
    }
    const rows = await readSheet(Buffer.from(file), "Escala");
    expect(rows[4][1]).toBe("0001");
    expect(rows[4]).toContain(format === "legado" ? "T01" : "T");
    mocks.workspace.mockResolvedValue({ ...current, input: { ...current.input, branchCode: "08" } });
    const denied = await POST(scheduleUpload(file, command));
    expect(denied.status).toBe(403);
    expect(mocks.catalogBatch).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    mocks.workspace.mockResolvedValue(current);
    const preview = await POST(scheduleUpload(file, command));
    expect(preview.status, JSON.stringify(await preview.clone().json())).toBe(200);
    const { preview: ready } = await preview.json();
    expect(ready).toMatchObject({ registersNewShifts: false, newShifts: [["09:00", "13:00", "14:00", "18:24"]] });
    const uncoded = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: ready.previewId, confirmNewShifts: true }));
    expect(uncoded.status).toBe(422);
    expect((await uncoded.json()).error.code).toBe("TURNO_CATALOG_REQUIRED");
    expect(mocks.save).not.toHaveBeenCalled();
    mocks.catalog.mockResolvedValue({ code: 1501, archivedAt: null });
    const withCode = await POST(scheduleUpload(file, command));
    expect(withCode.status).toBe(200);
    const { preview: registered } = await withCode.json();
    const lock = vi.fn();
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput, _publish, options) => ({
      ...current,
      revision: revision + 1,
      input: await options.scheduleWorkbook.bind({ ...dbFake.db, execute: lock }, input),
    }));
    const response = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: registered.previewId, confirmNewShifts: false }));
    expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
    const { workspace } = await response.json();
    expect(workspace.input.employees[0].registration).toBe("0001");
    expect(workspace.input.employees[0].manualShiftOverrides).toEqual([
      expect.objectContaining({ catalogCode: 1501, markings: ["09:00", "13:00", "14:00", "18:24"] }),
    ]);
    expect(lock).toHaveBeenCalledOnce();
  });

  it("aplica no XLSX do operador um horário que já tem código da folha, sem pedir cadastro no catálogo", async () => {
    if (mocks.session) mocks.session.user.role = "OPERATOR";
    const current = scheduleFixture(),
      date = "2026-12-15",
      shiftId = current.input.shifts[0].id;
    current.input.employees = [
      {
        ...newEmployee(42, shiftId),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: date,
        activeUntil: date,
        scheduleMode: "TIMED",
        weeklyHours: 40,
      },
    ];
    current.input.assignments = [{ employeeId: "p1", date, kind: "WORK", shiftId, locked: false }];
    const source = structuredClone(current);
    source.input.shifts[0].segments = [
      { kind: "WORK", start: 480, end: 720 },
      { kind: "BREAK", start: 720, end: 840 },
      { kind: "WORK", start: 840, end: 1080 },
    ];
    const file = Uint8Array.from(exportEscalaXlsx(source, "both"));
    mocks.workspace.mockResolvedValue(current);
    mocks.payrollBatch.mockImplementation(
      async ({
        where: {
          markings: { in: markings },
        },
      }: {
        where: { markings: { in: string[] } };
      }) => (markings.includes("08:00 12:00 14:00 18:00") ? [{ code: 1, markings: "08:00 12:00 14:00 18:00" }] : []),
    );
    const preview = await POST(scheduleUpload(file, command));
    expect(preview.status, JSON.stringify(await preview.clone().json())).toBe(200);
    const { preview: ready } = await preview.json();
    expect(ready).toMatchObject({ newShifts: [], clockChanges: 1 });
    const lock = vi.fn();
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput, _publish, options) => ({
      ...current,
      revision: revision + 1,
      input: await options.scheduleWorkbook.bind({ ...dbFake.db, execute: lock }, input),
    }));
    const response = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: ready.previewId, confirmNewShifts: false }));
    expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
    const { workspace } = await response.json();
    expect(workspace.input.employees[0].manualShiftOverrides).toEqual([
      expect.objectContaining({ catalogCode: 1, markings: ["08:00", "12:00", "14:00", "18:00"] }),
    ]);
    // Preview, apply and the recheck under the catalog lock all read the payroll code.
    expect(mocks.payrollBatch).toHaveBeenCalledTimes(3);
    expect(lock).toHaveBeenCalledOnce();
  });

  it("detalha horários de cada linha inválida e permite conferir novamente após a correção", async () => {
    const current = scheduleFixture();
    const date = "2026-12-15";
    const original = current.input.shifts[0];
    original.segments = [
      { kind: "WORK", start: 480, end: 780 },
      { kind: "BREAK", start: 780, end: 840 },
      { kind: "WORK", start: 840, end: 1044 },
    ];
    current.input.employees = ["0017", "0061"].map((registration, index) => ({
      ...newEmployee(42, original.id),
      id: `p${index + 1}`,
      registration,
      name: `Pessoa sintética ${index + 1}`,
      sector: "Caixa",
      role: "Operador",
      activeFrom: date,
      activeUntil: date,
      scheduleMode: "TIMED",
    }));
    current.input.assignments = current.input.employees.map(person => ({
      employeeId: person.id,
      date,
      kind: "WORK",
      shiftId: original.id,
      locked: false,
    }));
    const source = structuredClone(current);
    source.input.shifts = [
      {
        ...original,
        id: "s1",
        segments: [
          { kind: "WORK", start: 480, end: 781 },
          { kind: "BREAK", start: 781, end: 841 },
          { kind: "WORK", start: 841, end: 1044 },
        ],
      },
      {
        ...original,
        id: "s2",
        segments: [
          { kind: "WORK", start: 480, end: 683 },
          { kind: "BREAK", start: 683, end: 743 },
          { kind: "WORK", start: 743, end: 1044 },
        ],
      },
    ];
    source.input.assignments.forEach((assignment, index) => {
      assignment.shiftId = source.input.shifts[index].id;
    });
    mocks.workspace.mockResolvedValue(current);

    const file = Uint8Array.from(exportEscalaXlsx(source, "both"));
    const rows = await readSheet(Buffer.from(file), "Escala");
    expect(rows.slice(4, 6).map(row => row[1])).toEqual(["0017", "0061"]);
    const response = await POST(scheduleUpload(file, command));
    expect(response.status).toBe(422);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { error } = await response.json();
    expect(error).toMatchObject({ code: "ESCALA_WORKBOOK_CONTENT", message: expect.stringContaining("2 linhas") });
    const { issues } = scheduleWorkbookDiagnosticsSchema.parse(error.details);
    expect(issues.map(({ line, clock, periods, workMinutes }) => ({ line, clock, periods, workMinutes }))).toEqual([
      {
        line: 5,
        clock: ["08:00", "13:01", "14:01", "17:24"],
        workMinutes: 504,
        periods: [{ period: "BEFORE", start: "08:00", end: "13:01", minutes: 301, maxMinutes: 300 }],
      },
      {
        line: 6,
        clock: ["08:00", "11:23", "12:23", "17:24"],
        workMinutes: 504,
        periods: [{ period: "AFTER", start: "12:23", end: "17:24", minutes: 301, maxMinutes: 300 }],
      },
    ]);
    // Cada linha diz de quem é, para quem importa; o texto dos avisos continua sem dados pessoais.
    expect(issues.map(({ line, registration, name }) => [line, registration, name])).toEqual([
      [5, "0017", "Pessoa sintética 1"],
      [6, "0061", "Pessoa sintética 2"],
    ]);
    expect([error.message, ...issues.map(issue => issue.message)].join(" ")).not.toMatch(/0017|0061|Pessoa sintética/i);
    expect(mocks.save).not.toHaveBeenCalled();

    const invalidMarkParts = unzipSync(file);
    const sheet = "xl/worksheets/sheet1.xml";
    invalidMarkParts[sheet] = strToU8(strFromU8(invalidMarkParts[sheet]).replace(/(<c r="[A-Z]+5"[^>]*><is><t[^>]*>)T(<\/t>)/, "$1INCORRETO$2"));
    const mixed = await POST(scheduleUpload(Uint8Array.from(zipSync(invalidMarkParts)), command));
    expect(mixed.status).toBe(422);
    const mixedError = (await mixed.json()).error;
    const mixedIssues = scheduleWorkbookDiagnosticsSchema.parse(mixedError.details).issues;
    expect(mixedIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ line: 5, message: expect.stringContaining("Marcação não reconhecida") }),
        expect.objectContaining({ line: 6, periods: expect.arrayContaining([expect.objectContaining({ period: "AFTER" })]) }),
      ]),
    );
    expect(mocks.save).not.toHaveBeenCalled();

    mocks.catalog.mockResolvedValue({ code: 1510, archivedAt: null });
    const corrected = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(current, "both")), command));
    expect(corrected.status, JSON.stringify(await corrected.clone().json())).toBe(200);
    expect((await corrected.json()).preview).toMatchObject({ people: 2, newShifts: [], clockChanges: 0 });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("com allowPartial importa as linhas corretas, deixa a linha com erro de fora e a mostra na prévia", async () => {
    const current = scheduleFixture();
    const date = "2026-12-15";
    const original = current.input.shifts[0];
    original.segments = [
      { kind: "WORK", start: 480, end: 780 },
      { kind: "BREAK", start: 780, end: 840 },
      { kind: "WORK", start: 840, end: 1044 },
    ];
    current.input.employees = ["0017", "0061"].map((registration, index) => ({
      ...newEmployee(42, original.id),
      id: `p${index + 1}`,
      registration,
      name: `Pessoa sintética ${index + 1}`,
      sector: "Caixa",
      role: "Operador",
      activeFrom: date,
      activeUntil: date,
      scheduleMode: "TIMED",
    }));
    current.input.assignments = current.input.employees.map(person => ({
      employeeId: person.id,
      date,
      kind: "WORK",
      shiftId: original.id,
      locked: false,
    }));
    mocks.workspace.mockResolvedValue(current);
    mocks.catalog.mockResolvedValue({ code: 1510, archivedAt: null });
    const parts = unzipSync(Uint8Array.from(exportEscalaXlsx(current, "both")));
    const sheet = "xl/worksheets/sheet1.xml";
    parts[sheet] = strToU8(strFromU8(parts[sheet]).replace(/(<c r="[A-Z]+5"[^>]*><is><t[^>]*>)T(<\/t>)/, "$1INCORRETO$2"));
    const file = Uint8Array.from(zipSync(parts));

    const blocked = await POST(scheduleUpload(file, command));
    expect(blocked.status).toBe(422);
    expect(scheduleWorkbookDiagnosticsSchema.parse((await blocked.json()).error.details).issues.map(issue => issue.line)).toEqual([5]);

    const partial = await POST(scheduleUpload(file, { ...command, allowPartial: true }));
    expect(partial.status, await partial.clone().text()).toBe(200);
    const { preview } = await partial.json();
    expect(preview.people).toBe(1);
    const ignored = scheduleWorkbookDiagnosticsSchema.parse(preview.ignoredRows);
    expect(ignored.issues).toEqual([expect.objectContaining({ line: 5, message: expect.stringContaining("Marcação não reconhecida") })]);
    expect(ignored.issues[0]).toMatchObject({ registration: "0017", name: "Pessoa sintética 1" });
    expect(ignored.issues[0].message).not.toMatch(/0017|Pessoa sintética/);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("identifica a linha e a semana que contêm seis dias de trabalho mesmo com horários válidos", async () => {
    const current = scheduleFixture(),
      shiftId = current.input.shifts[0].id;
    current.input.employees = [
      {
        ...newEmployee(42, shiftId),
        id: "p1",
        registration: "7618",
        name: "Pessoa confidencial",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-12-13",
        activeUntil: "2026-12-19",
        scheduleMode: "TIMED",
      },
    ];
    const source = structuredClone(current);
    source.input.assignments = [
      { employeeId: "p1", date: "2026-12-13", kind: "OFF", locked: false },
      ...[14, 15, 16, 17, 18, 19].map(date => ({ employeeId: "p1", date: `2026-12-${date}`, kind: "WORK" as const, shiftId, locked: false })),
    ];
    mocks.workspace.mockResolvedValue(current);
    const response = await POST(scheduleUpload(Uint8Array.from(exportEscalaXlsx(source, "both")), command));
    expect(response.status).toBe(422);
    const { error } = await response.json();
    expect(error.code).toBe("ESCALA_WORKBOOK_CONFLICT");
    const { issues } = scheduleWorkbookDiagnosticsSchema.parse(error.details);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      line: 5,
      checks: expect.arrayContaining([
        expect.objectContaining({
          source: "FILE",
          title: "Distribuição da semana 5×2",
          message: expect.stringMatching(/13\/12\/2026 a 19\/12\/2026.+6 dias de trabalho.+5 dias de trabalho/),
        }),
      ]),
    });
    expect(issues[0]).toMatchObject({ registration: "7618", name: "Pessoa confidencial" });
    expect([error.message, ...(issues[0].checks ?? []).map(check => check.message)].join(" ")).not.toMatch(/7618|Pessoa confidencial/);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("applies a preview when the retired clock belongs only to a protected day", async () => {
    const current = scheduleFixture(),
      shiftId = current.input.shifts[0].id,
      date = "2026-12-18";
    current.input.employees = [
      {
        ...newEmployee(42, shiftId),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: date,
        scheduleMode: "TIMED",
      },
    ];
    const protectedDay: EscalaAssignment = { employeeId: "p1", date, kind: "WORK", shiftId, locked: true };
    current.input.assignments = [protectedDay];
    const source = structuredClone(current);
    source.input.scheduleWorkbookDates = [date];
    const file = Uint8Array.from(exportEscalaXlsx(source, "rest"));
    await useRealWorkbookSave(current);
    mocks.catalog.mockResolvedValue({ code: 1501, archivedAt: new Date("2026-12-20") });

    const previewResponse = await POST(scheduleUpload(file, command));
    expect(previewResponse.status, await previewResponse.clone().text()).toBe(200);
    const { preview } = await previewResponse.json();
    expect(preview).toMatchObject({ clockChanges: 0, newShifts: [], dateRanges: [{ from: date, to: date }] });
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace.input.assignments).toEqual([protectedDay]);
    expect(workbookDb.escalaRevision.create).toHaveBeenCalledOnce();
    expect(mocks.catalogBatch).toHaveBeenCalledTimes(2);
  });

  it("confere os dois códigos no mesmo lote e não grava se um for arquivado sob a trava", async () => {
    const current = scheduleFixture(),
      shiftId = current.input.shifts[0].id,
      date = "2026-12-15";
    current.input.employees = ["0001", "0002"].map((registration, index) => ({
      ...newEmployee(42, shiftId),
      id: `p${index + 1}`,
      registration,
      name: `Pessoa sintética ${index + 1}`,
      sector: "Caixa",
      role: "Operador",
      activeFrom: date,
      activeUntil: date,
      scheduleMode: "TIMED",
    }));
    current.input.assignments = current.input.employees.map(person => ({
      employeeId: person.id,
      date,
      kind: "WORK",
      shiftId,
      locked: false,
    }));
    const source = structuredClone(current);
    source.input.scheduleWorkbookDates = [date];
    const clocks = [540, 600].map((start, index) => ({
      code: 1501 + index,
      firstIn: start,
      firstOut: start + 240,
      secondIn: start + 300,
      secondOut: start + 564,
      archivedAt: null,
    }));
    source.input.shifts = clocks.map(({ firstIn, firstOut, secondIn, secondOut }, index) => ({
      id: `s${index + 1}`,
      name: `Horário ${index + 1}`,
      segments: [
        { kind: "WORK", start: firstIn, end: firstOut },
        { kind: "BREAK", start: firstOut, end: secondIn },
        { kind: "WORK", start: secondIn, end: secondOut },
      ],
    }));
    source.input.employees.forEach((person, index) => {
      person.shiftIds = [source.input.shifts[index].id];
    });
    source.input.assignments.forEach((day, index) => {
      day.shiftId = source.input.shifts[index].id;
    });
    const file = Uint8Array.from(exportEscalaXlsx(source, "both"));
    await useRealWorkbookSave(current);
    mocks.catalogBatch
      .mockResolvedValueOnce(clocks)
      .mockResolvedValueOnce(clocks)
      .mockResolvedValueOnce([clocks[0], { ...clocks[1], archivedAt: new Date("2026-12-20") }]);
    const reviewed = await POST(scheduleUpload(file, command));
    expect(reviewed.status, await reviewed.clone().text()).toBe(200);
    const { preview } = await reviewed.json();
    expect(preview.clockChanges).toBe(2);
    const applied = await POST(scheduleUpload(file, { ...command, action: "APPLY", previewId: preview.previewId, confirmNewShifts: false }));
    expect(applied.status, await applied.clone().text()).toBe(409);
    expect(await applied.json()).toMatchObject({ error: { code: "ESCALA_WORKBOOK_STALE" } });
    expect(mocks.catalogBatch.mock.calls.map(([query]) => query.where.OR.length)).toEqual([2, 2, 2]);
    expect(workbookDb.$executeRaw.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.catalogBatch.mock.invocationCallOrder.at(-1) as number);
    expect(workbookDb.escalaWorkspace.updateMany).not.toHaveBeenCalled();
    expect(workbookDb.escalaRevision.create).not.toHaveBeenCalled();
  });

  it("rejects an archived workbook clock and restores the same permanent code after a new preview", async () => {
    const current = scheduleFixture(),
      shiftId = current.input.shifts[0].id;
    current.input.employees = [
      {
        ...newEmployee(42, shiftId),
        id: "p1",
        registration: "0001",
        name: "Pessoa sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-12-01",
        scheduleMode: "TIMED",
      },
    ];
    current.input.assignments = [{ employeeId: "p1", date: "2026-12-18", kind: "WORK", shiftId, locked: false }];
    const parts = unzipSync(exportEscalaXlsx(current, "both")),
      part = "xl/worksheets/sheet1.xml";
    parts[part] = strToU8(
      strFromU8(parts[part]).replace(/<col min="(\d+)"[^>]*\/>/g, (tag, value) => {
        const column = Number(value);
        return column >= 6 && column <= 36 && column !== 23 ? tag.replace("/>", ' hidden="1"/>') : tag;
      }),
    );
    const file = Uint8Array.from(zipSync(parts));
    mocks.workspace.mockResolvedValue(current);
    mocks.catalog.mockResolvedValue({ code: 1501, archivedAt: null });
    const before = await POST(scheduleUpload(file, command));
    expect(before.status, JSON.stringify(await before.clone().json())).toBe(200);
    const { preview } = await before.json();
    expect(mocks.catalogBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [{ firstIn: 480, firstOut: 720, secondIn: 780, secondOut: 1044 }] },
      }),
    );

    mocks.catalog.mockResolvedValue({ code: 1501, archivedAt: new Date("2026-12-20") });
    const apply = { ...command, action: "APPLY", confirmNewShifts: false } as const;
    const stale = await POST(scheduleUpload(file, { ...apply, previewId: preview.previewId }));
    expect(stale.status).toBe(422);
    const archiveError = (await stale.json()).error;
    expect(archiveError.code).toBe("ESCALA_WORKBOOK_CONTENT");
    expect(JSON.stringify(archiveError)).toContain("código 1501");
    expect(mocks.save).not.toHaveBeenCalled();

    mocks.catalog.mockResolvedValue({ code: 1501, archivedAt: null });
    const refreshed = await POST(scheduleUpload(file, command));
    expect(refreshed.status).toBe(200);
    const { preview: refreshedPreview } = await refreshed.json();
    mocks.save.mockImplementation(async (_actor, _id, revision: number, input: EscalaInput) => ({ ...current, revision: revision + 1, input }));
    const applied = await POST(scheduleUpload(file, { ...apply, previewId: refreshedPreview.previewId }));
    expect(applied.status, JSON.stringify(await applied.clone().json())).toBe(200);
    const { workspace } = await applied.json();
    expect(workspace.input.employees[0].manualShiftOverrides).toEqual(
      expect.arrayContaining([expect.objectContaining({ catalogCode: 1501, markings: ["08:00", "12:00", "13:00", "17:24"] })]),
    );
  });
});

describe("/api/escalas/import", () => {
  it("previews optional real-layout FPHI105 dates for the current branch/team without persistence or medical fields", async () => {
    const response = await POST(upload(absenceReport, "FPHI105.CSV", "text/csv", absenceFields));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const { preview } = await response.json();
    expect(preview.counts).toMatchObject({ totalRows: 1, matchedRows: 1, days: 3, employees: 1 });
    expect(preview.assignments).toEqual([2, 3, 4].map(day => ({ employeeId: "p1", date: `2026-11-0${day}`, kind: "ABSENCE" })));
    expect(preview.issues).toEqual([]);
    expect(JSON.stringify(preview)).not.toMatch(/MEDICAL|Pessoa|Operador|2020|999/);
  });
  it("keeps branch authorization for optional absence previews", async () => {
    if (mocks.session) mocks.session.user.role = "OPERATOR";
    mocks.grant.mockResolvedValue(null);
    expect((await POST(upload(absenceReport, "FPHI105.CSV", "text/csv", absenceFields))).status).toBe(403);
  });
  it("rejects invalid absence horizons, snapshots, purposes and non-CSV uploads", async () => {
    for (const fields of [
      { ...absenceFields, endDate: "2026-12-07" },
      { ...absenceFields, endDate: "2026-02-30" },
      { ...absenceFields, employees: "{}" },
      { ...absenceFields, employees: "[" },
      { ...absenceFields, employees: JSON.stringify([{ id: "p1", registration: "1", name: "unneeded" }]) },
      { ...absenceFields, purpose: "OTHER" },
    ]) {
      expect((await POST(upload(absenceReport, "FPHI105.CSV", "text/csv", fields))).status).toBe(400);
    }
    const wrongFormat = await POST(upload(absenceReport, "FPHI105.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", absenceFields));
    expect(wrongFormat.status).toBe(415);
    expect((await wrongFormat.json()).error).toMatchObject({
      code: "ESCALA_IMPORT_TYPE",
      message: "Envie o relatório de afastamentos (FPHI105) em CSV.",
    });
    expect((await POST(upload("unknown", "FPHI105.CSV", "text/csv", absenceFields))).status).toBe(400);
  });
  it("previews one complete FPRE136 CSV with only the authorized branch and retains employees without schedules", async () => {
    const report =
      '0001,-,Empresa,Pág.:,1\nQuadro de Horários\n,Nome,Cargo,Horário\n"02.01 , ICARAIMA, ADMINISTRATIVO"\n' +
      "Horário:,0011,-,Sem horário\n1,-,Pessoa Sintética,Operador,00:00,-,00:00,00:00,-,00:00\n" +
      'Sábado:,00:00,-,00:00,00:00,-,00:00,00:00,0011\n"06.02 , BIG, LOJA"\n2,-,Outra ' +
      "Pessoa,Operador,07:00,-,11:00,13:00,-,16:20\nSábado:,07:00,-,11:00,13:00,-,16:20,07:00,0026";
    const response = await POST(upload(report, "FPRE136.CSV"));
    expect(response.status).toBe(200);
    const { preview } = await response.json();
    expect(preview.report).toMatchObject({ branchCode: "02", sourceEmployees: 2, otherBranchesExcluded: 1, missingSchedule: 0 });
    expect(preview.employees).toHaveLength(1);
    expect(preview.employees[0]).toMatchObject({
      registration: "1",
      activeFrom: "",
      planningEnabled: true,
      scheduleMode: "UNTIMED",
      shiftIds: [],
      sundayRestRule: "PROTECTIVE",
    });
    expect(preview.issues).toEqual([]);
    expect(preview.shifts).toEqual([]);
    expect(JSON.stringify(preview)).not.toContain("Outra Pessoa");
  });
  it("downloads a private explicit template and previews real CSV without persistence", async () => {
    const template = await GET();
    expect(template.status).toBe(200);
    expect(template.headers.get("cache-control")).toBe("private, no-store");
    expect(await template.text()).toContain("Admissao");
    const response = await POST(upload());
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.preview.employees[0]).toMatchObject({ registration: "0001", activeFrom: "2020-01-01", historyKnown: false });
    expect(result.preview.shifts[0].segments).toHaveLength(3);
    expect(result.preview.issues).toEqual([]);
  });
  it("does not offer either duplicate CSV registration for application through the API preview", async () => {
    const csv = [
      "Matricula;Nome;Setor;Cargo;CargaSemanal;Horarios;Admissao",
      "0001;Pessoa primeira;Caixa;Operador;42;08:00-12:00 / 13:00-17:24;2020-01-01",
      " 0001 ;Pessoa segunda;Caixa;Operador;42;09:00-12:00 / 13:00-17:24;2020-01-01",
      "0002;Pessoa distinta;Loja;Operador;42;07:00-11:00 / 12:00-16:24;2020-01-01",
    ].join("\n");
    const response = await POST(upload(csv));
    expect(response.status).toBe(200);
    const { preview } = (await response.json()) as {
      preview: {
        totalRows: number;
        employees: { registration: string }[];
        shifts: unknown[];
        issues: { line: number; message: string }[];
        replacement: { rejectedRows: number };
      };
    };
    expect(preview.totalRows).toBe(3);
    expect(preview.replacement.rejectedRows).toBe(2);
    expect(preview.employees.map(person => person.registration)).toEqual(["0002"]);
    expect(preview.shifts).toHaveLength(1);
    expect(preview.issues.map(issue => issue.line)).toEqual([2, 3]);
    expect(preview.issues.every(issue => issue.message.includes("duplicada"))).toBe(true);
  });

  it("rejects operators without branch permission before processing personal cells", async () => {
    if (mocks.session) mocks.session.user.role = "OPERATOR";
    mocks.grant.mockResolvedValue(null);
    const response = await POST(upload());
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("ESCALA_BRANCH_FORBIDDEN");
  });
  it("rejects spreadsheet impostors and unsupported file types", async () => {
    const impostor = await POST(upload("not-a-zip", "base.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"));
    expect(impostor.status).toBe(400);
    expect((await impostor.json()).error).toMatchObject({
      code: "XLSX_UNSAFE",
      message: "Não foi possível ler a planilha. Exporte de novo ou use o modelo de equipe.",
    });
    expect((await POST(upload("data", "base.xls", "application/vnd.ms-excel"))).status).toBe(415);
  });
  it.each([
    ["", "O arquivo está vazio. Exporte de novo e selecione o novo arquivo."],
    ["x".repeat(513 * 1024), "O arquivo passa de 512 KB. Exporte um arquivo menor."],
  ])("tells the reader how to fix an invalid file size (case %#)", async (contents, message) => {
    const response = await POST(upload(contents));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatchObject({ code: "ESCALA_IMPORT_FILE", message });
  });
  it("rejects invalid options, unknown layouts, oversized uploads and missing sessions", async () => {
    expect(
      (await POST(upload(ESCALA_IMPORT_TEMPLATE, "base.csv", "text/csv", { branchCode: "2", startDate: "2026-02-30", defaultWeeklyHours: "42" }))).status,
    ).toBe(400);
    expect((await POST(upload("FPRE131\nDados"))).status).toBe(400);
    expect((await POST(upload("x".repeat(513 * 1024)))).status).toBe(400);
    mocks.session = null;
    expect((await GET()).status).toBe(401);
    expect((await POST(upload())).status).toBe(401);
    expect(DELETE().status).toBe(405);
  });
});
