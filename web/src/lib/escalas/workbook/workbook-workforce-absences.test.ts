import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import type { Prisma } from "@/generated/prisma/client";
import { addWorkbookWorkforceAbsences, applyEscalaWorkforceFphi105, escalaWorkforceSnapshotSchema } from "../workforce/global-workforce-domain";
import { assertNoTrainingAbsenceOverlap } from "../training/training-absence-guard.server";
import type { EscalaWorkspace } from "../types";
import {
  assertWorkbookAbsenceProjection,
  persistWorkbookWorkforceAbsences,
  prepareLocalWorkbookAbsences,
  prepareWorkbookWorkforceAbsences,
  verifyWorkbookWorkforceAbsences,
  type WorkbookAbsenceEvent,
} from "./workbook-workforce-absences";

const db = vi.hoisted(() => ({
  escalaWorkforce: { findUnique: vi.fn(), updateMany: vi.fn() },
  escalaWorkspace: { findFirst: vi.fn(), findMany: vi.fn() },
  auditLog: { create: vi.fn() },
  $executeRaw: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
const transaction = db as unknown as Prisma.TransactionClient;
const actor = { tenantId: "tenant", userId: "operator", admin: false };
const first = "2026-12-24",
  holiday = "2026-12-25",
  last = "2026-12-26";
const dates = [first, holiday, last];
const event: WorkbookAbsenceEvent = { employeeId: "local", startDate: first, endDate: null, reason: "VACATION" };

function fixture() {
  const input = newInput("02", "Filial de teste", "2026-12", 42);
  const shift = input.shifts[0];
  const employee = {
    ...newEmployee(42, shift.id),
    id: "local",
    registration: "0007",
    name: "Pessoa sintética",
    role: "Operador",
    sector: "Loja",
    activeFrom: "2026-01-01",
  };
  input.policy.calendarMode = "MANUAL";
  input.policy.holidayDates = [holiday];
  input.policy.closedDates = [holiday];
  input.policy.paidHolidayDates = [holiday];
  input.employees = [employee];
  input.assignments = [
    { employeeId: employee.id, date: first, kind: "WORK", shiftId: shift.id, locked: false },
    { employeeId: employee.id, date: holiday, kind: "HOLIDAY", locked: true },
    { employeeId: employee.id, date: last, kind: "OFF", locked: false },
    { employeeId: employee.id, date: "2026-12-27", kind: "OFF", locked: false },
  ];
  const workspace = { id: "draft", revision: 4, status: "DRAFT", input } satisfies Pick<EscalaWorkspace, "id" | "revision" | "status" | "input">;
  const snapshot = escalaWorkforceSnapshotSchema.parse({
    version: 1,
    people: [{ branchCode: "02", employee: { ...employee, id: "official" }, dismissedFrom: null }],
    catalogs: [{ branchCode: "02", shifts: [shift] }],
    absences: [],
  });
  db.escalaWorkforce.findUnique.mockResolvedValue({ revision: 6, snapshot });
  return { workspace, snapshot };
}

function trainingPeer(overnight = false) {
  const input = newInput("08", "Filial de destino sintética", "2027-01", 40);
  input.trainingTransfers = [
    {
      id: "transfer",
      direction: "INBOUND",
      peerWorkspaceId: "source",
      peerBranchCode: "02",
      employeeId: "local",
      employeeName: "Pessoa sintética",
      registration: "0007",
      startDate: "2027-01-05",
      endDate: "2027-01-07",
      days: [
        { date: "2027-01-05", kind: "WORK", clockLabel: "08:00–16:00", paidMinutes: 480, ...(overnight ? { overnight: true } : {}) },
        { date: "2027-01-06", kind: "OFF" },
        { date: "2027-01-07", kind: "HOLIDAY" },
      ],
    },
  ];
  return { branchCode: "08", revision: 8, revisions: [{ revision: 8, status: "DRAFT", input }] };
}

beforeEach(() => {
  vi.resetAllMocks();
  db.escalaWorkspace.findFirst.mockResolvedValue({ workforceState: { baseRevision: 6, managedAbsenceKeys: [], managedEmploymentEnds: [] } });
  db.escalaWorkspace.findMany.mockResolvedValue([]);
  db.escalaWorkforce.updateMany.mockResolvedValue({ count: 1 });
});

describe("lançamento XLSX vinculado à Base Global", () => {
  it("projects the confirmed interval only in imported days and stores its official origin without touching Christmas", async () => {
    const { workspace } = fixture();
    const before = structuredClone(workspace.input);
    const preview = await prepareWorkbookWorkforceAbsences(actor, workspace, [event], dates);
    expect(preview.input.assignments).toEqual([
      { employeeId: "local", date: first, kind: "ABSENCE", absenceReason: "VACATION" },
      { employeeId: "local", date: holiday, kind: "HOLIDAY", locked: true },
      { employeeId: "local", date: last, kind: "ABSENCE", absenceReason: "VACATION" },
      { employeeId: "local", date: "2026-12-27", kind: "OFF", locked: false },
    ]);
    expect(workspace.input).toEqual(before);
    expect(db.escalaWorkforce.updateMany).not.toHaveBeenCalled();
    expect(db.escalaWorkforce.findUnique).toHaveBeenCalledWith({ where: { tenantId: "tenant" }, select: { revision: true, snapshot: true } });
    const candidate = { ...preview.input, scheduleWorkbookDates: dates };
    if (!preview.intent) throw new Error("A prévia precisa da intenção da Base Global.");
    const checked = await verifyWorkbookWorkforceAbsences(transaction, actor, workspace, candidate, preview.intent);
    expect(checked.state).toEqual({
      baseRevision: 7,
      managedAbsenceKeys: [
        ["local", first],
        ["local", last],
      ],
      managedEmploymentEnds: [],
    });
    expect(checked.snapshot.absences).toEqual([{ registration: "0007", startDate: first, endDate: null, reason: "VACATION", source: "MANUAL" }]);
    await persistWorkbookWorkforceAbsences(transaction, actor, "02", checked);
    expect(db.escalaWorkforce.updateMany).toHaveBeenCalledWith({
      where: { tenantId: "tenant", revision: 6 },
      data: { revision: 7, snapshot: checked.snapshot },
    });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: {
        userId: "operator",
        action: "IMPORT_WORKBOOK_ABSENCES",
        entity: "EscalaWorkforce",
        entityId: "tenant",
        metadata: { branchCode: "02", previousRevision: 6, revision: 7, count: 1 },
      },
    });
  });

  it("rejects protected days, overlap with another event and a published peer", async () => {
    const { workspace, snapshot } = fixture();
    const updated = structuredClone(workspace);
    updated.input.assignments[0].locked = true;
    await expect(prepareWorkbookWorkforceAbsences(actor, updated, [event], dates)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_CONFLICT" });
    db.escalaWorkforce.findUnique.mockResolvedValueOnce({
      revision: 6,
      snapshot: { ...snapshot, absences: [{ registration: "0007", startDate: last, endDate: last, source: "FPHI105" }] },
    });
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace, [event], dates)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_CONFLICTING_ABSENCE" });
    db.escalaWorkspace.findMany.mockResolvedValueOnce([{ revisions: [{ input: workspace.input }] }]);
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace, [event], dates)).rejects.toMatchObject({ code: "ESCALA_ABSENCE_CONFLICT" });
    expect(db.escalaWorkforce.updateMany).not.toHaveBeenCalled();
  });

  it("não deixa uma vizinha reaberta como rascunho continuar bloqueando o afastamento", async () => {
    const { workspace } = fixture();
    // The old publication stays in the history; only the workspace status says it was reopened.
    db.escalaWorkspace.findMany.mockImplementation(async ({ where }: { where: { status?: string; revisions?: { some: { status?: string } } } }) =>
      where.revisions?.some.status === "PUBLISHED" && where.status !== "PUBLISHED" ? [{ revisions: [{ input: workspace.input }] }] : [],
    );
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace, [event], dates)).resolves.toBeDefined();
  });

  it("lança o afastamento sobre trabalho com horário escolhido à mão e mantém a escolha para o retorno", async () => {
    const { workspace } = fixture();
    const person = workspace.input.employees[0];
    person.manualShiftOverrides = [
      { catalogCode: null, shiftId: person.shiftIds[0], markings: ["08:00", "12:00", "14:00", "18:24"], effectiveFrom: first, effectiveUntil: last },
    ];
    person.manualShiftByDate = { [first]: person.shiftIds[0], [last]: person.shiftIds[0] };
    const preview = await prepareWorkbookWorkforceAbsences(actor, workspace, [event], dates);
    expect(preview.input.assignments.filter(day => day.kind === "ABSENCE").map(day => day.date)).toEqual([first, last]);
    expect(preview.input.employees[0].manualShiftOverrides).toEqual(person.manualShiftOverrides);
  });

  it("diz a matrícula, os dias e como destravar quando o dia está fixado na grade", async () => {
    const { workspace } = fixture();
    workspace.input.assignments[0].locked = true;
    workspace.input.assignments[2].locked = true;
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace, [event], dates)).rejects.toMatchObject({
      code: "ESCALA_ABSENCE_CONFLICT",
      message:
        "Matrícula 0007, 24/12/2026, 26/12/2026: O dia está fixado na grade. Abra o dia e use “Retirar proteção deste dia”. Nenhum afastamento foi alterado.",
    });
  });

  it("dia sem marca de fixação: o administrador lança o afastamento e o operador é avisado", async () => {
    const { workspace } = fixture();
    delete workspace.input.assignments[0].locked;
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace, [event], dates)).rejects.toMatchObject({
      message: expect.stringContaining("Só um administrador"),
    });
    const prepared = await prepareWorkbookWorkforceAbsences({ ...actor, admin: true }, workspace, [event], dates);
    expect(prepared.input.assignments[0]).toMatchObject({ date: first, kind: "ABSENCE" });
  });

  it("keeps an official beginning before the import window and rejects absence before the employment", async () => {
    const { workspace } = fixture();
    const earlier = { ...event, startDate: "2026-12-20", endDate: first };
    const prepared = await prepareWorkbookWorkforceAbsences(actor, workspace, [earlier], dates);
    expect(prepared.input.assignments.filter(day => day.kind === "ABSENCE")).toEqual([
      { employeeId: "local", date: first, kind: "ABSENCE", absenceReason: "VACATION" },
    ]);
    if (!prepared.intent) throw new Error("A prévia precisa da intenção da Base Global.");
    const checked = await verifyWorkbookWorkforceAbsences(transaction, actor, workspace, { ...prepared.input, scheduleWorkbookDates: dates }, prepared.intent);
    expect(checked.snapshot.absences[0]).toMatchObject({ startDate: "2026-12-20", endDate: first });
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace, [{ ...earlier, startDate: "2025-12-31" }], dates)).rejects.toMatchObject({
      code: "ESCALA_ABSENCE_EMPLOYEE",
    });
  });

  it("checks the full absence in preview and transaction, including training outside all XLSX columns", async () => {
    const { workspace } = fixture();
    const range = { ...event, endDate: "2027-01-05" };
    db.escalaWorkspace.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([trainingPeer()]);
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace, [range], dates)).rejects.toMatchObject({
      code: "ESCALA_TRAINING_ABSENCE_OVERLAP",
      message: expect.stringContaining("05/01/2027"),
    });

    const preview = await prepareWorkbookWorkforceAbsences(actor, workspace, [range], dates);
    if (!preview.intent) throw new Error("A prévia precisa da intenção da Base Global.");
    db.escalaWorkspace.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([trainingPeer()]);
    await expect(
      verifyWorkbookWorkforceAbsences(
        transaction,
        actor,
        workspace,
        {
          ...preview.input,
          scheduleWorkbookDates: dates,
        },
        preview.intent,
      ),
    ).rejects.toMatchObject({ code: "ESCALA_TRAINING_ABSENCE_OVERLAP" });
    expect(db.escalaWorkforce.updateMany).not.toHaveBeenCalled();
  });

  it("uses a current draft and exact registration and ignores non-working days unless occupied after midnight", async () => {
    const same = { registration: "0007", startDate: "2027-01-06", endDate: "2027-01-07" };
    db.escalaWorkspace.findMany.mockResolvedValueOnce([trainingPeer()]);
    await expect(assertNoTrainingAbsenceOverlap(transaction, "tenant", [same])).resolves.toBeUndefined();
    expect(db.escalaWorkspace.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: "tenant", status: "DRAFT", startDate: { lte: "2027-01-07" } }),
      }),
    );
    const night = trainingPeer(true);
    db.escalaWorkspace.findMany.mockResolvedValueOnce([night]);
    await expect(assertNoTrainingAbsenceOverlap(transaction, "tenant", [same])).rejects.toMatchObject({
      code: "ESCALA_TRAINING_ABSENCE_OVERLAP",
      message: expect.stringContaining("06/01/2027"),
    });
    db.escalaWorkspace.findMany.mockResolvedValueOnce([night]);
    await expect(assertNoTrainingAbsenceOverlap(transaction, "tenant", [{ ...same, registration: "7" }])).resolves.toBeUndefined();
    db.escalaWorkspace.findMany.mockResolvedValueOnce([
      { ...night, revisions: [{ ...night.revisions[0], input: { ...night.revisions[0].input, trainingTransfers: undefined } }] },
    ]);
    await expect(assertNoTrainingAbsenceOverlap(transaction, "tenant", [same])).resolves.toBeUndefined();
  });

  it("rejects stale Base Global, CAS failure and any changed ABSENCE payload", async () => {
    const { workspace, snapshot } = fixture();
    const preview = await prepareWorkbookWorkforceAbsences(actor, workspace, [event], dates);
    if (!preview.intent) throw new Error("A prévia precisa da intenção da Base Global.");
    const candidate = { ...preview.input, scheduleWorkbookDates: dates };
    const forged = { ...candidate, assignments: candidate.assignments.slice(1) };
    await expect(verifyWorkbookWorkforceAbsences(transaction, actor, workspace, forged, preview.intent)).rejects.toMatchObject({
      code: "ESCALA_PROTECTED_INPUT",
    });
    db.escalaWorkforce.findUnique.mockResolvedValueOnce({ revision: 7, snapshot });
    db.escalaWorkspace.findFirst.mockResolvedValueOnce({ workforceState: { baseRevision: 7, managedAbsenceKeys: [], managedEmploymentEnds: [] } });
    await expect(verifyWorkbookWorkforceAbsences(transaction, actor, workspace, candidate, preview.intent)).rejects.toMatchObject({
      code: "ESCALA_WORKBOOK_STALE",
    });
    const checked = await verifyWorkbookWorkforceAbsences(transaction, actor, workspace, candidate, preview.intent);
    db.escalaWorkforce.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(persistWorkbookWorkforceAbsences(transaction, actor, "02", checked)).rejects.toMatchObject({ code: "ESCALA_WORKBOOK_STALE" });
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it("retains previous reason and accepts a legacy snapshot without reasons", () => {
    const { snapshot } = fixture();
    const legacy = escalaWorkforceSnapshotSchema.parse({
      ...snapshot,
      absences: [{ registration: "0007", startDate: first, endDate: null, source: "FPHI105" }],
    });
    expect(legacy.absences[0].reason).toBeUndefined();
    const record = { registration: "0007", startDate: first, endDate: null, reason: "VACATION" as const };
    const recorded = addWorkbookWorkforceAbsences(snapshot, [record]);
    expect(addWorkbookWorkforceAbsences(recorded.snapshot, [record])).toEqual({ snapshot: recorded.snapshot, added: [] });
    const updated = applyEscalaWorkforceFphi105(recorded.snapshot, [{ registration: "0007", startDate: first, endDate: last }]);
    expect(updated.absences).toEqual([{ ...record, endDate: last, source: "FPHI105" }]);
  });

  it("requires a linked base for open absence and supports bounded local changes", async () => {
    const { workspace } = fixture();
    db.escalaWorkforce.findUnique.mockResolvedValue(null);
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace, [event], dates)).rejects.toMatchObject({
      code: "ESCALA_WORKBOOK_ABSENCE_REQUIRES_WORKFORCE",
    });
    const finite = { ...event, endDate: first };
    await expect(prepareWorkbookWorkforceAbsences(actor, workspace, [finite], dates)).resolves.toEqual({ input: workspace.input });
    const local = prepareLocalWorkbookAbsences(workspace.input, [finite], dates, false);
    expect(local.input.assignments).toContainEqual({ employeeId: "local", date: first, kind: "ABSENCE", absenceSource: "MANUAL", absenceReason: "VACATION" });
    expect(local.edits[0].changedDates).toEqual(new Set([first]));
    expect(prepareLocalWorkbookAbsences(local.input, [finite], dates, false).edits).toEqual([]);
    expect(() => assertWorkbookAbsenceProjection(local.input, workspace.input)).toThrow("afastamentos conferidos");
    expect(() => prepareLocalWorkbookAbsences(workspace.input, [{ ...event, endDate: last }], dates, false)).toThrow("feriado");
  });
});
