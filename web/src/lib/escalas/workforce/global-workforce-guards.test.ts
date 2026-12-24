import { db, type Transaction } from "@/lib/db";
import { dbFake } from "@/test/db-fake";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { describe, expect, it, vi } from "vitest";
import { checkWorkforceWrite, workforceDraftInfo } from "./global-workforce-binding";
import { escalaWorkforceSnapshotSchema } from "./global-workforce-domain";
import { assertTransferredWorkDoesNotOverlap } from "./global-workforce-publication";
import { editDraftAbsences } from "../roster/manual-absence";
import type { EscalaAssignment, EscalaInput, EscalaTrainingTransfer } from "../types";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const person = {
  ...newEmployee(42),
  id: "sintetico",
  registration: "0042",
  name: "Pessoa sintética",
  sector: "Caixa",
  role: "Operador",
  activeFrom: "2026-12-01",
};
const absence = (day: number, manual = false): EscalaAssignment => ({
  employeeId: person.id,
  date: `2026-12-${String(day).padStart(2, "0")}`,
  kind: "ABSENCE",
  ...(manual ? { absenceSource: "MANUAL" } : {}),
});
const date = "2026-12-05";
function fixture() {
  const input: EscalaInput = {
    ...newInput("07", "Destino sintético", "2026-12", 42),
    employees: [person],
    assignments: [absence(3, true), absence(4), absence(5, true), { ...absence(6, true), locked: true }],
  };
  const snapshot = escalaWorkforceSnapshotSchema.parse({
    version: 1,
    people: [{ branchCode: "07", employee: person, dismissedFrom: null, previousBranchCodes: ["06"] }],
    catalogs: [
      { branchCode: "07", shifts: [] },
      { branchCode: "06", shifts: [] },
    ],
    absences: [{ registration: person.registration, startDate: "2026-12-03", endDate: "2026-12-04", source: "FPHI105" }],
  });
  const state = { baseRevision: 2, managedAbsenceKeys: [[person.id, "2026-12-04"]], managedEmploymentEnds: [] };
  const base = { revision: 2, snapshot };
  dbFake.reset();
  dbFake.models.EscalaWorkforce.first.mockResolvedValue(base);
  dbFake.models.EscalaWorkspace.first.mockResolvedValue({ workforceState: state });
  const findMany = dbFake.models.EscalaWorkspace.all;
  const tx = db as unknown as Transaction;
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
      code: "ESCALA_WORKBOOK_ABSENCE_SCOPE",
      message: expect.stringContaining("04/12/2026"),
    });
    input.assignments[1] = absence(4);
    await expect(checkWorkforceWrite(tx, "empresa", draft, { ...expanded, assignments: input.assignments })).resolves.toMatchObject(base);
  });

  it("confirma FPRE136 pela matrícula e referência atuais da filial, preservando fontes legadas locais", async () => {
    const { tx, input, state, base } = fixture();
    const sourceSchedule = {
      report: "FPRE136" as const,
      code: "42",
      description: "Jornada sintética",
      weekday: "07:36-11:30 / 13:30-18:00",
      saturday: "00:00-00:00 / 00:00-00:00",
    };
    const confirmed = { ...person, id: "confirmado-no-rascunho", sourceSchedule: { ...sourceSchedule } };
    const legacy = { ...person, id: "legado", registration: "0043", sourceSchedule };
    const different = { ...person, id: "horario-antigo", registration: "0044", sourceSchedule };
    const official = base.snapshot.people[0].employee;
    official.sourceSchedule = sourceSchedule;
    base.snapshot.people.push(
      { branchCode: "07", employee: { ...official, id: legacy.id, registration: legacy.registration, sourceSchedule: undefined }, dismissedFrom: null },
      {
        branchCode: "07",
        employee: {
          ...official,
          id: different.id,
          registration: different.registration,
          sourceSchedule: { ...sourceSchedule, weekday: "08:36-12:30 / 14:30-19:00" },
        },
        dismissedFrom: null,
      },
    );
    input.employees = [confirmed, legacy, different];
    const before = structuredClone(input.employees);
    await expect(workforceDraftInfo(tx, "empresa", input, state)).resolves.toMatchObject({
      needsSync: false,
      officialFpre136EmployeeIds: [confirmed.id],
    });
    expect(input.employees).toEqual(before);
  });

  it("omite só a apresentação da folga de afastamento aberto na data projetada e atual", async () => {
    const { tx, input, state, base } = fixture();
    base.snapshot.absences[0].endDate = null;
    const original = structuredClone(input);
    await expect(workforceDraftInfo(tx, "empresa", input, state)).resolves.toMatchObject({
      needsSync: false,
      openEndedAbsenceEmployeeIds: [person.id],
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
      needsSync: false,
      officialFpre136EmployeeIds: [],
      legacyAbsenceDays: [[person.id, date]],
    });
    const command = { action: "REMOVE_ABSENCE" as const, employeeId: person.id, startDate: date, endDate: date };
    const next = editDraftAbsences(input, command, false).input;
    await expect(checkWorkforceWrite(tx, "empresa", draft, next, { absenceCommand: command })).resolves.toMatchObject(base);
    expect(next.assignments).toEqual([absence(3, true), absence(4), { ...absence(6, true), locked: true }]);

    const range = { ...command, startDate: "2026-12-03" };
    await expect(checkWorkforceWrite(tx, "empresa", draft, editDraftAbsences(input, range, true).input, { absenceCommand: range })).rejects.toMatchObject({
      code: "ESCALA_WORKFORCE_MANAGED",
    });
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
    const published: EscalaInput = {
      ...input,
      branchCode: "06",
      branchName: "Origem sintética",
      shifts: [shift],
      employees: [{ ...person, id: oldId, shiftIds: [shift.id] }],
      assignments: [{ employeeId: oldId, date: "2026-12-04", kind: "WORK", shiftId: shift.id }],
    };
    findMany.mockResolvedValueOnce([{ branchCode: "06", revisions: [{ input: published }] }]).mockResolvedValue([]);
    await expect(assertTransferredWorkDoesNotOverlap(tx, "empresa", draft, base.snapshot)).rejects.toMatchObject({
      code: "ESCALA_TRANSFER_PUBLISHED_OVERLAP",
      message: expect.stringContaining(date),
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: "empresa", branchCode: { not: "07" } }),
      }),
    );
    const later = { ...draft, assignments: [{ ...draft.assignments[0], date: "2026-12-06" }] };
    findMany.mockResolvedValueOnce([{ branchCode: "06", revisions: [{ input: published }] }]);
    await expect(assertTransferredWorkDoesNotOverlap(tx, "empresa", later, base.snapshot)).resolves.toBeUndefined();
  });

  function trainingPair(overnight = false) {
    const shift = {
      id: "treino",
      name: "Turno de teste",
      segments: overnight ? [{ start: 1320, end: 1560, kind: "WORK" as const }] : [{ start: 480, end: 720, kind: "WORK" as const }],
    };
    const date = overnight ? "2026-12-04" : "2026-12-05";
    const last = overnight ? "2026-12-05" : date;
    const outgoing: EscalaTrainingTransfer = {
      id: "realocacao",
      direction: "OUTBOUND",
      peerWorkspaceId: "destino",
      peerBranchCode: "11",
      employeeId: person.id,
      registration: person.registration,
      employeeName: person.name,
      startDate: date,
      endDate: last,
      days: [
        { date, kind: "WORK", clockLabel: overnight ? "22:00–02:00" : "08:00–12:00", paidMinutes: 240, ...(overnight ? { overnight: true } : {}) },
        ...(overnight ? [{ date: last, kind: "OFF" as const }] : []),
      ],
    };
    const origin: EscalaInput = {
      ...newInput("06", "Origem", "2026-12", 42),
      shifts: [shift],
      employees: [{ ...person, shiftIds: [shift.id] }],
      assignments: [{ employeeId: person.id, date, kind: "WORK", shiftId: shift.id, locked: true }],
      trainingTransfers: [outgoing],
    };
    const destination: EscalaInput = {
      ...newInput("11", "Destino", "2026-12", 42),
      employees: [],
      assignments: [],
      trainingTransfers: [{ ...outgoing, direction: "INBOUND", peerWorkspaceId: "origem", peerBranchCode: "06" }],
    };
    return { origin, destination };
  }

  const asRow = (input: EscalaInput, revision = 3) => ({ branchCode: input.branchCode, revision, revisions: [{ revision, input }] });
  const ordinaryDraft = (input: EscalaInput): EscalaInput => ({
    ...input,
    trainingTransfers: undefined,
    employees: [person],
    assignments: [{ employeeId: person.id, date, kind: "DUTY" }],
  });

  it.each(["PUBLISHED", "DRAFT"] as const)("permite o par recíproco em qualquer ordem com a outra filial em %s", async status => {
    const { tx, base, findMany } = fixture();
    const { origin, destination } = trainingPair(true);
    for (const [current, peer] of [
      [origin, destination],
      [destination, origin],
    ]) {
      findMany.mockResolvedValueOnce(status === "PUBLISHED" ? [asRow(peer)] : []).mockResolvedValueOnce(status === "DRAFT" ? [asRow(peer)] : []);
      await expect(assertTransferredWorkDoesNotOverlap(tx, "empresa", current, base.snapshot)).resolves.toBeUndefined();
    }
  });

  it("recusa publicar o espelho se a origem tem somente jornada comum publicada, mesmo com lotação oficial na origem", async () => {
    const { tx, base, findMany } = fixture();
    base.snapshot.people[0].branchCode = "06";
    const { origin, destination } = trainingPair();
    findMany.mockResolvedValueOnce([asRow({ ...origin, trainingTransfers: undefined })]);
    await expect(assertTransferredWorkDoesNotOverlap(tx, "empresa", destination, base.snapshot)).rejects.toMatchObject({
      code: "ESCALA_TRANSFER_PUBLISHED_OVERLAP",
      message: expect.stringContaining(date),
    });
  });

  it.each(["PUBLISHED", "DRAFT"] as const)(
    "recusa trabalho comum de outra filial sobre a madrugada do treinamento %s, sem precisar do snapshot",
    async status => {
      const { tx, input, findMany } = fixture();
      const { destination } = trainingPair(true);
      findMany.mockResolvedValueOnce(status === "PUBLISHED" ? [asRow(destination)] : []).mockResolvedValueOnce(status === "DRAFT" ? [asRow(destination)] : []);
      await expect(assertTransferredWorkDoesNotOverlap(tx, "empresa", ordinaryDraft(input))).rejects.toMatchObject({
        code: status === "PUBLISHED" ? "ESCALA_TRANSFER_PUBLISHED_OVERLAP" : "ESCALA_TRAINING_OVERLAP",
        message: expect.stringContaining(date),
      });
    },
  );

  it("recusa vínculos não recíprocos, inclusive quando o ID coincide", async () => {
    const { tx, findMany } = fixture();
    const { origin, destination } = trainingPair();
    const link = destination.trainingTransfers?.[0] as EscalaTrainingTransfer;
    for (const changed of [
      { ...link, id: "outra-realocacao" },
      { ...link, peerBranchCode: "09" },
      { ...link, direction: "OUTBOUND" as const },
    ]) {
      findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([asRow({ ...destination, trainingTransfers: [changed] })]);
      await expect(assertTransferredWorkDoesNotOverlap(tx, "empresa", origin)).rejects.toMatchObject({ code: "ESCALA_TRAINING_OVERLAP" });
    }
  });

  it("não trata um vínculo cancelado na revisão atual de rascunho como reserva", async () => {
    const { tx, input, findMany } = fixture();
    const { destination } = trainingPair();
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([asRow({ ...destination, trainingTransfers: undefined }, 5)]);
    await expect(assertTransferredWorkDoesNotOverlap(tx, "empresa", ordinaryDraft(input))).resolves.toBeUndefined();
    expect(findMany.mock.calls[1][0]).toMatchObject({
      where: { status: "DRAFT", tenantId: "empresa" },
      select: {
        revisions: { where: { status: "DRAFT", tenantId: "empresa" }, orderBy: { revision: "desc" }, take: 1 },
      },
    });
  });
});
