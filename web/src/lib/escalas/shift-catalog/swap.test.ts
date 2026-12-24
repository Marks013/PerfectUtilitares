import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSheet } from "read-excel-file/node";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { applyTurnoSwap, previewTurnoSwap } from "./swap";
import type { EscalaAssignment, EscalaInput, EscalaWorkspace } from "../types";
import { assertEscalaOperationalInput } from "../policy/operational-input-policy";
import { escalaInputSchema } from "../schema";
import { buildEscalaSchedule } from "../presentation/presentation";
import { exportEscalaPdf, exportEscalaXlsx } from "../export/export";
vi.mock("../access/access", async original => ({ ...(await original<typeof import("../access/access")>()), requireEscalaCapability: async () => undefined }));

const state = vi.hoisted(() => ({
  get: vi.fn(),
  parse: vi.fn(),
  save: vi.fn(),
  approval: vi.fn(),
  entry: vi.fn(),
  oldCode: vi.fn(),
  validate: vi.fn(),
  validator: vi.fn(),
}));
vi.mock("../workspace/service", () => ({ getEscala: state.get, parseEscalaInput: state.parse, saveEscala: state.save }));
vi.mock("../policy/approved-policy-service", () => ({ loadEscalaApproval: state.approval }));
vi.mock("../validation/validation", () => ({ validateEscala: state.validate }));
vi.mock("./catalog", () => ({ getActiveTurnoCatalogEntry: state.entry, findTurnoCatalogCode: state.oldCode }));
vi.mock("./validator-registered-clocks", () => ({ getValidatorTurnoClock: state.validator }));

