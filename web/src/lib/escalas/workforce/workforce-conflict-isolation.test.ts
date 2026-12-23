import { describe, expect, it } from "vitest";
import { type EscalaWorkforceSnapshot, escalaWorkforceSnapshotSchema } from "./global-workforce-domain";
import { projectWorkforceForDraft } from "./global-workforce-draft";
import { materializeEscalaWorkforceDraft } from "./global-workforce-projection";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "../types";
import { isolateWorkforceConflicts } from "./workforce-conflict";

const day = (date: number) => `2026-12-${String(date).padStart(2, "0")}`;
const shift: EscalaShift = { id: "turno-local", name: "Diurno", segments: [{ start: 480, end: 720, kind: "WORK" }] };
const off = (date: number, locked = false): EscalaAssignment => ({ employeeId: "local", date: day(date), kind: "OFF", locked });
const work = (date: number): EscalaAssignment => ({ ...off(date), kind: "WORK", shiftId: shift.id });
const absence = (date: number): EscalaAssignment => ({ employeeId: "local", date: day(date), kind: "ABSENCE" });
const key = (date: number) => `local\0${day(date)}`;

function fixture(assignments: EscalaAssignment[] = []) {
  const employee: EscalaEmployee = {
    id: "local",
    registration: "0007",
    name: "Pessoa sintética",
    role: "Atendente",
    sector: "Caixa",
    weeklyHours: 40,
    scheduleMode: "TIMED",
    shiftIds: [shift.id],
    activeFrom: day(1),
    offMode: "VARIABLE",
    fixedOffDays: [],
    offPattern: "ANY",
    maxConsecutiveSundays: 1,
    preferredOffDays: [],
    historyKnown: false,
    history: [],
  };
  const input: EscalaInput = {
    branchCode: "01",
    branchName: "Filial sintética",
    schemaVersion: 1,
    timeZone: "America/Sao_Paulo",
    planningWeekStartsOn: "SUNDAY",
    startDate: day(1),
    endDate: day(31),
    defaultWeeklyHours: 40,
    policy: {
      source: "Cenário sintético",
      validFrom: day(1),
      validUntil: day(31),
      reviewed: true,
      reviewedBy: "Teste",
      weeklyLimit: 40,
      dailyLimitMinutes: 480,
      compensationAuthorized: false,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      closedDates: [day(25)],
      holidayDates: [day(25)],
      authorizedHolidayDates: [],
      holidayRestAllowed: false,
      nightWorkReviewed: false,
    },
    demands: [],
    employees: [employee],
    shifts: [shift],
    assignments,
    generationBasis: "a".repeat(64),
    coverageBasis: "b".repeat(64),
  };
  const snapshot = escalaWorkforceSnapshotSchema.parse({
    version: 1,
    people: [{ branchCode: "01", dismissedFrom: null, employee: { ...employee, id: "global" } }],
    catalogs: [
      { branchCode: "01", shifts: [shift] },
      { branchCode: "02", shifts: [] },
    ],
    absences: [],
  });
  return { workspace: { status: "DRAFT" as const, input }, snapshot };
}

function addAbsence(snapshot: EscalaWorkforceSnapshot, start: number, end: number | null) {
  snapshot.absences.push({ registration: "0007", startDate: day(start), endDate: end === null ? null : day(end), source: "FPHI105" });
}

function twoPeople(assignments: EscalaAssignment[]) {
  const { workspace, snapshot } = fixture(assignments);
  const other = { ...workspace.input.employees[0], id: "outro", registration: "0008", name: "Outra pessoa" };
  workspace.input.employees.push(other);
  snapshot.people.push(escalaWorkforceSnapshotSchema.shape.people.element.parse({ ...snapshot.people[0], employee: { ...other, id: "global-outro" } }));
  return { workspace, snapshot };
}

describe("conflito isolado por pessoa na sincronização da Base Global", () => {
  const blocked = { ...work(19), locked: true };

  it("sem isolamento, o conflito de uma pessoa interrompe a sincronização inteira", () => {
    const { workspace, snapshot } = twoPeople([blocked]);
    addAbsence(snapshot, 19, 19);
    addAbsence(snapshot, 10, 10);
    expect(() => materializeEscalaWorkforceDraft(workspace, snapshot)).toThrow(
      expect.objectContaining({ context: expect.objectContaining({ reason: "PROTECTED_ABSENCE", registration: "0007" }) }),
    );
  });

  it("mantém a pessoa em conflito como salva e sincroniza as demais", async () => {
    const { workspace, snapshot } = twoPeople([blocked]);
    addAbsence(snapshot, 19, 19);
    snapshot.absences.push({ registration: "0008", startDate: day(10), endDate: day(10), source: "FPHI105" });
    const { value, skipped } = await isolateWorkforceConflicts(skip =>
      projectWorkforceForDraft(workspace.input, null, { revision: 3, snapshot }, { skipRegistrations: skip }),
    );
    expect(skipped).toEqual([expect.objectContaining({ registration: "0007", reason: "PROTECTED_ABSENCE", date: day(19) })]);
    expect(skipped[0].action).toContain("Compare o afastamento");
    expect(value.input.assignments).toContainEqual(blocked);
    expect(value.input.assignments).toContainEqual({ employeeId: "outro", date: day(10), kind: "ABSENCE" });
    expect(value.state.managedAbsenceKeys).toEqual([["outro", day(10)]]);
    expect(value.changed).toBe(true);
  });

  it("junta todos os dias em conflito da mesma pessoa", async () => {
    const { workspace, snapshot } = twoPeople([blocked, { ...work(21), locked: true }]);
    addAbsence(snapshot, 19, 21);
    const { skipped } = await isolateWorkforceConflicts(skip =>
      projectWorkforceForDraft(workspace.input, null, { revision: 3, snapshot }, { skipRegistrations: skip }),
    );
    expect(skipped).toEqual([expect.objectContaining({ registration: "0007", date: day(19), dates: [day(19), day(21)] })]);
  });

  it("diz por que um vínculo com horário manual não pode ser retirado sozinho", async () => {
    const { workspace, snapshot } = twoPeople([]);
    workspace.input.employees[0].manualShiftOverrides = [
      { shiftId: shift.id, effectiveFrom: day(1), effectiveUntil: day(31), catalogCode: 1500, markings: ["08:00", "12:00", "12:00", "12:00"] },
    ];
    snapshot.people[0].listed = false;
    const { skipped } = await isolateWorkforceConflicts(skip =>
      projectWorkforceForDraft(workspace.input, null, { revision: 3, snapshot }, { skipRegistrations: skip }),
    );
    expect(skipped[0]?.message).toContain("saiu da equipe desta filial sem data de desligamento");
  });

  it("não isola conflito sem pessoa identificada", async () => {
    const { workspace, snapshot } = fixture([]);
    await expect(
      isolateWorkforceConflicts(() => materializeEscalaWorkforceDraft({ ...workspace, input: { ...workspace.input, branchCode: "03" } }, snapshot)),
    ).rejects.toThrow("não tem uma equipe global confirmada");
  });

  it("preserva o controle de afastamento já gerenciado da pessoa isolada", () => {
    const owned = { ...absence(19) };
    const { workspace, snapshot } = fixture([owned]);
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, new Set([key(19)]), undefined, { skipRegistrations: new Set(["0007"]) });
    expect(projected.input.assignments).toEqual([owned]);
    expect(projected.managedAbsenceKeys).toEqual(new Set([key(19)]));
  });
});
