import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { buildEscalaApprovedPolicy } from "@/lib/escalas/policy/approved-policy";
import { dateRange } from "@/lib/escalas/dates";
import { materializeManualShiftOverrides } from "@/lib/escalas/shift-catalog/manual-override";
import type { EscalaInput } from "@/lib/escalas/types";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  guard: vi.fn(),
  lock: vi.fn(),
  base: vi.fn(),
  workspaces: vi.fn(),
  revisions: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  audit: vi.fn(),
  publishedTraining: vi.fn(),
  approval: vi.fn(),
  catalog: vi.fn(),
  raw: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: mocks.access }));
vi.mock("@/lib/escalas/access/access", async original => ({
  ...(await original<typeof import("@/lib/escalas/access/access")>()),
  requireEscalaCapability: mocks.guard,
  lockEscalaAccess: mocks.lock,
}));
vi.mock("@/lib/escalas/workforce/global-workforce-draft", () => ({ readWorkforceForDraft: mocks.base }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

const admin = { admin: true, tenantId: "empresa-teste", userId: "admin-teste", accountSessionId: "sessao-teste" };
const command = { branchCode: "06", destinationBranchCode: "11", registration: "0009", startDate: "2027-01-06", endDate: "2027-01-08" };
function request(payload: unknown = command) {
  return new Request("https://example.test/api/escalas/workforce/training-preview", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://example.test" },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  vi.stubEnv("ESCALAS_EXTENDED_SNAPSHOT_WRITES", "1");
  vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", "segredo-sintetico-treinamento-00000000000");
  mocks.access.mockResolvedValue({ ok: true, actor: admin });
  mocks.update.mockResolvedValue(1);
  mocks.publishedTraining.mockResolvedValue([]);
  mocks.catalog.mockResolvedValue([]);
  const { models } = dbFake;
  models.GlobalShiftCatalogEntry.all.mockImplementation(mocks.catalog);
  models.EscalaWorkspace.all.mockImplementation(mocks.workspaces);
  models.EscalaWorkspace.updateAndCount.mockImplementation(mocks.update);
  models.EscalaBranchPolicyVersion.first.mockImplementation(mocks.approval);
  models.EscalaRevision.all.mockImplementation(async query => (query.where?.status === "PUBLISHED" ? mocks.publishedTraining(query) : mocks.revisions(query)));
  models.EscalaRevision.create.mockImplementation(mocks.create);
  models.AuditLog.create.mockImplementation(mocks.audit);
  dbFake.execute.mockImplementation(async ({ sql, values }) => mocks.raw(sql, ...values));
});
afterEach(() => vi.unstubAllEnvs());

function configure(inputs: EscalaInput[], revision = 4, status = "DRAFT", approvalByBranch: Record<string, string> = {}) {
  mocks.workspaces.mockImplementation(async ({ where }: { where: { branchCode?: string } }) =>
    inputs
      .filter(draft => !where.branchCode || draft.branchCode === where.branchCode)
      .map(draft => ({ id: draft.branchCode, branchCode: draft.branchCode, startDate: draft.startDate, endDate: draft.endDate, revision, status })),
  );
  mocks.revisions.mockImplementation(async ({ where }: { where: { OR: { workspaceId: string }[] } }) =>
    inputs
      .filter(input => where.OR.some(row => row.workspaceId === input.branchCode))
      .map(input => ({ workspaceId: input.branchCode, input, revision, status, approvedPolicyVersionId: approvalByBranch[input.branchCode] })),
  );
}

function trainingApproval(input: EscalaInput) {
  const stored = buildEscalaApprovedPolicy({
    input: { ...input, employees: input.employees.map(person => ({ ...person, scheduleMode: person.scheduleMode ?? "TIMED" })) },
    version: 1,
    selectedSeedAssignments: [],
    regimeModelSelections: [{ employeeId: input.employees[0].id, id: "model", label: "Jornada aprovada" }],
    provenance: { tenantId: admin.tenantId, approvedById: admin.userId, approvedAt: "2027-01-02T12:00:00.000Z", origin: null },
  });
  if (!stored.ok) throw new Error("Aprovação sintética inválida");
  return { ...stored.value, id: "approval", approvedAt: new Date(stored.value.approvedAt), revokedAt: null };
}

function draftFixtures() {
  const source = newInput("06", "Origem", "2027-01", 42);
  const destination = newInput("11", "Destino", "2027-01", 42);
  source.policy.calendarMode = destination.policy.calendarMode = "MANUAL";
  const employee = {
    ...newEmployee(42, source.shifts[0].id),
    registration: command.registration,
    activeFrom: "2027-01-03",
    name: "Pessoa sintética",
    role: "Atendente",
    sector: "Atendimento",
  };
  source.employees = [{ ...employee, activeUntil: "2027-01-09" }];
  source.assignments = dateRange("2027-01-03", "2027-01-09").map(date =>
    date === "2027-01-05" || date === "2027-01-08"
      ? { date, employeeId: employee.id, kind: "OFF", ...(date === "2027-01-08" ? {} : { locked: false }) }
      : { date, employeeId: employee.id, kind: "WORK", shiftId: source.shifts[0].id, locked: false },
  );
  mocks.base.mockResolvedValue({
    revision: 7,
    snapshot: {
      version: 1,
      absences: [],
      people: [{ branchCode: "06", employee, dismissedFrom: null }],
      catalogs: [source, destination].map(draft => ({ branchCode: draft.branchCode, shifts: draft.shifts })),
    },
  });
  configure([source, destination]);
  return { source, destination };
}

function draftWithManualShift() {
  const { source, destination } = draftFixtures();
  const shiftId = "turno-manual-teste";
  source.employees[0].scheduleMode = "TIMED";
  source.employees[0].manualShiftOverrides = [
    {
      shiftId,
      catalogCode: 1550,
      markings: ["09:00", "13:00", "15:00", "19:24"],
      effectiveFrom: "2027-01-03",
      effectiveUntil: "2027-01-09",
    },
  ];
  const prepared = materializeManualShiftOverrides(source);
  prepared.assignments = prepared.assignments.map(day => (day.kind === "WORK" ? { ...day, shiftId } : day));
  configure([prepared, destination]);
  return { source: prepared, destination, shiftId };
}

const alternateShiftId = "turno-alternativo";
const shortenedShiftId = "turno-mais-curto";
const unapprovedShiftId = "turno-fora-da-jornada";

async function linkedDraftsForEdit() {
  const { source, destination } = draftFixtures();
  const clock = source.shifts[0];
  const shifted = clock.segments.map(part => ({ ...part, start: part.start + 30, end: part.end + 30 }));
  source.shifts.push(
    { ...clock, id: alternateShiftId, segments: shifted },
    { ...clock, id: shortenedShiftId, segments: shifted.map((part, index) => (index === shifted.length - 1 ? { ...part, end: part.end - 30 } : part)) },
    { ...clock, id: unapprovedShiftId, segments: shifted },
  );
  source.employees[0].shiftIds.push(alternateShiftId, shortenedShiftId);
  source.assignments = source.assignments.map(day => (day.date === command.endDate ? { ...day, locked: false } : day));
  configure([source, destination]);
  const { confirmationToken } = await (await POST(request())).json();
  expect(confirmationToken).toEqual(expect.any(String));
  const confirmed = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
  expect(confirmed.status).toBe(200);
  const { transferId } = (await confirmed.json()) as { transferId: string };
  const stored = mocks.create.mock.calls.map(([args]) => args.data.input as EscalaInput);
  configure(stored, 5);
  mocks.update.mockClear();
  mocks.create.mockClear();
  mocks.audit.mockClear();
  return { source, destination, transferId, stored };
}

describe("POST treinamento entre filiais", () => {
  it("pausa novos vínculos e invalida a escrita mesmo com uma prévia emitida antes do corte", async () => {
    draftFixtures();
    const { confirmationToken } = await (await POST(request())).json();
    expect(confirmationToken).toEqual(expect.any(String));
    dbFake.transaction.mockClear();
    vi.stubEnv("ESCALAS_EXTENDED_SNAPSHOT_WRITES", "0");
    const blocked = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "ESCALA_EXTENDED_WRITES_PAUSED" } });
    expect(dbFake.transaction).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("confere as duas revisões atuais com o tenant da sessão e não escreve dados", async () => {
    draftFixtures();
    const response = await POST(request());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ returnDate: "2027-01-09", sourceDrafts: 1, destinationDrafts: 1, conflicts: [], confirmationToken: expect.any(String) });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.guard).toHaveBeenCalledWith(admin, "settings.manage", undefined, expect.any(Object));
    expect(mocks.workspaces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: admin.tenantId,
          OR: expect.arrayContaining([expect.objectContaining({ branchCode: { in: ["06", "11"] } })]),
        }),
      }),
    );
    expect(mocks.revisions).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId: admin.tenantId,
          OR: [
            { workspaceId: "06", revision: 4 },
            { workspaceId: "11", revision: 4 },
          ],
        },
      }),
    );
  });

  it("confirma e desfaz o mesmo vínculo em revisões dos dois rascunhos, sem duplicar trabalho", async () => {
    const { source, destination } = draftFixtures();
    const { confirmationToken } = await (await POST(request())).json();
    const confirmed = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
    expect(confirmed.status).toBe(200);
    const { transferId, updatedDrafts } = await confirmed.json();
    expect(updatedDrafts).toBe(2);
    expect(mocks.update.mock.calls.map(([value]) => value.where)).toEqual([
      expect.objectContaining({ id: "06", revision: 4, status: "DRAFT" }),
      expect.objectContaining({ id: "11", revision: 4, status: "DRAFT" }),
    ]);
    const stored: EscalaInput[] = mocks.create.mock.calls.map(([value]) => value.data.input);
    expect(stored[0].trainingTransfers?.[0]).toMatchObject({ id: transferId, direction: "OUTBOUND", peerWorkspaceId: "11" });
    expect(stored[0].assignments.find(day => day.date === command.startDate)).toMatchObject({ kind: "WORK", locked: true, shiftId: source.shifts[0].id });
    expect(stored[1]).toMatchObject({
      employees: destination.employees,
      assignments: destination.assignments,
      trainingTransfers: [{ id: transferId, direction: "INBOUND", peerWorkspaceId: "06" }],
    });
    configure(stored, 5, "PUBLISHED");
    const frozen = await (await POST(request())).json();
    expect(frozen.cancelTransferId).toBeUndefined();
    expect(frozen.confirmationToken).toBeUndefined();
    configure(stored, 5);
    const { cancelTransferId, cancellationToken } = await (await POST(request())).json();
    expect(cancelTransferId).toBe(transferId);
    const cancelled = await POST(request({ ...command, action: "CANCEL", transferId, confirmationToken: cancellationToken }));
    expect(cancelled.status).toBe(200);
    expect(mocks.create.mock.calls[2][0].data.input.assignments).toEqual(source.assignments);
    expect(mocks.create.mock.calls[2][0].data.input.trainingTransfers).toBeUndefined();
    expect(mocks.create.mock.calls[3][0].data.input.trainingTransfers).toBeUndefined();
    expect(mocks.audit.mock.calls.map(([value]) => value.data.action)).toEqual(["CONFIRM_TRAINING", "CANCEL_TRAINING"]);
  });

  it("confirma e desfaz um treinamento mantendo as quatro batidas, a vigência manual e a folga", async () => {
    const { source, destination, shiftId } = draftWithManualShift();
    const response = await POST(request());
    expect(response.status).toBe(200);
    const review = await response.json();
    expect(review).toMatchObject({ conflicts: [], editableAssignments: 2, confirmationToken: expect.any(String) });
    expect(mocks.create).not.toHaveBeenCalled();
    const confirmed = await POST(request({ ...command, action: "CONFIRM", confirmationToken: review.confirmationToken }));
    expect(confirmed.status).toBe(200);
    const { transferId, updatedDrafts } = await confirmed.json();
    expect(updatedDrafts).toBe(2);
    const stored: EscalaInput[] = mocks.create.mock.calls.map(([value]) => value.data.input);
    expect(stored[0].employees[0].manualShiftOverrides).toEqual(source.employees[0].manualShiftOverrides);
    expect(stored[0].employees[0].manualShiftByDate).toEqual(source.employees[0].manualShiftByDate);
    expect(stored[0].assignments.find(day => day.date === command.startDate)).toMatchObject({ kind: "WORK", shiftId, locked: true });
    expect(stored[1]).toMatchObject({
      employees: destination.employees,
      assignments: destination.assignments,
      trainingTransfers: [
        {
          id: transferId,
          direction: "INBOUND",
          days: [
            expect.objectContaining({ date: "2027-01-06", kind: "WORK", clockLabel: "09:00–13:00 / 15:00–19:24", paidMinutes: 504 }),
            expect.objectContaining({ date: "2027-01-07", kind: "WORK", paidMinutes: 504 }),
            expect.objectContaining({ date: "2027-01-08", kind: "OFF" }),
          ],
        },
      ],
    });
    configure(stored, 5);
    const { cancellationToken } = await (await POST(request())).json();
    const cancelled = await POST(request({ ...command, action: "CANCEL", transferId, confirmationToken: cancellationToken }));
    expect(cancelled.status).toBe(200);
    const restored = mocks.create.mock.calls[2][0].data.input as EscalaInput;
    expect(restored.employees).toEqual(source.employees);
    expect(restored.assignments).toEqual(source.assignments);
    expect(restored.trainingTransfers).toBeUndefined();
  });

  it.each(["assignment", "clock", "locked"] as const)("não confirma horário manual divergente ou dia protegido: %s", async variant => {
    const { source, destination, shiftId } = draftWithManualShift();
    const assignment = source.assignments.find(day => day.date === command.startDate);
    if (!assignment) throw new Error("Dia de teste ausente");
    if (variant === "assignment") assignment.shiftId = source.shifts[0].id;
    if (variant === "clock") {
      const shift = source.shifts.find(day => day.id === shiftId);
      if (!shift) throw new Error("Turno de teste ausente");
      shift.segments[0].start -= 5;
    }
    if (variant === "locked") assignment.locked = true;
    configure([source, destination]);
    const response = await POST(request());
    expect(response.status).toBe(200);
    const review = await response.json();
    expect(review.conflicts).toContainEqual(
      expect.objectContaining({
        date: command.startDate,
        code: variant === "locked" ? "TRAINING_PROTECTED_DAY" : "TRAINING_MANUAL_SHIFT_MISMATCH",
      }),
    );
    expect(review).not.toHaveProperty("confirmationToken");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("não emite cancelamento mesmo em rascunhos reabertos quando o vínculo consta de uma publicação", async () => {
    draftFixtures();
    const { confirmationToken } = await (await POST(request())).json();
    expect((await POST(request({ ...command, action: "CONFIRM", confirmationToken }))).status).toBe(200);
    const stored: EscalaInput[] = mocks.create.mock.calls.map(([value]) => value.data.input);
    configure(stored, 6);
    mocks.publishedTraining.mockResolvedValue([{ input: stored[1] }]);
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_TRAINING_ALREADY_PUBLISHED" } });
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it("recusa prova vencida por outra revisão e não grava nenhuma das filiais", async () => {
    const { source, destination } = draftFixtures();
    const { confirmationToken } = await (await POST(request())).json();
    configure([source, destination], 5);
    const stale = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
    expect(stale.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([
    ["revogada", "06", "ESCALA_CONFIG_REVOKED"],
    ["vinculada à filial errada", "11", "ESCALA_PROTECTED_INPUT"],
  ])("não prepara confirmação de realocação com aprovação %s", async (scenario, linkedBranch, code) => {
    const { source, destination } = draftFixtures();
    const approval = trainingApproval(source);
    configure([source, destination], 4, "DRAFT", { [linkedBranch]: approval.id });
    mocks.approval.mockResolvedValue({ ...approval, revokedAt: scenario === "revogada" ? new Date() : null });
    const response = await POST(request());
    expect(response.status).toBe(200);
    const review = await response.json();
    expect(review.conflicts).toEqual([expect.objectContaining({ code })]);
    expect(review).not.toHaveProperty("confirmationToken");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("recusa a confirmação quando a aprovação é revogada após a prévia e não escreve", async () => {
    const { source, destination } = draftFixtures();
    const approval = trainingApproval(source);
    configure([source, destination], 4, "DRAFT", { [source.branchCode]: approval.id });
    mocks.approval.mockResolvedValue(approval);
    const preview = await POST(request());
    const { confirmationToken } = await preview.json();
    expect(preview.status).toBe(200);
    expect(confirmationToken).toEqual(expect.any(String));
    mocks.approval.mockResolvedValue({ ...approval, revokedAt: new Date() });
    const confirmation = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
    expect(confirmation.status).toBe(409);
    expect(await confirmation.json()).toMatchObject({ error: { code: "ESCALA_CONFIG_REVOKED" } });
    expect(mocks.approval).toHaveBeenCalledTimes(2);
    expect(mocks.approval).toHaveBeenLastCalledWith({ where: { tenantId: admin.tenantId, id: approval.id } });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("permite desfazer um vínculo de rascunho depois da revogação, sem reaprovar", async () => {
    const { source, destination } = draftFixtures();
    const approval = trainingApproval(source);
    const binding = { [source.branchCode]: approval.id };
    configure([source, destination], 4, "DRAFT", binding);
    mocks.approval.mockResolvedValue(approval);
    const { confirmationToken } = await (await POST(request())).json();
    const confirmation = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
    expect(confirmation.status).toBe(200);
    const { transferId } = await confirmation.json();
    const stored = mocks.create.mock.calls.map(([args]) => args.data.input as EscalaInput);
    configure(stored, 5, "DRAFT", binding);
    mocks.approval.mockReset();
    mocks.approval.mockResolvedValue({ ...approval, revokedAt: new Date() });
    const review = await POST(request());
    const { cancelTransferId, cancellationToken } = await review.json();
    expect(cancelTransferId).toBe(transferId);
    const result = await POST(request({ ...command, action: "CANCEL", transferId, confirmationToken: cancellationToken }));
    expect(result.status).toBe(200);
    expect(mocks.approval).not.toHaveBeenCalled();
    const revisions = mocks.create.mock.calls.slice(2).map(([args]) => args.data);
    expect(revisions).toHaveLength(2);
    expect(revisions.find(item => item.workspaceId === source.branchCode)?.approvedPolicyVersionId).toBe(approval.id);
  });

  it("não confirma nem audita quando a segunda atualização perde a revisão", async () => {
    draftFixtures();
    const { confirmationToken } = await (await POST(request())).json();
    mocks.update.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const response = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
    expect(response.status).toBe(409);
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(mocks.audit).not.toHaveBeenCalled();
    // The first revision was staged in the same transaction, not returned or committed independently.
    expect(dbFake.transaction).toHaveBeenCalledTimes(2);
  });

  it("recusa operador antes de consultar qualquer filial e recusa filial idêntica", async () => {
    mocks.access.mockResolvedValueOnce({ ok: true, actor: { ...admin, admin: false } });
    expect((await POST(request())).status).toBe(403);
    expect((await POST(request({ ...command, destinationBranchCode: "06" }))).status).toBe(422);
    expect(dbFake.transaction).not.toHaveBeenCalled();
  });

  it("abre a gestão pelo vínculo confirmado, sem gravar e sem listar turnos de outra jornada", async () => {
    const { transferId } = await linkedDraftsForEdit();
    const response = await POST(request({ ...command, action: "LOOKUP", transferId }));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({
      startDate: command.startDate,
      endDate: command.endDate,
      cancelTransferId: transferId,
      cancellationToken: expect.any(String),
      conflicts: [],
    });
    expect(result.editableDays.map((day: { date: string; kind: string }) => [day.date, day.kind])).toEqual([
      ["2027-01-06", "WORK"],
      ["2027-01-07", "WORK"],
      ["2027-01-08", "OFF"],
    ]);
    expect(result.editableDays[0].shifts).toContainEqual({ id: alternateShiftId, label: "08:30–12:30 / 13:30–17:54" });
    expect(result.editableDays[0].shifts).not.toContainEqual(expect.objectContaining({ id: unapprovedShiftId }));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("edita o relógio nos dois rascunhos e depois desfaz somente o vínculo, mantendo a jornada corrigida", async () => {
    const { source, destination, transferId } = await linkedDraftsForEdit();
    const change = { ...command, transferId, changes: [{ date: command.startDate, kind: "WORK", shiftId: alternateShiftId }] };
    const response = await POST(request(change));
    expect(response.status).toBe(200);
    const review = await response.json();
    expect(review).toMatchObject({ updateToken: expect.any(String), conflicts: [] });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    const confirmed = await POST(request({ ...change, action: "UPDATE", confirmationToken: review.updateToken }));
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ transferId, updatedDrafts: 2 });
    const edited = mocks.create.mock.calls.map(([args]) => args.data.input as EscalaInput);
    expect(edited[0].assignments.find(day => day.date === command.startDate)).toMatchObject({ kind: "WORK", shiftId: alternateShiftId, locked: true });
    expect(edited[0].trainingTransfers?.[0]).toMatchObject({ id: transferId, direction: "OUTBOUND" });
    expect(edited[1]).toMatchObject({
      employees: destination.employees,
      assignments: destination.assignments,
      trainingTransfers: [{ id: transferId, direction: "INBOUND" }],
    });
    expect(edited[1].trainingTransfers?.[0].days[0]).toMatchObject({ clockLabel: "08:30–12:30 / 13:30–17:54", paidMinutes: 504 });
    expect(mocks.audit.mock.calls.map(([args]) => args.data.action)).toEqual(["UPDATE_TRAINING"]);

    configure(edited, 6);
    const reopened = await POST(request({ ...command, action: "LOOKUP", transferId }));
    const { cancellationToken } = await reopened.json();
    const cancelled = await POST(request({ ...command, action: "CANCEL", transferId, confirmationToken: cancellationToken }));
    expect(cancelled.status).toBe(200);
    const restored = mocks.create.mock.calls.slice(2).map(([args]) => args.data.input as EscalaInput);
    expect(restored[0].assignments).toEqual(source.assignments.map(day => (day.date === command.startDate ? { ...day, shiftId: alternateShiftId } : day)));
    expect(restored.every(input => !input.trainingTransfers)).toBe(true);
  });

  it("revê os dias salvos de uma realocação ativa sem limpar o aviso de grade desatualizada", async () => {
    const { stored, transferId } = await linkedDraftsForEdit();
    configure([{ ...stored[0], needsRegeneration: true }, stored[1]], 5);
    const change = { ...command, transferId, changes: [{ date: command.startDate, kind: "WORK", shiftId: alternateShiftId }] };
    const preview = await POST(request(change));
    const { updateToken, conflicts } = await preview.json();
    expect(conflicts).toEqual([]);
    expect(updateToken).toEqual(expect.any(String));
    const saved = await POST(request({ ...change, action: "UPDATE", confirmationToken: updateToken }));
    expect(saved.status).toBe(200);
    expect(mocks.create.mock.calls[0][0].data.input.needsRegeneration).toBe(true);
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it("troca folga e trabalho juntos, sem mudar o total semanal nem inserir a matrícula na equipe de destino", async () => {
    const { source, destination, transferId } = await linkedDraftsForEdit();
    const change = {
      ...command,
      transferId,
      changes: [
        { date: command.startDate, kind: "OFF" },
        { date: command.endDate, kind: "WORK", shiftId: source.shifts[0].id },
      ],
    };
    const preview = await POST(request(change));
    const { updateToken } = await preview.json();
    expect(updateToken).toEqual(expect.any(String));
    expect(mocks.create).not.toHaveBeenCalled();
    expect((await POST(request({ ...change, action: "UPDATE", confirmationToken: updateToken }))).status).toBe(200);
    const edited = mocks.create.mock.calls.map(([args]) => args.data.input as EscalaInput);
    expect(edited[0].assignments.filter(day => day.kind === "WORK")).toHaveLength(source.assignments.filter(day => day.kind === "WORK").length);
    expect(edited[1].employees).toEqual(destination.employees);
    expect(edited[1].assignments).toEqual(destination.assignments);
    expect(edited[1].trainingTransfers?.[0].days).toEqual([
      { date: command.startDate, kind: "OFF" },
      expect.objectContaining({ date: "2027-01-07", kind: "WORK", paidMinutes: 504 }),
      expect.objectContaining({ date: command.endDate, kind: "WORK", paidMinutes: 504 }),
    ]);
  });

  it.each([unapprovedShiftId, shortenedShiftId])("não confirma horário proibido ou carga diária diferente (%s)", async shiftId => {
    const { transferId } = await linkedDraftsForEdit();
    const response = await POST(request({ ...command, transferId, changes: [{ date: command.startDate, kind: "WORK", shiftId }] }));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.conflicts).toEqual([expect.objectContaining({ code: "ESCALA_TRAINING_EDIT" })]);
    expect(result).not.toHaveProperty("updateToken");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each(["revisão", "payload", "publicação"] as const)("não grava edição com confirmação inválida por %s", async cause => {
    const { transferId, stored } = await linkedDraftsForEdit();
    const change = { ...command, transferId, changes: [{ date: command.startDate, kind: "WORK", shiftId: alternateShiftId }] };
    const { updateToken } = await (await POST(request(change))).json();
    expect(updateToken).toEqual(expect.any(String));
    if (cause === "revisão") configure(stored, 6);
    if (cause === "publicação") mocks.publishedTraining.mockResolvedValue([{ input: stored[1] }]);
    const attempted = cause === "payload" ? { ...change, changes: [{ ...change.changes[0], date: "2027-01-07" }] } : change;
    const response = await POST(request({ ...attempted, action: "UPDATE", confirmationToken: updateToken }));
    expect(response.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("recupera a vigência inteira de uma realocação a partir de um cartão recortado na virada do mês", async () => {
    const { source, destination, transferId, stored } = await linkedDraftsForEdit();
    const jan30 = "2027-01-30",
      jan31 = "2027-01-31",
      feb01 = "2027-02-01",
      feb02 = "2027-02-02";
    const employee = source.employees[0];
    const inputs = [source, destination, newInput("06", "Origem", "2027-02", 42), newInput("11", "Destino", "2027-02", 42)];
    const versionRows = inputs.map((draft, index) => {
      const origin = index % 2 === 0,
        january = index < 2,
        baseId = january ? 0 : 2;
      const link = stored[origin ? 0 : 1].trainingTransfers?.[0];
      if (!link) throw new Error("Vínculo sintético não encontrado");
      const startDate = january ? jan30 : feb01,
        endDate = january ? jan31 : feb02;
      const days: NonNullable<EscalaInput["trainingTransfers"]>[number]["days"] = [
        { date: startDate, kind: "WORK", clockLabel: "08:00–12:00 / 13:00–17:24", paidMinutes: 504 },
        { date: endDate, kind: "OFF" },
      ];
      const id = String(index);
      const input: EscalaInput = {
        ...draft,
        employees: origin ? [{ ...employee, activeUntil: undefined }] : [],
        assignments: origin
          ? days.map(day => ({
              date: day.date,
              kind: day.kind,
              employeeId: employee.id,
              locked: true,
              ...(day.kind === "WORK" ? { shiftId: draft.shifts[0].id } : {}),
            }))
          : [],
        shifts: origin ? source.shifts : draft.shifts,
        trainingTransfers: [
          {
            ...link,
            peerWorkspaceId: String(baseId + (origin ? 1 : 0)),
            startDate,
            endDate,
            days: origin ? days.map(day => ({ ...day, previousLocked: false })) : days,
          },
        ],
      };
      return {
        row: { id, branchCode: draft.branchCode, revision: 5, status: "DRAFT", startDate: draft.startDate, endDate: draft.endDate },
        revision: { workspaceId: id, revision: 5, status: "DRAFT", input },
      };
    });
    mocks.workspaces.mockImplementation(async ({ where }: { where: { branchCode?: string } }) =>
      versionRows.filter(({ row }) => !where.branchCode || row.branchCode === where.branchCode).map(item => item.row),
    );
    mocks.revisions.mockImplementation(async ({ where }: { where: { OR: { workspaceId: string }[] } }) =>
      versionRows.filter(({ row }) => where.OR.some(query => query.workspaceId === row.id)).map(item => item.revision),
    );
    const response = await POST(request({ ...command, startDate: feb01, endDate: feb02, action: "LOOKUP", transferId }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      startDate: jan30,
      endDate: feb02,
      returnDate: "2027-02-03",
      sourceDrafts: 2,
      destinationDrafts: 2,
      cancelTransferId: transferId,
      cancellationToken: expect.any(String),
      editableDays: [jan30, jan31, feb01, feb02].map(date => expect.objectContaining({ date })),
    });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each(["folga protegida", "feriado"] as const)("não sobrescreve %s nem aceita uma data de afastamento fora do vínculo", async type => {
    const { source, transferId, stored } = await linkedDraftsForEdit();
    const protectedRest = stored[0].trainingTransfers?.[0].days.find(day => day.date === command.endDate);
    if (!protectedRest) throw new Error("Folga de teste ausente");
    protectedRest.previousLocked = true;
    if (type === "feriado") {
      const incoming = stored[1].trainingTransfers?.[0].days.find(day => day.date === command.endDate);
      const assignment = stored[0].assignments.find(day => day.date === command.endDate);
      if (!incoming || !assignment) throw new Error("Marcação de teste ausente");
      protectedRest.kind = incoming.kind = assignment.kind = "HOLIDAY";
    }
    stored[0].assignments.push({ employeeId: source.employees[0].id, date: "2027-01-15", kind: "ABSENCE", locked: true });
    configure(stored, 5);
    const swap = await POST(
      request({
        ...command,
        transferId,
        changes: [
          { date: command.startDate, kind: "OFF" },
          { date: command.endDate, kind: "WORK", shiftId: source.shifts[0].id },
        ],
      }),
    );
    expect(swap.status).toBe(200);
    const result = await swap.json();
    expect(result).toMatchObject({ conflicts: [{ code: "ESCALA_TRAINING_EDIT" }] });
    expect(result).not.toHaveProperty("updateToken");
    const absence = await POST(request({ ...command, transferId, changes: [{ date: "2027-01-15", kind: "OFF" }] }));
    expect(absence.status).toBe(422);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("não conclui nem audita uma edição quando a segunda filial perde a revisão", async () => {
    const { transferId } = await linkedDraftsForEdit();
    const change = { ...command, transferId, changes: [{ date: command.startDate, kind: "WORK", shiftId: alternateShiftId }] };
    const { updateToken } = await (await POST(request(change))).json();
    expect(updateToken).toEqual(expect.any(String));
    mocks.update.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const response = await POST(request({ ...change, action: "UPDATE", confirmationToken: updateToken }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_TRAINING_STALE" } });
    expect(mocks.update.mock.calls.map(([args]) => args.where)).toEqual([
      expect.objectContaining({ id: "06", tenantId: admin.tenantId, revision: 5, status: "DRAFT" }),
      expect.objectContaining({ id: "11", tenantId: admin.tenantId, revision: 5, status: "DRAFT" }),
    ]);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each([false, true])("usa um turno de catálogo no dia selecionado e vincula a prova às marcações (catálogo mudou: %s)", async changed => {
    const { source, shiftId } = draftWithManualShift();
    const { confirmationToken } = await (await POST(request())).json();
    const confirmed = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
    expect(confirmed.status).toBe(200);
    const { transferId } = await confirmed.json();
    const stored = mocks.create.mock.calls.map(([args]) => args.data.input as EscalaInput);
    configure(stored, 5);
    mocks.update.mockClear();
    mocks.create.mockClear();
    mocks.audit.mockClear();
    const clock = { code: 1590, firstIn: 570, firstOut: 810, secondIn: 930, secondOut: 1194, archivedAt: null };
    mocks.catalog.mockResolvedValue([clock]);
    const lookup = await POST(request({ ...command, action: "LOOKUP", transferId }));
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toMatchObject({
      editableDays: expect.arrayContaining([
        expect.objectContaining({
          date: command.startDate,
          currentShiftId: shiftId,
          shifts: expect.arrayContaining([{ id: "catalog-1590", label: "09:30–13:30 / 15:30–19:54" }]),
        }),
      ]),
    });
    const change = { ...command, transferId, changes: [{ date: command.startDate, kind: "WORK", shiftId: "catalog-1590" }] };
    const preview = await POST(request(change));
    const review = await preview.json();
    expect(review).toMatchObject({ conflicts: [], updateToken: expect.any(String) });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    if (changed) mocks.catalog.mockResolvedValue([{ ...clock, firstIn: 575, firstOut: 815 }]);
    const edited = await POST(request({ ...change, action: "UPDATE", confirmationToken: review.updateToken }));
    expect(mocks.raw).toHaveBeenCalled();
    if (changed) {
      expect(edited.status).toBe(409);
      expect(await edited.json()).toMatchObject({ error: { code: "ESCALA_TRAINING_STALE" } });
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
      return;
    }
    expect(edited.status).toBe(200);
    const [origin, destination] = mocks.create.mock.calls.map(([args]) => args.data.input as EscalaInput);
    expect(origin.employees[0].manualShiftOverrides).toContainEqual({
      catalogCode: 1590,
      shiftId: "catalog-1590",
      markings: ["09:30", "13:30", "15:30", "19:54"],
      effectiveFrom: command.startDate,
      effectiveUntil: command.startDate,
    });
    const manual = { ...source.employees[0].manualShiftByDate, [command.startDate]: "catalog-1590" };
    expect(origin.employees[0].manualShiftByDate).toEqual(manual);
    expect(destination.trainingTransfers?.[0].days[0]).toMatchObject({ clockLabel: "09:30–13:30 / 15:30–19:54", paidMinutes: 504 });
  });
});
