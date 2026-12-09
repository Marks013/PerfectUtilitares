import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { buildEscalaApprovedPolicy } from "@/lib/escalas/approved-policy";
import { dateRange } from "@/lib/escalas/dates";
import { materializeManualShiftOverrides } from "@/lib/escalas/shift-catalog/manual-override";
import type { EscalaInput } from "@/lib/escalas/types";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  access: vi.fn(), guard: vi.fn(), lock: vi.fn(), base: vi.fn(), workspaces: vi.fn(), revisions: vi.fn(), transaction: vi.fn(),
  update: vi.fn(), create: vi.fn(), audit: vi.fn(), publishedTraining: vi.fn(), approval: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access.server", () => ({ requireEscalaAccess: mocks.access }));
vi.mock("@/lib/escalas/access", async original => ({ ...await original<typeof import("@/lib/escalas/access")>(),
  requireEscalaCapability: mocks.guard, lockEscalaAccess: mocks.lock }));
vi.mock("@/lib/escalas/global-workforce-draft", () => ({ readWorkforceForDraft: mocks.base }));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: mocks.transaction } }));

const admin = { admin: true, tenantId: "empresa-teste", userId: "admin-teste", accountSessionId: "sessao-teste" };
const command = { branchCode: "06", destinationBranchCode: "11", registration: "0009", startDate: "2027-01-06", endDate: "2027-01-08" };
function request(payload: unknown = command) {
  return new Request("https://example.test/api/escalas/workforce/training-preview", {
    method: "POST", headers: { "content-type": "application/json", origin: "https://example.test" }, body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("ESCALAS_EXTENDED_SNAPSHOT_WRITES", "1");
  vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", "segredo-sintetico-treinamento-00000000000");
  mocks.access.mockResolvedValue({ ok: true, actor: admin });
  mocks.update.mockResolvedValue({ count: 1 });
  mocks.publishedTraining.mockResolvedValue([]);
  mocks.transaction.mockImplementation(callback => callback({
    escalaWorkspace: { findMany: mocks.workspaces, updateMany: mocks.update },
    escalaBranchPolicyVersion: { findFirst: mocks.approval },
    escalaRevision: { findMany: (query: { where: { status?: string } }) =>
      query.where.status === "PUBLISHED" ? mocks.publishedTraining(query) : mocks.revisions(query),
    create: mocks.create }, auditLog: { create: mocks.audit },
  }));
});
afterEach(() => vi.unstubAllEnvs());

function configure(inputs: EscalaInput[], revision = 4, status = "DRAFT", approvalByBranch: Record<string, string> = {}) {
  mocks.workspaces.mockResolvedValue(inputs.map(draft => ({ id: draft.branchCode, branchCode: draft.branchCode,
    startDate: draft.startDate, endDate: draft.endDate, revision, status })));
  mocks.revisions.mockResolvedValue(inputs.map(input => ({ workspaceId: input.branchCode, input, revision, status,
    approvedPolicyVersionId: approvalByBranch[input.branchCode] })));
}

function trainingApproval(input: EscalaInput) {
  const stored = buildEscalaApprovedPolicy({
    input: { ...input, employees: input.employees.map(person => ({ ...person, scheduleMode: person.scheduleMode ?? "TIMED" })) },
    version: 1, selectedSeedAssignments: [],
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
  const employee = { ...newEmployee(42, source.shifts[0].id), registration: command.registration, activeFrom: "2027-01-03",
    name: "Pessoa sintética", role: "Atendente", sector: "Atendimento" };
  source.employees = [{ ...employee, activeUntil: "2027-01-09" }];
  source.assignments = dateRange("2027-01-03", "2027-01-09").map(date => date === "2027-01-05" || date === "2027-01-08"
    ? { date, employeeId: employee.id, kind: "OFF", ...(date === "2027-01-08" ? {} : { locked: false }) }
    : { date, employeeId: employee.id, kind: "WORK", shiftId: source.shifts[0].id, locked: false });
  mocks.base.mockResolvedValue({ revision: 7, snapshot: { version: 1, absences: [],
    people: [{ branchCode: "06", employee, dismissedFrom: null }],
    catalogs: [source, destination].map(draft => ({ branchCode: draft.branchCode, shifts: draft.shifts })),
  } });
  configure([source, destination]);
  return { source, destination };
}

function draftWithManualShift() {
  const { source, destination } = draftFixtures();
  const shiftId = "turno-manual-teste";
  source.employees[0].scheduleMode = "TIMED";
  source.employees[0].manualShiftOverrides = [{
    shiftId, catalogCode: 1550, markings: ["09:00", "13:00", "15:00", "19:24"],
    effectiveFrom: "2027-01-03", effectiveUntil: "2027-01-09",
  }];
  const prepared = materializeManualShiftOverrides(source);
  prepared.assignments = prepared.assignments.map(day => day.kind === "WORK" ? { ...day, shiftId } : day);
  configure([prepared, destination]);
  return { source: prepared, destination, shiftId };
}

describe("POST treinamento entre filiais", () => {
  it("pausa novos vínculos e invalida a escrita mesmo com uma prévia emitida antes do corte", async () => {
    draftFixtures();
    const { confirmationToken } = await (await POST(request())).json();
    expect(confirmationToken).toEqual(expect.any(String));
    mocks.transaction.mockClear();
    vi.stubEnv("ESCALAS_EXTENDED_SNAPSHOT_WRITES", "0");
    const blocked = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "ESCALA_EXTENDED_WRITES_PAUSED" } });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("confere as duas revisões atuais com o tenant da sessão e não escreve dados", async () => {
    draftFixtures();
    const response = await POST(request());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ returnDate: "2027-01-09", sourceDrafts: 1, destinationDrafts: 1,
      conflicts: [], confirmationToken: expect.any(String) });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.guard).toHaveBeenCalledWith(admin, "settings.manage", undefined, expect.any(Object));
    expect(mocks.workspaces).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      tenantId: admin.tenantId, OR: expect.arrayContaining([expect.objectContaining({ branchCode: { in: ["06", "11"] } })]),
    }) }));
    expect(mocks.revisions).toHaveBeenCalledWith(expect.objectContaining({ where: {
      tenantId: admin.tenantId, OR: [{ workspaceId: "06", revision: 4 }, { workspaceId: "11", revision: 4 }],
    } }));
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
    expect(stored[1]).toMatchObject({ employees: destination.employees, assignments: destination.assignments,
      trainingTransfers: [{ id: transferId, direction: "INBOUND", peerWorkspaceId: "06" }] });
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
    expect(stored[1]).toMatchObject({ employees: destination.employees, assignments: destination.assignments,
      trainingTransfers: [{ id: transferId, direction: "INBOUND", days: [
        expect.objectContaining({ date: "2027-01-06", kind: "WORK", clockLabel: "09:00–13:00 / 15:00–19:24", paidMinutes: 504 }),
        expect.objectContaining({ date: "2027-01-07", kind: "WORK", paidMinutes: 504 }),
        expect.objectContaining({ date: "2027-01-08", kind: "OFF" }),
      ] }] });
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
    expect(review.conflicts).toContainEqual(expect.objectContaining({
      date: command.startDate, code: variant === "locked" ? "TRAINING_PROTECTED_DAY" : "TRAINING_MANUAL_SHIFT_MISMATCH",
    }));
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
    mocks.update.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const response = await POST(request({ ...command, action: "CONFIRM", confirmationToken }));
    expect(response.status).toBe(409);
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(mocks.audit).not.toHaveBeenCalled();
    // The first revision was staged in the same transaction, not returned or committed independently.
    expect(mocks.transaction).toHaveBeenCalledTimes(2);
  });

  it("recusa operador antes de consultar qualquer filial e recusa filial idêntica", async () => {
    mocks.access.mockResolvedValueOnce({ ok: true, actor: { ...admin, admin: false } });
    expect((await POST(request())).status).toBe(403);
    expect((await POST(request({ ...command, destinationBranchCode: "06" }))).status).toBe(422);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
