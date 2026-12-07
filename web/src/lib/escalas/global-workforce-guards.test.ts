import type { Prisma } from "@/generated/prisma/client";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { describe, expect, it, vi } from "vitest";
import { checkWorkforceWrite, workforceDraftInfo } from "./global-workforce-binding";
import { escalaWorkforceSnapshotSchema } from "./global-workforce-domain";
import { assertTransferredWorkDoesNotOverlap } from "./global-workforce-publication";
import { editDraftAbsences } from "./manual-absence";
import type { EscalaAssignment, EscalaInput } from "./types";

const person = { ...newEmployee(42), id: "sintetico", registration: "0042", name: "Pessoa sintética", sector: "Caixa",
  role: "Operador", activeFrom: "2026-12-01" };
const absence = (day: number, manual = false): EscalaAssignment => ({
  employeeId: person.id, date: `2026-12-${String(day).padStart(2, "0")}`, kind: "ABSENCE", ...(manual ? { absenceSource: "MANUAL" } : {}),
});
const date = "2026-12-05";
function fixture() {
  const input: EscalaInput = { ...newInput("07", "Destino sintético", "2026-12", 42), employees: [person],
    assignments: [absence(3, true), absence(4), absence(5, true), { ...absence(6, true), locked: true }] };
  const snapshot = escalaWorkforceSnapshotSchema.parse({
    version: 1, people: [{ branchCode: "07", employee: person, dismissedFrom: null, previousBranchCodes: ["06"] }],
    catalogs: [{ branchCode: "07", shifts: [] }, { branchCode: "06", shifts: [] }],
    absences: [{ registration: person.registration, startDate: "2026-12-03", endDate: "2026-12-04", source: "FPHI105" }],
  });
  const state = { baseRevision: 2, managedAbsenceKeys: [[person.id, "2026-12-04"]], managedEmploymentEnds: [] };
  const base = { revision: 2, snapshot };
  const findMany = vi.fn(async (_arg: unknown): Promise<unknown[]> => []);
  const tx = { escalaWorkforce: { findUnique: async () => base },
    escalaWorkspace: { findFirst: async () => ({ workforceState: state }), findMany } } as unknown as Prisma.TransactionClient;
  return { tx, findMany, base, input, state, draft: { id: "plano", revision: 3, input, status: "DRAFT" as const } };
}