const actor = { userId: "u1", tenantId: "t1", admin: true };
const request = {
  workspaceId: "w1",
  expectedRevision: 3,
  employeeId: "e1",
  catalogCode: 1500,
  effectiveFrom: "2026-12-01",
  effectiveUntil: "2026-12-31",
};
function current(
  sourceSchedule?: unknown,
  assignments: EscalaAssignment[] = [
    { employeeId: "e1", date: "2026-12-01", kind: "WORK", shiftId: "old", locked: false },
    { employeeId: "e1", date: "2026-12-02", kind: "WORK", shiftId: "old", locked: true },
    { employeeId: "e1", date: "2026-12-03", kind: "ABSENCE" },
    { employeeId: "e1", date: "2026-12-04", kind: "OFF" },
    { employeeId: "e2", date: "2026-12-01", kind: "WORK", shiftId: "old", locked: false },
  ],
) {
  const employee = {
    id: "e1",
    registration: "0001",
    name: "Example",
    sector: "A",
    role: "R",
    weeklyHours: 40,
    shiftIds: ["old"],
    activeFrom: "2020-01-01",
    offMode: "VARIABLE",
    fixedOffDays: [],
    offPattern: "ANY",
    maxConsecutiveSundays: 1,
    preferredOffDays: [],
    historyKnown: false,
    history: [],
    ...(sourceSchedule ? { sourceSchedule } : {}),
  };
  return {
    id: "w1",
    revision: 3,
    status: "DRAFT",
    canEdit: true,
    input: {
      schemaVersion: 1,
      branchCode: "01",
      branchName: "Branch",
      startDate: "2026-11-30",
      endDate: "2027-01-03",
      defaultWeeklyHours: 40,
      timeZone: "America/Sao_Paulo",
      employees: [employee],
      policy: {
        source: "",
        reviewed: false,
        reviewedBy: "",
        validFrom: "2026-01-01",
        validUntil: "2027-12-31",
        weeklyLimit: 44,
        dailyLimitMinutes: 528,
        compensationAuthorized: false,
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
      shifts: [
        {
          id: "old",
          name: "old",
          segments: [
            { start: 480, end: 720, kind: "WORK" },
            { start: 720, end: 780, kind: "BREAK" },
            { start: 780, end: 1020, kind: "WORK" },
          ],
        },
      ],
      assignments,
      demands: [],
    },
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  state.get.mockResolvedValue(current());
  state.entry.mockResolvedValue({ code: 1500, markings: ["09:00", "13:00", "14:00", "18:00"], name: "09:00 13:00 14:00 18:00" });
  state.oldCode.mockResolvedValue(null);
  state.validator.mockResolvedValue(null);
  state.validate.mockReturnValue({ valid: true, issues: [] });
  state.parse.mockImplementation(value => value);
  state.save.mockResolvedValue({ id: "w1", revision: 4, status: "DRAFT" });
});

it("nega na prévia a troca de turno comum que mudaria a jornada de treinamento protegida", async () => {
  const date = "2026-12-02";
  const original = current(undefined, [{ employeeId: "e1", date, kind: "WORK", shiftId: "old", locked: true }]);
  const workspace = {
    ...original,
    input: {
      ...original.input,
      trainingTransfers: [
        {
          id: "treino",
          direction: "OUTBOUND",
          peerWorkspaceId: "w2",
          peerBranchCode: "02",
          employeeId: "e1",
          employeeName: "Example",
          registration: "0001",
          startDate: date,
          endDate: date,
          days: [{ date, kind: "WORK", clockLabel: "08:00–12:00 / 13:00–17:00", paidMinutes: 480, previousLocked: false }],
        },
      ],
    },
  };
  state.get.mockResolvedValue(workspace);
  const preview = await previewTurnoSwap(actor, request);
  expect(preview).toMatchObject({
    canApply: false,
    validationIssues: expect.arrayContaining([expect.objectContaining({ code: "ESCALA_TRAINING_PROTECTED" })]),
  });
  await expect(applyTurnoSwap(actor, { ...request, previewId: preview.previewId, confirm: true })).rejects.toMatchObject({ code: "TURNO_VALIDATION_FAILED" });
  expect(state.save).not.toHaveBeenCalled();
  expect(workspace.input.assignments[0]).toMatchObject({ shiftId: "old", locked: true });
});

it("preserva um trabalho protegido que impede restaurar a referência e não grava", async () => {
  const initial = current(undefined, [{ employeeId: "e1", date: "2026-12-14", kind: "WORK", shiftId: "catalog-1500", locked: true }]);
  const input = initial.input as EscalaInput;
  const command = {
    workspaceId: request.workspaceId,
    expectedRevision: request.expectedRevision,
    employeeId: request.employeeId,
    restoreReference: true as const,
    effectiveFrom: "2026-12-14",
    effectiveUntil: "2026-12-15",
  };
  input.shifts.push({
    id: "catalog-1500",
    name: "Alteração manual",
    segments: [
      { start: 540, end: 780, kind: "WORK" },
      { start: 780, end: 840, kind: "BREAK" },
      { start: 840, end: 1080, kind: "WORK" },
    ],
  });
  input.employees[0].manualShiftBaseIds = ["old"];
  input.employees[0].manualShiftOverrides = [
    {
      shiftId: "catalog-1500",
      catalogCode: 1500,
      markings: ["09:00", "13:00", "14:00", "18:00"],
      effectiveFrom: command.effectiveFrom,
      effectiveUntil: command.effectiveUntil,
    },
  ];
  input.employees[0].manualShiftByDate = { "2026-12-14": "catalog-1500", "2026-12-15": "catalog-1500" };
  state.get.mockResolvedValue(initial);
  const preview = await previewTurnoSwap(actor, command);
  expect(preview).toMatchObject({
    restoresReference: true,
    canApply: false,
    affected: [],
    preserved: [{ date: "2026-12-14", reason: "LOCKED" }],
    validationIssues: expect.arrayContaining([expect.objectContaining({ code: "TURNO_RESTORE_PROTECTED" })]),
  });
  await expect(applyTurnoSwap(actor, { ...command, previewId: preview.previewId, confirm: true })).rejects.toMatchObject({ code: "TURNO_VALIDATION_FAILED" });
  expect(input.assignments[0]).toMatchObject({ shiftId: "catalog-1500", locked: true });
  expect(state.save).not.toHaveBeenCalled();
  input.employees[0].manualShiftBaseIds.push("another-reference");
  await expect(previewTurnoSwap(actor, command)).rejects.toMatchObject({ code: "TURNO_RESTORE_BASE_AMBIGUOUS" });
});

it("permite vigência no domingo fechado sem converter a folga em trabalho", async () => {
  const off: EscalaAssignment = { employeeId: "e1", date: "2026-12-13", kind: "OFF", locked: false };
  const monday: EscalaAssignment = { employeeId: "e1", date: "2026-12-14", kind: "WORK", shiftId: "old", locked: false };
  const value = current(undefined, [off, monday]) as { id: string; revision: number; status: string; canEdit: boolean; input: EscalaInput };
  value.input.branchCode = "02";
  value.input.defaultWeeklyHours = 42;
  value.input.employees[0].weeklyHours = 42;
  state.entry.mockResolvedValue({ code: 1590, markings: ["09:20", "13:20", "15:20", "19:44"], name: "09:20 13:20 15:20 19:44" });
  value.input.policy.closedDates.push(off.date);
  value.input.scheduleWorkbookDates = ["2026-12-13", "2026-12-14", "2026-12-31"];
  value.input.employees[0].manualShiftOverrides = [
    { shiftId: "old", catalogCode: 1510, markings: ["08:00", "12:00", "13:00", "17:00"], effectiveFrom: off.date, effectiveUntil: off.date },
    { shiftId: "old", catalogCode: 1510, markings: ["08:00", "12:00", "13:00", "17:00"], effectiveFrom: monday.date, effectiveUntil: "2026-12-31" },
  ];
  state.get.mockResolvedValue(value);
  const command = { ...request, catalogCode: 1590, effectiveFrom: off.date };
  const preview = await previewTurnoSwap(actor, command);
  expect(preview).toMatchObject({
    effectiveFrom: "2026-12-13",
    effectiveUntil: "2026-12-31",
    canApply: true,
    affected: [expect.objectContaining({ date: monday.date })],
  });
  await applyTurnoSwap(actor, { ...command, previewId: preview.previewId, confirm: true });
  const next = state.save.mock.calls[0][3] as EscalaInput;
  expect(next.assignments[0]).toEqual(off);
  expect(next.employees[0].manualShiftOverrides).toEqual([
    expect.objectContaining({
      catalogCode: 1590,
      effectiveFrom: off.date,
      effectiveUntil: "2026-12-31",
    }),
  ]);
  const person = buildEscalaSchedule(next).restPeople[0];
  expect(person.proposedVariants).toEqual([expect.objectContaining({ shiftId: "catalog-1590" })]);
  expect(person.cells.find(cell => cell.date === off.date)).toMatchObject({ code: "F" });
  const saved: EscalaWorkspace = {
    id: value.id,
    revision: 4,
    status: "DRAFT",
    input: next,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-08",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
  const xlsx = await readSheet(Buffer.from(exportEscalaXlsx(saved, "both")), "Escala");
  expect(xlsx.find(row => row[1] === "0001")?.slice(4, 7)).toEqual(["09:20-13:20 / 15:20-19:44", "F", "T"]);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loading = pdfjs.getDocument(pdfJsServerDocumentOptions(await exportEscalaPdf(saved, "hours", { projection: "BASIC_SCHEDULE" })));
  try {
    const pdf = await loading.promise;
    const page = await (await pdf.getPage(1)).getTextContent();
    const text = page.items.flatMap(item => ("str" in item ? [item.str] : [])).join(" ");
    expect(text).toContain("09:20-13:20 / 15:20-19:44");
    expect(text).not.toContain("08:00-12:00");
  } finally {
    await loading.destroy();
  }
  await expect(previewTurnoSwap(actor, { ...command, effectiveUntil: undefined })).rejects.toMatchObject({ code: "TURNO_PROTECTED_START" });
  await expect(previewTurnoSwap(actor, { ...command, effectiveUntil: off.date })).rejects.toMatchObject({ code: "TURNO_PROTECTED_START" });
  state.get.mockResolvedValue({ ...value, input: { ...value.input, assignments: [monday] } });
  await expect(previewTurnoSwap(actor, command)).rejects.toMatchObject({ code: "TURNO_PROTECTED_START" });
  value.input.policy.holidayDates.push(off.date);
  state.get.mockResolvedValue(value);
  await expect(previewTurnoSwap(actor, command)).rejects.toMatchObject({ code: "TURNO_PROTECTED_START" });
});

describe("validator reuse for a reduced journey", () => {
  beforeEach(() => vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_WRITES_PAUSED", "0"));
  afterEach(() => vi.unstubAllEnvs());
  const command = { ...request, catalogCode: 1200 };
  const entry = { code: 1200, markings: ["09:00", "12:00", "12:15", "15:15"], name: "Jornada reduzida", fromValidator: true };
  const source = { report: "FPRE136", code: "X", description: "Short", weekday: "07:00-11:00 / 12:00-14:00", saturday: "07:00-11:00" };
  function reduced(assignments: EscalaAssignment[]) {
    const value = current(source, assignments);
    value.input.shifts[0].segments[2].end = 900;
    return value;
  }

  it("applies the existing code, leaves rests and absences intact, and passes the server recheck intent", async () => {
    const days = [
      { employeeId: "e1", date: "2026-12-01", kind: "WORK", shiftId: "old" },
      { employeeId: "e1", date: "2026-12-02", kind: "OFF", locked: true },
      { employeeId: "e1", date: "2026-12-03", kind: "ABSENCE", locked: true },
      { employeeId: "e1", date: "2026-12-04", kind: "HOLIDAY", locked: true },
    ] satisfies EscalaAssignment[];
    state.get.mockResolvedValue(reduced(days));
    state.validator.mockResolvedValue(entry);
    state.parse.mockImplementation(input => escalaInputSchema.parse(input));
    const preview = await previewTurnoSwap(actor, command);
    expect(preview).toMatchObject({ canApply: true, target: entry, affected: [{ date: days[0].date, nextCatalogCode: 1200 }] });
    await applyTurnoSwap(actor, { ...command, previewId: preview.previewId, confirm: true });
    expect(state.entry).not.toHaveBeenCalled();
    expect(state.save.mock.lastCall?.[3]).toMatchObject({
      assignments: [{ ...days[0], shiftId: "validator-1200" }, ...days.slice(1)],
      employees: [{ sourceSchedule: source, manualShiftOverrides: [{ catalogCode: 1200, shiftId: "validator-1200", markings: entry.markings }] }],
    });
    expect(state.save.mock.lastCall?.[5]).toEqual({ catalogIntent: true, assignedValidatorClock: { employeeId: "e1", code: 1200, markings: entry.markings } });
  });

  it("aceita o código da folha de 8h para a semana de 40h da Matriz (0001 no lugar de 0995)", async () => {
    const forty = { report: "FPRE136", code: "0995", description: "Matriz", weekday: "08:00-12:00 / 13:00-17:00", saturday: "00:00-00:00 / 00:00-00:00" };
    const matriz = { code: 1, markings: ["08:00", "12:00", "14:00", "18:00"], name: "08:00 12:00 14:00 18:00", fromValidator: true };
    const day = { employeeId: "e1", date: "2026-12-01", kind: "WORK", shiftId: "old" } satisfies EscalaAssignment;
    state.get.mockResolvedValue(current(forty, [day]));
    state.validator.mockResolvedValue(matriz);
    state.parse.mockImplementation(input => escalaInputSchema.parse(input));
    const preview = await previewTurnoSwap(actor, { ...command, catalogCode: 1 });
    expect(preview).toMatchObject({ canApply: true, target: matriz, affected: [{ date: day.date, nextCatalogCode: 1 }] });
    await applyTurnoSwap(actor, { ...command, catalogCode: 1, previewId: preview.previewId, confirm: true });
    expect(state.save.mock.lastCall?.[3]).toMatchObject({
      assignments: [{ ...day, shiftId: "validator-1" }],
      employees: [{ sourceSchedule: forty, manualShiftOverrides: [{ catalogCode: 1, shiftId: "validator-1", markings: matriz.markings }] }],
    });
    // A 6h clock is not offered as the 8h day of the 40h week.
    state.validator.mockResolvedValue({ ...matriz, markings: ["08:00", "14:00", "00:00", "00:00"] });
    await expect(previewTurnoSwap(actor, { ...command, catalogCode: 1 })).rejects.toMatchObject({ code: "TURNO_VALIDATOR_DURATION" });
  });

  it("rejects a forged code for a normal journey, wrong duration, and changed marks after the preview", async () => {
    await expect(previewTurnoSwap(actor, command)).rejects.toMatchObject({ code: "TURNO_VALIDATOR_REDUCED_ONLY" });
    expect(state.validator).not.toHaveBeenCalled();
    state.get.mockResolvedValue(reduced([]));
    state.validator.mockResolvedValue({ ...entry, markings: ["09:00", "12:00", "12:15", "15:20"] });
    await expect(previewTurnoSwap(actor, command)).rejects.toMatchObject({ code: "TURNO_VALIDATOR_DURATION" });
    state.validator.mockResolvedValue(entry);
    const preview = await previewTurnoSwap(actor, command);
    state.validator.mockResolvedValue({ ...entry, markings: ["10:00", "13:00", "13:15", "16:15"] });
    await expect(applyTurnoSwap(actor, { ...command, previewId: preview.previewId, confirm: true })).rejects.toMatchObject({ code: "TURNO_PREVIEW_STALE" });
    expect(state.save).not.toHaveBeenCalled();
  });

  it("keeps work locked and does not apply the Validator change on a published schedule", async () => {
    const draft = reduced([{ employeeId: "e1", date: "2026-12-01", kind: "WORK", shiftId: "old", locked: true }]);
    state.get.mockResolvedValue(draft);
    state.validator.mockResolvedValue(entry);
    expect(await previewTurnoSwap(actor, command)).toMatchObject({
      preserved: [{ date: "2026-12-01", reason: "LOCKED" }],
      affected: [],
      canApply: false,
    });
    state.get.mockResolvedValue({ ...draft, status: "PUBLISHED" });
    await expect(previewTurnoSwap(actor, command)).rejects.toMatchObject({ code: "TURNO_PUBLISHED_IMMUTABLE" });
  });

  it("não permite selecionar manualmente um código exclusivo de vínculos", async () => {
    state.get.mockResolvedValue(reduced([]));
    state.validator.mockResolvedValue({ ...entry, payrollLinkOnly: true });
    await expect(previewTurnoSwap(actor, command)).rejects.toMatchObject({ code: "TURNO_PAYROLL_LINK_ONLY" });
    expect(state.save).not.toHaveBeenCalled();
  });
});

it("assigns a global code that is not in the approved branch clocks, preserving attendance and provenance", async () => {
  const nominal = { tenantId: "t1", userId: null, admin: false, moduleSessionId: "branch-session" };
  const [changed, , absent, rest] = current().input.assignments;
  const plan = current(undefined, [changed, absent, rest]);
  state.get.mockResolvedValue({ ...plan, approvedPolicyVersionId: "approved" });
  state.approval.mockResolvedValue({ snapshot: { seed: { employees: plan.input.employees, shifts: plan.input.shifts } } });
  const preview = await previewTurnoSwap(nominal, request);
  expect(preview).toMatchObject({
    canApply: true,
    target: { code: 1500 },
    affected: [{ date: changed.date, nextCatalogCode: 1500, nextShiftId: "catalog-1500" }],
    preserved: [
      { date: absent.date, reason: "ABSENCE" },
      { date: rest.date, reason: "OFF" },
    ],
  });
  expect(state.approval).toHaveBeenCalled();
  await applyTurnoSwap(nominal, { ...request, previewId: preview.previewId, confirm: true });
  const written = state.save.mock.lastCall?.[3] as EscalaInput;
  expect(written.assignments).toEqual([{ ...changed, shiftId: "catalog-1500" }, absent, rest]);
  expect(written.employees[0].manualShiftOverrides?.[0].catalogCode).toBe(1500);
  expect(written.employees[0]).not.toHaveProperty("originalShiftIds");
  expect(state.save.mock.lastCall?.[5]).toEqual({ catalogIntent: true, assignedCatalogCode: 1500 });
});

it("rejects a new uncoded clock and does not change an incompatible global clock", async () => {
  const nominal = { tenantId: "t1", userId: null, admin: false, moduleSessionId: "branch-session" };
  state.get.mockResolvedValue(current(undefined, []));
  await expect(previewTurnoSwap(nominal, { ...request, catalogCode: undefined, branchShiftId: "branch:old" })).rejects.toMatchObject({
    code: "TURNO_CATALOG_REQUIRED",
  });
  state.entry.mockResolvedValue({ code: 1500, markings: ["08:00", "12:00", "13:00", "16:20"], name: "Reduzido" });
  const preview = await previewTurnoSwap(nominal, request);
  expect(preview).toMatchObject({
    canApply: false,
    target: { code: 1500 },
    validationIssues: expect.arrayContaining([expect.objectContaining({ code: "MANUAL_SHIFT_WEEKLY_HOURS" })]),
  });
  await expect(applyTurnoSwap(nominal, { ...request, confirm: true, previewId: preview.previewId })).rejects.toMatchObject({ code: "TURNO_VALIDATION_FAILED" });
  expect(state.save).not.toHaveBeenCalled();
});

it("applies a start-only shift through the current plan without changing attendance", async () => {
  const plan = current(undefined, [
    { employeeId: "e1", date: "2026-12-01", kind: "WORK", shiftId: "old", locked: false },
    { employeeId: "e1", date: "2026-12-04", kind: "OFF", locked: true },
    { employeeId: "e1", date: "2026-12-06", kind: "WORK", shiftId: "old", locked: false },
  ]);
  state.get.mockResolvedValue(plan);
  const startOnly = { ...request, effectiveFrom: "2026-12-04", effectiveUntil: undefined };
  const preview = await previewTurnoSwap(actor, startOnly);
  expect(preview).toMatchObject({
    canApply: true,
    effectiveFrom: "2026-12-04",
    effectiveUntil: "2026-12-31",
    continues: true,
    affected: [{ date: "2026-12-06" }],
    preserved: [{ date: "2026-12-04", reason: "OFF" }],
  });
  await applyTurnoSwap(actor, { ...startOnly, previewId: preview.previewId, confirm: true });
  expect(state.save.mock.lastCall?.[3]).toMatchObject({
    assignments: [plan.input.assignments[0], plan.input.assignments[1], { ...plan.input.assignments[2], shiftId: "catalog-1500" }],
    employees: [{ manualShiftOverrides: [{ effectiveFrom: "2026-12-04", effectiveUntil: "2026-12-31", continues: true }] }],
  });
});

describe("dated swap compatibility", () => {
  it.each(["materialized", "canonical", "alias"] as const)("maps a clock with a segmented local alias to the correct geometry (%s)", async mode => {
    const { validateEscala } = await vi.importActual<typeof import("../validation/validation")>("../validation/validation");
    state.validate.mockImplementation(validateEscala);
    const previous = { employeeId: "e1", date: "2026-12-13", kind: "WORK" as const, shiftId: "segmented", locked: false };
    const changed = { ...previous, date: "2026-12-14", shiftId: "old" };
    const plan = current(undefined, [previous, changed]);
    const canonical = {
      id: "catalog-1500",
      name: "Novo",
      segments: [
        { start: 540, end: 780, kind: "WORK" },
        { start: 780, end: 840, kind: "BREAK" },
        { start: 840, end: 1080, kind: "WORK" },
      ],
    };
    const legacy = {
      ...canonical,
      id: "segmented",
      segments: [canonical.segments[0], { start: 780, end: 810, kind: "BREAK" }, { start: 810, end: 840, kind: "BREAK" }, canonical.segments[2]],
    };
    plan.input.shifts.push(legacy);
    plan.input.employees[0].shiftIds.push(legacy.id);
    if (mode !== "materialized") plan.input.shifts.push({ ...canonical, id: "same-segments" });
    if (mode === "canonical") plan.input.shifts.push(canonical);
    const expected = mode === "alias" ? "same-segments" : canonical.id;
    const input = escalaInputSchema.parse(plan.input);
    state.get.mockResolvedValue({ ...plan, input });
    const selection = { ...request, effectiveFrom: changed.date, effectiveUntil: changed.date };
    const preview = await previewTurnoSwap(actor, selection);
    expect(preview).toMatchObject({ canApply: true, validationIssues: [], affected: [{ date: changed.date, nextShiftId: expected }] });
    await applyTurnoSwap(actor, { ...selection, previewId: preview.previewId, confirm: true });
    const saved = state.save.mock.lastCall?.[3] as EscalaInput;
    expect(saved.assignments).toEqual([previous, { ...changed, shiftId: expected }]);
    expect(saved.shifts.find(shift => shift.id === previous.shiftId)?.segments).toEqual(legacy.segments);
    expect(saved.shifts.find(shift => shift.id === expected)?.segments).toEqual(canonical.segments);
    expect(saved.shifts).toHaveLength(input.shifts.length + (mode === "materialized" ? 1 : 0));
    expect(buildEscalaSchedule(saved).people[0].cells.find(cell => cell.date === changed.date)).toMatchObject({
      schedule: "09:00-13:00 / 14:00-18:00",
      interval: "13:00-14:00",
    });
  });

  it("rejects a catalog ID occupied by a different clock even when a matching alias exists", async () => {
    const plan = current(undefined, []);
    plan.input.shifts.push(
      { ...plan.input.shifts[0], id: "catalog-1500" },
      {
        id: "exact-alias",
        name: "Novo",
        segments: [
          { start: 540, end: 780, kind: "WORK" },
          { start: 780, end: 840, kind: "BREAK" },
          { start: 840, end: 1080, kind: "WORK" },
        ],
      },
    );
    state.get.mockResolvedValue(plan);
    await expect(previewTurnoSwap(actor, request)).rejects.toMatchObject({ code: "TURNO_LOCAL_ID_CONFLICT" });
    expect(state.save).not.toHaveBeenCalled();
  });

  it("applies a clock only to selected workbook dates and keeps a hidden gap unchanged", async () => {
    const assignments = ["2026-12-13", "2026-12-14", "2026-12-15"].map(date => ({
      employeeId: "e1",
      date,
      kind: "WORK" as const,
      shiftId: "old",
      locked: false,
    }));
    const plan = current(undefined, assignments);
    state.get.mockResolvedValue({ ...plan, input: { ...plan.input, visibleMonth: "2026-12", scheduleWorkbookDates: ["2026-12-13", "2026-12-15"] } });
    await expect(previewTurnoSwap(actor, { ...request, effectiveFrom: "2026-12-14", effectiveUntil: undefined })).rejects.toMatchObject({
      code: "TURNO_DATES_OUTSIDE_PLAN",
    });
    const scoped = { ...request, effectiveFrom: "2026-12-13", effectiveUntil: undefined };
    const preview = await previewTurnoSwap(actor, scoped);
    expect(preview).toMatchObject({ canApply: true, effectiveUntil: "2026-12-15" });
    expect(preview.affected.map(day => day.date)).toEqual(["2026-12-13", "2026-12-15"]);
    await applyTurnoSwap(actor, { ...scoped, previewId: preview.previewId, confirm: true });
    expect(state.save.mock.lastCall?.[3].assignments).toEqual([
      { ...assignments[0], shiftId: "catalog-1500" },
      assignments[1],
      { ...assignments[2], shiftId: "catalog-1500" },
    ]);
  });

  it("allows a manually selected clock on protected work but blocks a weekly-incompatible code", async () => {
    const source = { report: "FPRE136", code: "A", description: "source", weekday: "08:00-12:00 / 13:00-17:00", saturday: "08:00-12:00" };
    state.get.mockResolvedValue(current(source));
    let preview = await previewTurnoSwap(actor, request);
    expect(preview.canApply).toBe(true);
    expect(preview.affected.map(day => day.date)).toContain("2026-12-02");
    const references = current(source, []);
    state.get.mockResolvedValue({ ...references, input: { ...references.input, generationMode: "HOURS_ONLY" } });
    state.entry.mockResolvedValue({ code: 1500, markings: ["08:00", "12:00", "13:00", "17:24"], name: "Synthetic 42h" });
    preview = await previewTurnoSwap(actor, request);
    expect(preview.canApply).toBe(false);
    expect(preview.validationIssues.some(i => i.code === "MANUAL_SHIFT_WEEKLY_HOURS")).toBe(true);
    await expect(applyTurnoSwap(actor, { ...request, previewId: preview.previewId, confirm: true })).rejects.toMatchObject({ code: "TURNO_VALIDATION_FAILED" });
    expect(state.save).not.toHaveBeenCalled();
  });
});

describe("employee turn swap", () => {
  it("does not preview or save a dated shift change for an administrative-sector record", async () => {
    const value = current();
    value.input.employees[0].sector = "AFASTADOS";
    const before = structuredClone(value);
    state.get.mockResolvedValue(value);
    await expect(previewTurnoSwap(actor, request)).rejects.toMatchObject({ code: "MANUAL_SHIFT_SCHEDULE_MODE" });
    await expect(applyTurnoSwap(actor, { ...request, previewId: "old-preview", confirm: true })).rejects.toMatchObject({ code: "MANUAL_SHIFT_SCHEDULE_MODE" });
    expect(state.save).not.toHaveBeenCalled();
    expect(value).toEqual(before);
  });
  it("rejects direct preview and apply for a legacy zero clock even with a stale allowed shift", async () => {
    const value = current({
      report: "FPRE136",
      code: "zero",
      description: "Sem horário",
      weekday: "00:00-00:00 / 00:00-00:00",
      saturday: "00:00-00:00 / 00:00-00:00",
    });
    state.get.mockResolvedValue(value);
    await expect(previewTurnoSwap(actor, request)).rejects.toMatchObject({ code: "MANUAL_SHIFT_SCHEDULE_MODE" });
    await expect(applyTurnoSwap(actor, { ...request, previewId: "old-preview", confirm: true })).rejects.toMatchObject({ code: "MANUAL_SHIFT_SCHEDULE_MODE" });
    expect(state.entry).not.toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
  });
  it("updates legacy work manually without declaring it unprotected for generation", async () => {
    const source = { report: "FPRE136", code: "X", description: "Legacy CSV", weekday: "08:00-12:00 / 13:00-17:00", saturday: "08:00-12:00" };
    const value = current(source, [{ employeeId: "e1", date: "2026-12-07", kind: "WORK", shiftId: "old" }]);
    const before = structuredClone(value);
    state.get.mockResolvedValue(value);
    const preview = await previewTurnoSwap(actor, request);
    expect(preview.affected.map(day => day.date)).toEqual(["2026-12-07"]);
    expect(preview.canApply).toBe(true);
    await applyTurnoSwap(actor, { ...request, previewId: preview.previewId, confirm: true });
    expect(state.save.mock.lastCall?.[3].assignments).toEqual([{ ...value.input.assignments[0], shiftId: "catalog-1500" }]);
    expect(value).toStrictEqual(before);
  });
  it("starts a manual clock on a rest day while keeping the rest and publication intact", async () => {
    const off = { employeeId: "e1", date: "2026-12-13", kind: "OFF", locked: true } as const;
    const work = { employeeId: "e1", date: "2026-12-14", kind: "WORK", shiftId: "old", locked: true } as const;
    const draft = current(undefined, [off, work]);
    const value = { ...draft, input: { ...draft.input, policy: { ...draft.input.policy, closedDates: ["2026-12-25"] } } };
    state.get.mockResolvedValue(value);
    const selection = { ...request, effectiveFrom: off.date };
    const preview = await previewTurnoSwap(actor, selection);
    expect(preview).toMatchObject({ canApply: true, effectiveFrom: off.date, affected: [{ date: work.date }], preserved: [{ date: off.date, reason: "OFF" }] });
    await applyTurnoSwap(actor, { ...selection, previewId: preview.previewId, confirm: true });
    expect(state.save.mock.lastCall?.[3].assignments).toEqual([off, { ...work, shiftId: "catalog-1500" }]);
    await expect(previewTurnoSwap(actor, { ...selection, effectiveFrom: "2026-12-25" })).rejects.toMatchObject({ code: "TURNO_PROTECTED_START" });
    state.get.mockResolvedValue({ ...value, status: "PUBLISHED" });
    await expect(previewTurnoSwap(actor, selection)).rejects.toMatchObject({ code: "TURNO_PUBLISHED_IMMUTABLE" });
    expect(state.save).toHaveBeenCalledTimes(1);
  });
  it.each(["ABSENCE", "HOLIDAY", "OFF"] as const)("preserves %s when the conditional target cannot be worked", async kind => {
    const value = current(undefined, [{ employeeId: "e1", date: "2026-12-07", kind, ...(kind === "OFF" ? { locked: true } : {}) }]);
    state.get.mockResolvedValue({ ...value, input: { ...value.input, generationMode: "HOURS_ONLY", storeClosingMinutes: 1000 } });
    state.entry.mockResolvedValue({ code: 1500, markings: ["14:00", "18:00", "19:00", "23:00"], name: "Structurally valid, unavailable" });
    const scoped = { ...request, effectiveFrom: "2026-12-07", effectiveUntil: "2026-12-07" };
    const preview = await previewTurnoSwap(actor, scoped);
    expect(preview.canApply).toBe(true);
    await applyTurnoSwap(actor, { ...scoped, previewId: preview.previewId, confirm: true });
    expect(state.save.mock.calls[0][3].assignments).toEqual(value.input.assignments);
    expect(state.save.mock.calls[0][3].employees[0].shiftIds).toEqual(["old"]);
  });
  it("preserves the configured workload while selecting a catalog clock", async () => {
    const source = { report: "FPRE136", code: "X", description: "Original 44h", weekday: "08:00-12:00 / 13:00-17:48", saturday: "08:00-12:00" };
    const value = current(source, []);
    state.get.mockResolvedValue({
      ...value,
      input: { ...value.input, defaultWeeklyHours: 42, employees: [{ ...value.input.employees[0], weeklyHours: 44, weeklyHoursMode: "BRANCH" }] },
    });
    state.entry.mockResolvedValue({ code: 1500, markings: ["08:00", "12:00", "13:00", "17:24"], name: "Selected 42h" });
    const preview = await previewTurnoSwap(actor, request);
    expect(preview.canApply).toBe(true);
    await applyTurnoSwap(actor, { ...request, previewId: preview.previewId, confirm: true });
    expect(state.save.mock.calls[0][3].employees[0]).toMatchObject({ weeklyHours: 44, weeklyHoursMode: "BRANCH", sourceSchedule: source });
    expect(state.save.mock.calls[0][3].assignments).toEqual([]);
  });
  it("lets a reduced weekday worker choose a new clock of the same duration", async () => {
    const source = { report: "FPRE136", code: "X", description: "Original 5h50", weekday: "07:00-10:00 / 10:15-13:05", saturday: "00:00-00:00" };
    const value = current(source, []);
    value.input.shifts[0].segments = [
      { start: 420, end: 600, kind: "WORK" },
      { start: 600, end: 615, kind: "BREAK" },
      { start: 615, end: 785, kind: "WORK" },
    ];
    state.get.mockResolvedValue(value);
    state.entry.mockResolvedValue({ code: 1500, markings: ["08:00", "11:00", "11:15", "14:05"], name: "Relógio ajustado" });
    const preview = await previewTurnoSwap(actor, request);
    expect(preview.canApply).toBe(true);
    await applyTurnoSwap(actor, { ...request, previewId: preview.previewId, confirm: true });
    expect(state.save.mock.calls[0][3].employees[0]).toMatchObject({
      sourceSchedule: source,
      manualShiftOverrides: [expect.objectContaining({ catalogCode: 1500, shiftId: "catalog-1500" })],
    });
    expect(state.save.mock.calls[0][3].assignments).toEqual([]);
  });
  it("saves a different 8h clock in a 42h branch and projects both actual clocks for reports", async () => {
    const source = { report: "FPRE136", code: "X", description: "40h", weekday: "08:00-12:00 / 13:00-17:00", saturday: "00:00-00:00 / 00:00-00:00" };
    const days = ["14", "15", "16", "17", "18", "19", "20"].map(
      (day, index): EscalaAssignment => ({
        employeeId: "e1",
        date: `2026-12-${day}`,
        locked: false,
        ...(index < 5 ? { kind: "WORK", shiftId: "old" } : { kind: "OFF" }),
      }),
    );
    const plan = current(source, days);
    const input = escalaInputSchema.parse({
      ...plan.input,
      branchName: "MATRIZ",
      defaultWeeklyHours: 42,
      employees: [{ ...plan.input.employees[0], weeklyHours: 42, weeklyHoursMode: "BRANCH", scheduleMode: "TIMED" }],
    });
    const { validateEscala } = await vi.importActual<typeof import("../validation/validation")>("../validation/validation");
    state.validate.mockImplementation(validateEscala);
    state.parse.mockImplementation(value => escalaInputSchema.parse(value));
    state.get.mockResolvedValue({ ...plan, input });
    const scope = { ...request, effectiveFrom: "2026-12-16", effectiveUntil: "2026-12-20" };
    state.entry.mockResolvedValueOnce({ code: 1500, markings: ["08:00", "12:00", "13:00", "17:24"], name: "8h24" });
    expect(await previewTurnoSwap(actor, scope)).toMatchObject({
      canApply: false,
      validationIssues: expect.arrayContaining([expect.objectContaining({ code: "MANUAL_SHIFT_WEEKLY_HOURS" })]),
    });
    const preview = await previewTurnoSwap(actor, scope);
    expect(preview).toMatchObject({ canApply: true, affected: expect.arrayContaining([expect.objectContaining({ date: "2026-12-16" })]) });
    await applyTurnoSwap(actor, { ...scope, previewId: preview.previewId, confirm: true });
    const saved = state.save.mock.calls[0][3] as EscalaInput;
    expect(saved.assignments).toEqual(days.map((day, index) => (index >= 2 && index < 5 ? { ...day, shiftId: "catalog-1500" } : day)));
    const variants = buildEscalaSchedule(saved).restPeople[0].proposedVariants;
    expect(variants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ shiftId: "old", daily: "08:00", dates: ["2026-12-14", "2026-12-15"] }),
        expect.objectContaining({ shiftId: "catalog-1500", daily: "08:00", dates: ["2026-12-16", "2026-12-17", "2026-12-18"] }),
      ]),
    );
  });
  it("saves a nominal clock change on a previously excluded short import with the real schema", async () => {
    const source = { report: "FPRE136", code: "X", description: "Original 4h", weekday: "07:00-11:00", saturday: "00:00-00:00" };
    const date = "2026-12-07";
    const plan = current(source, [{ employeeId: "e1", date, kind: "WORK", shiftId: "old", locked: false }]);
    plan.input.shifts[0].segments = [{ start: 420, end: 660, kind: "WORK" }];
    const input = escalaInputSchema.parse({
      ...plan.input,
      employees: [
        {
          ...plan.input.employees[0],
          scheduleMode: "TIMED",
          planningEnabled: false,
          planningExclusionReason:
            "Jornada principal importada de até 6h, inclusive: fora da geração, sem ampliar horários. Cadastro e registros protegidos permanecem guardados.",
        },
      ],
    });
    const branchActor = { ...actor, admin: false };
    state.get.mockResolvedValue({ ...plan, input });
    state.entry.mockResolvedValue({ code: 1500, markings: ["08:00", "12:00", "00:00", "00:00"], name: "Novo horário de 4h" });
    state.parse.mockImplementation(value => escalaInputSchema.parse(value));
    state.save.mockImplementation(async (_actor, _id, _revision, next) => {
      assertEscalaOperationalInput(input, next, ["workspace.save", "shift.manage"], false, true);
      return { id: plan.id, revision: 4, input: next };
    });
    const selection = { ...request, effectiveFrom: date, effectiveUntil: date };
    const preview = await previewTurnoSwap(branchActor, selection);
    expect(preview.canApply).toBe(true);
    const saved = await applyTurnoSwap(branchActor, { ...selection, previewId: preview.previewId, confirm: true });
    expect(saved.input.employees[0]).toMatchObject({ planningEnabled: false, manualShiftByDate: { [date]: "catalog-1500" } });
    expect(saved.input.assignments).toEqual([{ employeeId: "e1", date, kind: "WORK", shiftId: "catalog-1500", locked: false }]);
    const tampered = structuredClone(saved.input);
    tampered.employees[0].manualShiftByDate = { ...tampered.employees[0].manualShiftByDate, [date]: "old" };
    expect(escalaInputSchema.safeParse(tampered).success).toBe(false);
  });
  it("uses the independent real validator to block short inter-shift rest", async () => {
    const actual = await vi.importActual<typeof import("../validation/validation")>("../validation/validation");
    state.validate.mockImplementation(actual.validateEscala);
    const value = current(undefined, [
      { employeeId: "e1", date: "2026-12-07", kind: "WORK", shiftId: "old", locked: false },
      { employeeId: "e1", date: "2026-12-08", kind: "WORK", shiftId: "old", locked: false },
    ]);
    value.input.shifts[0].segments = [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 780, kind: "BREAK" },
      { start: 780, end: 1020, kind: "WORK" },
    ];
    state.get.mockResolvedValue({ ...value, input: { ...value.input, storeClosingMinutes: 1440 } });
    state.entry.mockResolvedValue({ code: 1500, markings: ["14:00", "18:00", "19:00", "23:00"], name: "Synthetic late clock" });
    const selection = { ...request, effectiveFrom: "2026-12-07", effectiveUntil: "2026-12-07" };
    const preview = await previewTurnoSwap(actor, selection);
    expect(preview.canApply).toBe(false);
    expect(preview.validationIssues).toContainEqual(expect.objectContaining({ code: "INTER_SHIFT_REST", date: "2026-12-08" }));
    await expect(applyTurnoSwap(actor, { ...selection, previewId: preview.previewId, confirm: true })).rejects.toMatchObject({
      code: "TURNO_VALIDATION_FAILED",
    });
    expect(state.save).not.toHaveBeenCalled();
  });

  it("saves an 8h24 clock change in Matriz while another person's existing 42h/40h conflict stays in the plan", async () => {
    const actual = await vi.importActual<typeof import("../validation/validation")>("../validation/validation");
    state.validate.mockImplementation(actual.validateEscala);
    const dates = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"];
    const value = current(
      undefined,
      ["e1", "e2"].flatMap(employeeId => [
        ...dates.map(date => ({ employeeId, date, kind: "WORK" as const, shiftId: "old", locked: false })),
        { employeeId, date: "2026-12-19", kind: "OFF" as const },
        { employeeId, date: "2026-12-20", kind: "OFF" as const },
      ]),
    );
    const input = escalaInputSchema.parse({
      ...value.input,
      defaultWeeklyHours: 42,
      needsRegeneration: true,
      policy: { ...value.input.policy, compensationAuthorized: true },
      employees: [
        { ...value.input.employees[0], weeklyHours: 42, weeklyHoursMode: "BRANCH" },
        { ...value.input.employees[0], id: "e2", registration: "0002", weeklyHours: 40 },
      ],
      shifts: [
        {
          id: "old",
          name: "Anterior",
          segments: [
            { start: 456, end: 690, kind: "WORK" },
            { start: 690, end: 810, kind: "BREAK" },
            { start: 810, end: 1080, kind: "WORK" },
          ],
        },
      ],
    });
    expect(actual.validateEscala(input).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "WEEKLY_LIMIT", severity: "ERROR", employeeId: "e2" }),
        expect.objectContaining({ code: "WEEKLY_MINUTES", severity: "ERROR", employeeId: "e2" }),
        expect.objectContaining({ code: "SCENARIO_OUTDATED", severity: "PENDING" }),
      ]),
    );
    state.get.mockResolvedValue({ ...value, input });
    state.entry.mockResolvedValue({ code: 1500, markings: ["06:36", "11:00", "13:00", "17:00"], name: "Novo horário" });
    const selection = { ...request, effectiveFrom: dates[0], effectiveUntil: dates[4] };
    const preview = await previewTurnoSwap(actor, selection);
    expect(preview).toMatchObject({ canApply: true, hasRemainingPlanErrors: true, validationIssues: [] });
    expect(preview.affected.map(day => day.date)).toEqual(dates);
    expect(state.save).not.toHaveBeenCalled();
    await expect(applyTurnoSwap(actor, { ...selection, previewId: preview.previewId, confirm: true })).resolves.toMatchObject({ revision: 4, status: "DRAFT" });
    const saved = state.save.mock.calls[0][3] as EscalaInput;
    expect(saved.assignments.filter(day => day.employeeId === "e2")).toEqual(input.assignments.filter(day => day.employeeId === "e2"));
    expect(actual.validateEscala(saved).readyToPublish).toBe(false);
  });

  it("blocks lost mandatory coverage even when the earlier deficit in the same demand is unchanged", async () => {
    const actual = await vi.importActual<typeof import("../validation/validation")>("../validation/validation");
    state.validate.mockImplementation(actual.validateEscala);
    const date = "2026-12-07";
    const value = current(
      undefined,
      ["e1", "e2"].map(employeeId => ({ employeeId, date, kind: "WORK", shiftId: "old", locked: false })),
    );
    const input = escalaInputSchema.parse({
      ...value.input,
      branchCode: "07",
      employees: [value.input.employees[0], { ...value.input.employees[0], id: "e2", registration: "0002" }],
      shifts: [
        {
          id: "old",
          name: "Anterior",
          segments: [
            { start: 540, end: 780, kind: "WORK" },
            { start: 780, end: 840, kind: "BREAK" },
            { start: 840, end: 1080, kind: "WORK" },
          ],
        },
      ],
      demands: [{ id: "minimo", date, sector: "A", role: "R", start: 480, end: 780, minimum: 2 }],
    });
    expect(actual.validateEscala(input).issues).toContainEqual(
      expect.objectContaining({ code: "COVERAGE_DEFICIT", message: expect.stringContaining("08:00") }),
    );
    state.get.mockResolvedValue({ ...value, input });
    state.entry.mockResolvedValue({ code: 1500, markings: ["09:00", "12:00", "13:00", "18:00"], name: "Novo horário" });
    const selection = { ...request, effectiveFrom: date, effectiveUntil: date };
    state.get.mockResolvedValueOnce({ ...value, input: { ...input, demands: input.demands.map(demand => ({ ...demand, end: 540 })) } });
    await expect(previewTurnoSwap(actor, selection)).resolves.toMatchObject({ canApply: true, hasRemainingPlanErrors: false, validationIssues: [] });
    const preview = await previewTurnoSwap(actor, selection);
    expect(preview.canApply).toBe(false);
    expect(preview.validationIssues).toContainEqual({ code: "COVERAGE_DEFICIT", date, message: expect.stringContaining("12:00 às 13:00") });
  });
  it("does not reuse a confirmation after changing only the last effective date", async () => {
    state.get.mockResolvedValue(current(undefined, []));
    const preview = await previewTurnoSwap(actor, request);
    await expect(applyTurnoSwap(actor, { ...request, effectiveUntil: "2026-12-30", previewId: preview.previewId, confirm: true })).rejects.toMatchObject({
      code: "TURNO_PREVIEW_STALE",
    });
    expect(state.save).not.toHaveBeenCalled();
  });
  it.each(["closing", "meal"] as const)("blocks an invalid %s even without a daily roster", async reason => {
    const value = current(undefined, []);
    state.get.mockResolvedValue({ ...value, input: { ...value.input, generationMode: "HOURS_ONLY", storeClosingMinutes: reason === "closing" ? 1000 : 1200 } });
    if (reason === "meal") state.entry.mockResolvedValue({ code: 1500, markings: ["08:00", "16:00", "00:00", "00:00"], name: "No meal" });
    const preview = await previewTurnoSwap(actor, request);
    expect(preview.canApply).toBe(false);
    expect(preview.validationIssues.some(i => i.code === (reason === "closing" ? "STORE_CLOSING_EXCEEDED" : "MEAL_INTERVAL"))).toBe(true);
  });
  it.each([
    { markings: ["08:00", "12:30", "13:30", "17:00"], minutes: 480 },
    { markings: ["08:00", "13:01", "14:01", "17:00"], minutes: 480, code: "TURNO_WORK_BLOCK_LIMIT" },
    { markings: ["08:00", "12:00", "12:59", "16:59"], minutes: 480, code: "MEAL_INTERVAL" },
    { markings: ["08:00", "12:00", "00:00", "00:00"], minutes: 240 },
    { markings: ["08:00", "12:30", "12:45", "14:05"], minutes: 350 },
  ])("checks a new $minutes-minute clock against the block/meal limits (expected: $code)", async ({ markings, minutes, code }) => {
    const value = current(undefined, []);
    state.get.mockResolvedValue({
      ...value,
      input: {
        ...value.input,
        simulation: true,
        generationMode: "REST_ONLY",
        employees: [{ ...value.input.employees[0], simulationDailyMinutes: minutes }],
        policy: { ...value.input.policy, allowShortMealSimulation: true, minMealMinutes: 30 },
      },
    });
    state.entry.mockResolvedValue({ code: 1500, markings, name: "Synthetic clock" });
    const preview = await previewTurnoSwap(actor, { ...request, effectiveUntil: undefined });
    expect(preview.canApply).toBe(!code);
    expect(preview.validationIssues.map(issue => issue.code)).toEqual(code ? expect.arrayContaining([code]) : []);
    expect(state.save).not.toHaveBeenCalled();
  });
  it("previews work changes and retains the generation lock, absences, rest days and other people", async () => {
    const value = current();
    value.input.shifts.push({
      id: "matching",
      name: "Compatible locked clock",
      segments: [
        { start: 540, end: 780, kind: "WORK" },
        { start: 780, end: 840, kind: "BREAK" },
        { start: 840, end: 1080, kind: "WORK" },
      ],
    });
    value.input.employees[0].shiftIds.push("matching");
    value.input.assignments[1].shiftId = "matching";
    state.get.mockResolvedValue(value);
    const preview = await previewTurnoSwap(actor, request);
    expect(preview.affected.map(day => day.date)).toEqual(["2026-12-01", "2026-12-02"]);
    expect(preview.preserved).toEqual([
      { date: "2026-12-03", reason: "ABSENCE" },
      { date: "2026-12-04", reason: "OFF" },
    ]);
    expect(preview.validationLevel).toBe("FULL_SCHEDULE");
    const result = await applyTurnoSwap(actor, { ...request, previewId: preview.previewId, confirm: true });
    expect(result).toMatchObject({ revision: 4 });
    const savedInput = state.save.mock.calls[0][3];
    expect(savedInput.employees[0].originalShiftIds).toEqual(["old", "matching"]);
    expect(savedInput.assignments[1]).toEqual(expect.objectContaining({ locked: true, shiftId: "matching" }));
    expect(savedInput.assignments[2]).toMatchObject({ kind: "ABSENCE" });
    expect(savedInput.assignments[3]).toMatchObject({ kind: "OFF" });
    expect(savedInput.assignments[4].shiftId).toBe("old");
  });

  it("does not create assignments when applying a reference to a plan without a grid", async () => {
    state.get.mockResolvedValue(current(undefined, []));
    const preview = await previewTurnoSwap(actor, request);
    expect(preview.validationLevel).toBe("NO_SCHEDULE");
    const result = await applyTurnoSwap(actor, { ...request, previewId: preview.previewId, confirm: true });
    expect(result).toMatchObject({ revision: 4 });
    expect(state.save.mock.calls[0][3].assignments).toEqual([]);
  });

  it("persists a dated catalog selection while retaining the imported CSV source", async () => {
    const source = { report: "FPRE136", code: "A", description: "source", weekday: "08:00-12:00 / 13:00-17:00", saturday: "08:00-12:00" };
    state.get.mockResolvedValue(current(source, []));
    const preview = await previewTurnoSwap(actor, request);
    expect(preview.canApply).toBe(true);
    await applyTurnoSwap(actor, { ...request, previewId: preview.previewId, confirm: true });
    const saved = state.save.mock.calls[0][3];
    expect(saved.employees[0].sourceSchedule).toEqual(source);
    expect(saved.employees[0].manualShiftOverrides).toEqual([
      expect.objectContaining({
        catalogCode: 1500,
        effectiveFrom: request.effectiveFrom,
        effectiveUntil: request.effectiveUntil,
        markings: ["09:00", "13:00", "14:00", "18:00"],
      }),
    ]);
    expect(saved.assignments).toEqual([]);
  });

  it("applies a branch-approved catalog clock without inventing an original reference", async () => {
    const branchActor = { ...actor, admin: false };
    const plan = current(undefined, []);
    const input = escalaInputSchema.parse({
      ...plan.input,
      employees: [{ ...plan.input.employees[0], scheduleMode: "TIMED" }],
      shifts: [
        {
          id: "old",
          name: "08:00–17:00",
          segments: [
            { start: 480, end: 720, kind: "WORK" },
            { start: 720, end: 780, kind: "BREAK" },
            { start: 780, end: 1020, kind: "WORK" },
          ],
        },
      ],
    });
    state.get.mockResolvedValue({ ...plan, input, approvedPolicyVersionId: "approved" });
    state.approval.mockResolvedValue({ snapshot: { seed: { employees: input.employees, shifts: input.shifts }, regimeModels: [] } });
    state.entry.mockResolvedValue({ code: 1500, markings: ["08:00", "12:00", "13:00", "17:00"], name: "Approved reference" });
    state.parse.mockImplementation(value => escalaInputSchema.parse(value));
    state.save.mockImplementation(async (_actor, _id, _revision, next) => {
      assertEscalaOperationalInput(input, next, ["workspace.save", "shift.manage"], false, true);
      return { id: plan.id, revision: 4, input: next };
    });
    const preview = await previewTurnoSwap(branchActor, request);
    expect(preview.canApply).toBe(true);
    const saved = await applyTurnoSwap(branchActor, { ...request, previewId: preview.previewId, confirm: true });
    expect(saved.revision).toBe(4);
    expect(saved.input.employees[0]).not.toHaveProperty("originalShiftIds");
    expect(saved.input.employees[0].manualShiftOverrides).toEqual([expect.objectContaining({ catalogCode: 1500, shiftId: "old" })]);
  });

  it.each(["seed", "enrolled"])("applies an approved turno to an unlocked workday with a branch employee from %s", async source => {
    const branchActor = { ...actor, admin: false };
    const [assigned, locked] = current().input.assignments;
    const plan = current(undefined, [assigned, locked]);
    const clock = (id: string, start: number) => ({
      id,
      name: id,
      segments: [
        { start, end: start + 240, kind: "WORK" },
        { start: start + 240, end: start + 300, kind: "BREAK" },
        { start: start + 300, end: start + 540, kind: "WORK" },
      ],
    });
    const input = escalaInputSchema.parse({
      ...plan.input,
      employees: [{ ...plan.input.employees[0], scheduleMode: "TIMED", shiftIds: ["old", "approved"] }],
      shifts: [clock("old", 480), clock("approved", 540)],
    });
    const baseEmployee = input.employees[0];
    state.get.mockResolvedValue({ ...plan, input, approvedPolicyVersionId: "approved-policy" });
    state.approval.mockResolvedValue({
      snapshot: {
        seed: { employees: source === "seed" ? [baseEmployee] : [], shifts: input.shifts },
        regimeModels: [
          {
            protectedFields: {
              offMode: baseEmployee.offMode,
              fixedOffDays: baseEmployee.fixedOffDays,
              sector: baseEmployee.sector,
              role: baseEmployee.role,
              weeklyHours: baseEmployee.weeklyHours,
              shiftIds: baseEmployee.shiftIds,
            },
          },
        ],
      },
    });
    if (source === "enrolled") input.employees[0] = { ...baseEmployee, offMode: "MIXED", fixedOffDays: [3] };
    state.parse.mockImplementation(value => escalaInputSchema.parse(value));
    state.save.mockImplementation(async (_actor, _id, _revision, next, publish, options) => {
      expect(publish).toBe(false);
      expect(options).toEqual({ catalogIntent: true, assignedCatalogCode: request.catalogCode });
      assertEscalaOperationalInput(input, next, ["workspace.read", "workspace.save", "shift.manage"], false, options.catalogIntent);
      return { id: plan.id, revision: 4, input: next };
    });

    const swap = { ...request, effectiveUntil: assigned.date };
    const preview = await previewTurnoSwap(branchActor, swap);
    expect(preview).toMatchObject({
      canApply: true,
      validationLevel: "FULL_SCHEDULE",
      affected: [{ date: assigned.date, previousShiftId: "old", nextShiftId: "approved" }],
    });
    const saved = await applyTurnoSwap(branchActor, { ...swap, previewId: preview.previewId, confirm: true });
    expect(saved.revision).toBe(4);
    expect(saved.input.assignments).toEqual([{ ...assigned, shiftId: "approved" }, locked]);
  });

  it("rejects stale revision before applying the confirmed preview", async () => {
    state.get.mockResolvedValue({ ...current(), revision: 4 });
    await expect(previewTurnoSwap(actor, request)).rejects.toMatchObject({ code: "TURNO_REVISION_CONFLICT" });
  });

  it("tells the editor to sync the team before offering confirmation", async () => {
    state.get.mockResolvedValue({ ...current(), workforce: { needsSync: true } });
    await expect(previewTurnoSwap(actor, request)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_SYNC_REQUIRED" });
    expect(state.entry).not.toHaveBeenCalled();
  });
});
