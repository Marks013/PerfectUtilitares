import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { absencePropagationNotice } from "@/components/escalas/absences/absence-propagation-notice";
import type { EscalaActor } from "../access/access";
import { changedAbsenceDays, withAbsencePropagation } from "./global-workforce-absence-propagation";
import { escalaWorkforceSnapshotSchema } from "./global-workforce-domain";
import type { EscalaInput, EscalaShift } from "../types";

const db = vi.hoisted(() => ({ base: vi.fn(), drafts: vi.fn(), row: vi.fn(), revision: vi.fn(), update: vi.fn(), append: vi.fn(), audit: vi.fn() }));
vi.mock("../planning-context.server", () => ({ planningContext: async (_actor: unknown, _id: string, input: unknown) => input }));
vi.mock("../access/access", async original => ({
  ...(await original<typeof import("../access/access")>()),
  lockEscalaAccess: vi.fn(),
  requireEscalaCapability: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const tx = {
    escalaWorkforce: { findUnique: db.base },
    escalaWorkspace: { findMany: db.drafts, findFirst: db.row, updateMany: db.update },
    escalaRevision: { findUnique: db.revision, create: db.append },
    auditLog: { create: db.audit },
  };
  return { prisma: { ...tx, $transaction: (work: (client: typeof tx) => unknown) => work(tx) } };
});

const actor: EscalaActor = { tenantId: "t1", userId: "u1", admin: true };
const shift: EscalaShift = {
  id: "turno",
  name: "Diurno",
  segments: [
    { start: 480, end: 720, kind: "WORK" },
    { start: 720, end: 780, kind: "BREAK" },
    { start: 780, end: 1020, kind: "WORK" },
  ],
};
const person = {
  ...newEmployee(40, shift.id),
  id: "e1",
  registration: "0001",
  name: "Pessoa",
  activeFrom: "2027-02-01",
  sector: "Caixa",
  role: "Cargo",
  scheduleMode: "TIMED" as const,
};

function draft(locked = false): EscalaInput {
  const input = newInput("06", "BIG", "2027-02", 40);
  return {
    ...input,
    shifts: [shift],
    employees: [person],
    assignments: [
      { employeeId: "e1", date: "2027-02-08", kind: "WORK", shiftId: shift.id, locked },
      { employeeId: "e1", date: "2027-02-12", kind: "ABSENCE", absenceSource: "MANUAL" },
    ],
  };
}

const snapshot = (dates: [string, string][]) =>
  escalaWorkforceSnapshotSchema.parse({
    version: 1,
    people: [{ branchCode: "06", dismissedFrom: null, employee: { ...person, id: "global" } }],
    catalogs: [{ branchCode: "06", shifts: [shift] }],
    absences: dates.map(([startDate, endDate]) => ({ registration: "0001", startDate, endDate, source: "MANUAL" })),
  });
const before = snapshot([]);
const after = snapshot([["2027-02-08", "2027-02-09"]]);

function store(input: EscalaInput, baseRevision: number, branchCode = "06") {
  db.base.mockResolvedValueOnce({ revision: 1, snapshot: before }).mockResolvedValueOnce({ revision: 2, snapshot: after });
  const workforceState = { baseRevision, managedAbsenceKeys: [], managedEmploymentEnds: [] };
  db.drafts.mockResolvedValue([{ id: "w1", branchCode, startDate: input.startDate, endDate: input.endDate, workforceState }]);
  db.row.mockResolvedValue({ revision: 4, workforceState });
  db.revision.mockResolvedValue({ status: "DRAFT", input, approvedPolicyVersionId: null });
  db.update.mockResolvedValue({ count: 1 });
}
const save = () => withAbsencePropagation(actor, { action: "SET_ABSENCE" }, async () => ({ revision: 2, changed: true }));

beforeEach(() => vi.resetAllMocks());

describe("afastamento da Base Global nos rascunhos", () => {
  it("não lê a base para comandos que não são de afastamento", async () => {
    await expect(withAbsencePropagation(actor, { action: "DISMISS_PERSON" }, async () => ({ revision: 2, changed: true }))).resolves.toEqual({
      revision: 2,
      changed: true,
    });
    expect(db.base).not.toHaveBeenCalled();
  });

  it("aponta apenas os dias que mudaram", () => {
    expect([...changedAbsenceDays(before, after, "06", "2027-02-01", "2027-02-28")]).toEqual(["0001\u00002027-02-08", "0001\u00002027-02-09"]);
    expect(changedAbsenceDays(before, after, "07", "2027-02-01", "2027-02-28").size).toBe(0);
  });

  it("grava o afastamento no rascunho aberto e mantém o restante da grade", async () => {
    store(draft(), 1);
    await expect(save()).resolves.toMatchObject({ drafts: { updated: 1, blocked: [], failed: [] } });
    expect(db.drafts.mock.lastCall?.[0].where).toEqual({ tenantId: "t1", status: "DRAFT" });
    const saved = db.append.mock.lastCall?.[0].data;
    expect(saved).toMatchObject({ revision: 5, status: "DRAFT" });
    expect(saved.input.assignments.map((day: { date: string; kind: string }) => `${day.date} ${day.kind}`).sort()).toEqual([
      "2027-02-08 ABSENCE",
      "2027-02-09 ABSENCE",
      "2027-02-12 ABSENCE",
    ]);
    expect(db.update.mock.lastCall?.[0].data.workforceState).toMatchObject({ baseRevision: 2 });
  });

  it("retira do rascunho o afastamento excluído na base e libera os dias", async () => {
    const input = draft();
    input.assignments = [
      { employeeId: "e1", date: "2027-02-08", kind: "ABSENCE" },
      { employeeId: "e1", date: "2027-02-09", kind: "ABSENCE" },
    ];
    store(input, 1);
    db.base.mockReset().mockResolvedValueOnce({ revision: 1, snapshot: after }).mockResolvedValueOnce({ revision: 2, snapshot: before });
    await expect(save()).resolves.toMatchObject({ drafts: { updated: 1 } });
    expect(db.append.mock.lastCall?.[0].data.input.assignments).toEqual([]);
  });

  it("não troca dia fixado, diz quem e quando e mantém o aviso de atualização", async () => {
    store(draft(true), 1);
    const result = await save();
    expect(result.drafts).toMatchObject({ updated: 0, blocked: [{ registration: "0001", dates: ["2027-02-08"] }] });
    expect(db.append).not.toHaveBeenCalled();
    expect(db.update.mock.lastCall?.[0].data.workforceState).toMatchObject({ baseRevision: 1 });
    expect(absencePropagationNotice(result.drafts)).toContain("Filial 06, 02/2027: a matrícula 0001 não foi atualizada (dia(s) 08/02");
  });

  it("não esconde outras mudanças pendentes do rascunho", async () => {
    // The draft stopped at revision 1; revision 2 already brought something it has not reviewed.
    store(draft(), 1);
    db.base.mockReset().mockResolvedValueOnce({ revision: 2, snapshot: before }).mockResolvedValueOnce({ revision: 3, snapshot: after });
    await withAbsencePropagation(actor, { action: "SET_ABSENCE" }, async () => ({ revision: 3, changed: true }));
    expect(db.append).toHaveBeenCalledOnce();
    expect(db.update.mock.lastCall?.[0].data.workforceState).toMatchObject({ baseRevision: 1 });
  });

  it("só marca a base como vista no rascunho de outra filial", async () => {
    store(draft(), 1, "07");
    await expect(save()).resolves.toMatchObject({ drafts: { updated: 0 } });
    expect(db.row).not.toHaveBeenCalled();
    expect(db.update.mock.lastCall?.[0].data).toEqual({ workforceState: expect.objectContaining({ baseRevision: 2 }) });
  });

  it("não aplica sozinho quando a mudança da base não é só de afastamento", async () => {
    store(draft(), 1);
    db.base
      .mockReset()
      .mockResolvedValueOnce({ revision: 1, snapshot: before })
      .mockResolvedValueOnce({ revision: 2, snapshot: { ...after, people: [{ ...after.people[0], dismissedFrom: "2027-02-20" }] } });
    await expect(save()).resolves.toEqual({ revision: 2, changed: true });
    expect(db.drafts).not.toHaveBeenCalled();
  });
});