describe("ajustes antigos com base global ativa", () => {
  it("não reabre no recorte um dia afastado na Base Global com trabalho histórico", async () => {
    const { tx, input, draft, base } = fixture();
    input.scheduleWorkbookDates = ["2026-12-03"];
    input.assignments = [absence(3, true), { employeeId: person.id, date: "2026-12-04", kind: "WORK", shiftId: "day", locked: false }];
    await expect(checkWorkforceWrite(tx, "empresa", draft, input)).resolves.toMatchObject(base);
    const expanded = { ...input, scheduleWorkbookDates: ["2026-12-03", "2026-12-04"] };
    await expect(checkWorkforceWrite(tx, "empresa", draft, expanded)).rejects.toMatchObject({
      code: "ESCALA_WORKBOOK_ABSENCE_SCOPE", message: expect.stringContaining("04/12/2026"),
    });
    input.assignments[1] = absence(4);
    await expect(checkWorkforceWrite(tx, "empresa", draft, { ...expanded, assignments: input.assignments })).resolves.toMatchObject(base);
  });

  it("confirma FPRE136 pela matrícula e referência atuais da filial, preservando fontes legadas locais", async () => {
    const { tx, input, state, base } = fixture();
    const sourceSchedule = { report: "FPRE136" as const, code: "42", description: "Jornada sintética",
      weekday: "07:36-11:30 / 13:30-18:00", saturday: "00:00-00:00 / 00:00-00:00" };
    const confirmed = { ...person, id: "confirmado-no-rascunho", sourceSchedule: { ...sourceSchedule } };
    const legacy = { ...person, id: "legado", registration: "0043", sourceSchedule };
    const different = { ...person, id: "horario-antigo", registration: "0044", sourceSchedule };
    const official = base.snapshot.people[0].employee;
    official.sourceSchedule = sourceSchedule;
    base.snapshot.people.push(
      { branchCode: "07", employee: { ...official, id: legacy.id, registration: legacy.registration, sourceSchedule: undefined }, dismissedFrom: null },
      { branchCode: "07", employee: { ...official, id: different.id, registration: different.registration,
        sourceSchedule: { ...sourceSchedule, weekday: "08:36-12:30 / 14:30-19:00" } }, dismissedFrom: null },
    );
    input.employees = [confirmed, legacy, different];
    const before = structuredClone(input.employees);
    await expect(workforceDraftInfo(tx, "empresa", input, state)).resolves.toMatchObject({
      needsSync: false, officialFpre136EmployeeIds: [confirmed.id],
    });
    expect(input.employees).toEqual(before);
  });

  it("omite só a apresentação da folga de afastamento aberto na data projetada e atual", async () => {
    const { tx, input, state, base } = fixture();
    base.snapshot.absences[0].endDate = null;
    const original = structuredClone(input);
    await expect(workforceDraftInfo(tx, "empresa", input, state)).resolves.toMatchObject({
      needsSync: false, openEndedAbsenceEmployeeIds: [person.id],
    });
    expect(input).toEqual(original);
    await expect(workforceDraftInfo(tx, "empresa", input, { ...state, baseRevision: 1 })).resolves.toEqual({ needsSync: true });
    expect(await workforceDraftInfo(tx, "empresa", { ...input, assignments: [] }, state)).not.toHaveProperty("openEndedAbsenceEmployeeIds");
    expect(await workforceDraftInfo(tx, "empresa", { ...input, branchCode: "06" }, state)).not.toHaveProperty("openEndedAbsenceEmployeeIds");
    base.snapshot.absences[0].startDate = "2026-12-07";
    expect(await workforceDraftInfo(tx, "empresa", input, state)).not.toHaveProperty("openEndedAbsenceEmployeeIds");
  });

  it("permite corrigir só o dia manual fora da base após o retorno, sem remover a base ou desbloquear dias", async () => {
    const { tx, input, state, draft, base } = fixture();
    await expect(workforceDraftInfo(tx, "empresa", input, state)).resolves.toEqual({
      needsSync: false, officialFpre136EmployeeIds: [], legacyAbsenceDays: [[person.id, date]],
    });
    const command = { action: "REMOVE_ABSENCE" as const, employeeId: person.id, startDate: date, endDate: date };
    const next = editDraftAbsences(input, command, false).input;
    await expect(checkWorkforceWrite(tx, "empresa", draft, next, { absenceCommand: command })).resolves.toMatchObject(base);
    expect(next.assignments).toEqual([absence(3, true), absence(4), { ...absence(6, true), locked: true }]);

    const range = { ...command, startDate: "2026-12-03" };
    await expect(checkWorkforceWrite(tx, "empresa", draft, editDraftAbsences(input, range, true).input, { absenceCommand: range }))
      .rejects.toMatchObject({ code: "ESCALA_WORKFORCE_MANAGED" });
    await expect(checkWorkforceWrite(tx, "empresa", draft, next)).rejects.toMatchObject({ code: "ESCALA_WORKFORCE_MANAGED" });
  });
});

describe("continuidade de uma transferência entre filiais", () => {
  it("recusa sobreposição na origem publicada mesmo sem histórico de transferência na primeira importação", async () => {
    const { tx, input, base, findMany } = fixture();
    delete base.snapshot.people[0].previousBranchCodes;
    const shift = { id: "turno", name: "Turno sintético", segments: [{ start: 1320, end: 1560, kind: "WORK" as const }] };
    const draft = { ...input, assignments: [{ employeeId: person.id, date, kind: "DUTY" as const }] };
    const oldId = "outra-revisao";
    const published: EscalaInput = { ...input, branchCode: "06", branchName: "Origem sintética", shifts: [shift],
      employees: [{ ...person, id: oldId, shiftIds: [shift.id] }],
      assignments: [{ employeeId: oldId, date: "2026-12-04", kind: "WORK", shiftId: shift.id }] };
    findMany.mockResolvedValue([{ branchCode: "06", revisions: [{ input: published }] }]);
    await expect(assertTransferredWorkDoesNotOverlap(tx, "empresa", draft, base.snapshot))
      .rejects.toMatchObject({ code: "ESCALA_TRANSFER_PUBLISHED_OVERLAP", message: expect.stringContaining(date) });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tenantId: "empresa", branchCode: { not: "07" } }),
    }));
    const later = { ...draft, assignments: [{ ...draft.assignments[0], date: "2026-12-06" }] };
    await expect(assertTransferredWorkDoesNotOverlap(tx, "empresa", later, base.snapshot)).resolves.toBeUndefined();
  });
});
