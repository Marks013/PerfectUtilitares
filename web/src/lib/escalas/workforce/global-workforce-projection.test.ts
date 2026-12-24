import { describe, expect, it } from "vitest";
import { presenceDay } from "../hours/clock-control";
import { dateRange } from "../dates";
import { matchesRestOnlyReferences, prepareGeneration } from "../generation/generation";
import { type EscalaWorkforceSnapshot, escalaWorkforceSnapshotSchema } from "./global-workforce-domain";
import { projectWorkforceForDraft } from "./global-workforce-draft";
import { materializeEscalaWorkforceDraft } from "./global-workforce-projection";
import { planWorkforceDraftUpdate } from "./global-workforce-sync-impact";
import { branchWorkforceClockId } from "./global-workforce-shift-rules";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { manualCatalogShift, materializeManualShiftOverrides, withManualShiftOverride } from "../shift-catalog/manual-override";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "../types";
import { protectedRestFrom, validateEscalaProposal } from "../validation/validation";
import { workforceClock } from "./workforce-clock";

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

function preparedJanuaryFixture() {
  const keptDay = { ...off(2, true), date: "2027-01-02" };
  const { workspace, snapshot } = fixture([keptDay]);
  const { input } = workspace;
  input.branchCode = "06";
  input.startDate = "2027-01-01";
  input.endDate = "2027-01-31";
  input.defaultWeeklyHours = 42;
  input.policy = {
    ...input.policy,
    validFrom: input.startDate,
    validUntil: input.endDate,
    weeklyLimit: 42,
    dailyLimitMinutes: 504,
    closedDates: [],
    holidayDates: [],
  };
  const clock = (id: string, markings: TurnoClockMarks) =>
    manualCatalogShift({
      shiftId: id,
      markings,
      catalogCode: null,
      effectiveFrom: input.startDate,
      effectiveUntil: input.endDate,
    });
  const fromReport = clock("importado-44h", ["08:00", "12:00", "13:00", "16:20"]);
  const prepared = clock("preparado-42h", ["08:00", "12:24", "13:24", "17:24"]);
  const weekday = "08:00-12:00 / 13:00-16:20";
  const report = { report: "FPRE136" as const, code: "0044", description: "Referência sintética 44h", weekday, saturday: weekday };
  input.shifts = [prepared];
  Object.assign(input.employees[0], { weeklyHours: 42, weeklyHoursMode: "BRANCH", shiftIds: [prepared.id], sourceSchedule: report });
  const source = snapshot.people[0].employee;
  Object.assign(source, { weeklyHours: 44, shiftIds: [fromReport.id], sourceSchedule: { ...report }, name: "Pessoa atualizada" });
  snapshot.people[0].branchCode = input.branchCode;
  snapshot.catalogs = [{ branchCode: input.branchCode, shifts: [fromReport] }];
  return { workspace, snapshot, source, clock, prepared, keptDay, fromReport };
}

describe("projeção da base global no rascunho", () => {
  it("leva a jornada escolhida no cadastro para o rascunho e a retira quando o cadastro volta ao padrão", () => {
    const { workspace, snapshot } = fixture();
    snapshot.people[0].employee.journey = "24H";
    const chosen = materializeEscalaWorkforceDraft(workspace, snapshot).input;
    expect(chosen.employees[0].journey).toBe("24H");
    delete snapshot.people[0].employee.journey;
    expect(materializeEscalaWorkforceDraft({ ...workspace, input: chosen }, snapshot).input.employees[0].journey).toBeUndefined();
  });

  it("preserva matrícula, ID interno, folgas, horários, contexto e assinatura quando não há delta", () => {
    const { workspace, snapshot } = fixture([off(1), work(2)]);
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot);
    expect(projected.changed).toBe(false);
    expect(projected.input).toBe(workspace.input);
    expect(projected.managedAbsenceKeys.size).toBe(0);
    snapshot.people[0].employee.role = "Caixa";
    const updated = materializeEscalaWorkforceDraft(workspace, snapshot);
    expect(updated.input.employees[0]).toMatchObject({ id: "local", registration: "0007", role: "Caixa" });
    expect(updated.input.assignments).toEqual([off(1), work(2)]);
    expect(updated.input.needsRegeneration).toBe(true);
    expect(updated.input.generationBasis).toBeUndefined();
    expect(updated.input.coverageBasis).toBeUndefined();
  });

  it("projeta sexo confirmado sem editar a regra dominical nem as atribuições do rascunho", () => {
    const marks = [off(1, true), work(2)];
    const { workspace, snapshot } = fixture(marks);
    workspace.input.employees[0].sundayRestRule = "CLT_386";
    snapshot.people[0].employee.sex = "M";
    snapshot.people[0].employee.sundayRestRule = "COMMERCE";
    snapshot.people[0].employee.maxConsecutiveSundays = 2;
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot);
    expect(projected.input.employees[0]).toMatchObject({ sex: "M", sundayRestRule: "CLT_386", maxConsecutiveSundays: 1 });
    expect(projected.input.assignments).toEqual(marks);
    expect(workspace.input.employees[0].sex).toBeUndefined();
  });

  it("inclui apenas o feriado fechado do novo cadastro na sincronização de dezembro sem alterar a grade existente", () => {
    const savedDays = [off(23, true), work(24), absence(26)];
    const { workspace, snapshot } = fixture(savedDays);
    workspace.input.policy.calendarMode = "LOCAL";
    workspace.input.policy.holidayDates = [day(16), day(25)]; // A filial permanece aberta no dia 16.
    workspace.input.policy.closedDates = [day(25)];
    workspace.input.policy.paidHolidayDates = [day(25)];
    workspace.input.policy.limitContinuousWorkBlocks = false;
    const admission = { ...snapshot.people[0].employee, id: "novo", registration: "0012", activeFrom: day(10) };
    const laterAdmission = { ...admission, id: "posterior", registration: "0013", activeFrom: day(26) };
    snapshot.people.push({ branchCode: "01", dismissedFrom: null, employee: admission }, { branchCode: "01", dismissedFrom: null, employee: laterAdmission });
    snapshot.absences.push({ registration: admission.registration, startDate: day(24), endDate: day(26), source: "FPHI105" });

    const options = { preserveSavedWorkClocks: true };
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, options);
    expect(projected.input.assignments.slice(0, savedDays.length)).toEqual(savedDays);
    expect(projected.input.assignments.slice(savedDays.length)).toMatchObject([
      { employeeId: admission.id, date: day(24), kind: "ABSENCE" },
      { employeeId: admission.id, date: day(26), kind: "ABSENCE" },
      { employeeId: admission.id, date: day(25), kind: "HOLIDAY" },
    ]);
    expect(projected.managedAbsenceKeys).toEqual(new Set([`${admission.id}\0${day(24)}`, `${admission.id}\0${day(26)}`]));
    expect(projected.input.needsRegeneration).toBe(true);
    expect(workspace.input.assignments).toEqual(savedDays);
    expect(projected.input.policy).toEqual(workspace.input.policy);
    expect(materializeEscalaWorkforceDraft(workspace, snapshot).input.assignments).not.toContainEqual(expect.objectContaining({ kind: "HOLIDAY" }));
    const cropped = { ...workspace, input: { ...workspace.input, scheduleWorkbookDates: [day(24), day(26)] } };
    expect(materializeEscalaWorkforceDraft(cropped, snapshot, undefined, undefined, options).input.assignments).not.toContainEqual(
      expect.objectContaining({ kind: "HOLIDAY" }),
    );
    const unconfirmed = { ...workspace, input: { ...workspace.input, policy: { ...workspace.input.policy, paidHolidayDates: [] } } };
    expect(materializeEscalaWorkforceDraft(unconfirmed, snapshot, undefined, undefined, options).input.assignments).not.toContainEqual(
      expect.objectContaining({ kind: "HOLIDAY" }),
    );
  });

  it("não projeta outras filiais nem materializa uma filial sem origem confirmada", () => {
    const { workspace, snapshot } = fixture();
    snapshot.people.push({
      ...snapshot.people[0],
      branchCode: "02",
      employee: { ...snapshot.people[0].employee, id: "outra", registration: "0012", shiftIds: [] },
    });
    expect(materializeEscalaWorkforceDraft(workspace, snapshot).input.employees.map(person => person.registration)).toEqual(["0007"]);
    expect(() => materializeEscalaWorkforceDraft({ ...workspace, input: { ...workspace.input, branchCode: "03" } }, snapshot)).toThrow(
      "não tem uma equipe global confirmada",
    );
  });

  it("rejeita publicado sem modificar a revisão que o chamou", () => {
    const { workspace, snapshot } = fixture([off(1)]);
    const original = structuredClone(workspace.input);
    expect(() => materializeEscalaWorkforceDraft({ ...workspace, status: "PUBLISHED" }, snapshot)).toThrow("Reabra a publicação");
    expect(workspace.input).toEqual(original);
  });

  it("projeta ausência aberta até o fim do rascunho, preserva feriado e registra apenas os dias que assumiu", () => {
    const holiday = { employeeId: "local", date: day(25), kind: "HOLIDAY", locked: true } as const;
    const { workspace, snapshot } = fixture([off(23), off(24), holiday]);
    addAbsence(snapshot, 24, null);
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot);
    expect(projected.input.assignments).toContainEqual(off(23));
    expect(projected.input.assignments).toContainEqual(holiday);
    expect(projected.input.assignments).toContainEqual(absence(24));
    expect(projected.input.assignments).toContainEqual(absence(31));
    expect(projected.managedAbsenceKeys).toEqual(new Set([24, 26, 27, 28, 29, 30, 31].map(key)));
    expect(snapshot.absences[0].endDate).toBeNull();
    expect(workspace.input.assignments).toEqual([off(23), off(24), holiday]);
  });

  it("só afastamentos: aplica e retira dias de afastamento sem mexer em pessoa, horário, turno nem trabalho", () => {
    const { workspace, snapshot } = fixture([work(21), off(23), work(24), absence(29)]);
    const base = snapshot.people[0].employee;
    Object.assign(base, { name: "Nome novo na base", weeklyHours: 36, role: "Gerente" });
    const other = { ...shift, id: "turno-da-base", segments: [{ start: 600, end: 900, kind: "WORK" as const }] };
    snapshot.catalogs = [
      { branchCode: "01", shifts: [shift, other] },
      { branchCode: "02", shifts: [] },
    ];
    base.shiftIds = [other.id];
    addAbsence(snapshot, 23, 24);
    const options = { preserveSavedWorkClocks: true, absencesOnly: true };
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, new Set([key(29)]), undefined, options);
    expect(projected.input.employees).toEqual(workspace.input.employees);
    expect(projected.input.shifts).toEqual(workspace.input.shifts);
    expect(projected.input.assignments).toContainEqual(work(21));
    expect(projected.input.assignments).toContainEqual(absence(23));
    expect(projected.input.assignments).not.toContainEqual(absence(29));
    expect(projected.managedAbsenceKeys).toEqual(new Set([key(23), key(24)]));
    expect(projected.changed).toBe(true);
    // The same data in full mode would have rewritten the person.
    const full = materializeEscalaWorkforceDraft(workspace, snapshot, new Set([key(29)]), undefined, { preserveSavedWorkClocks: true });
    expect(full.input.employees).not.toEqual(workspace.input.employees);
  });

  it("só afastamentos: retira o afastamento do rascunho que não está na Base Global, inclusive o manual, e mantém o travado", () => {
    const manual = { ...absence(10), absenceSource: "MANUAL" as const, absenceReason: "ABSENCE" as const };
    const locked = { ...absence(12), locked: true };
    const { workspace, snapshot } = fixture([manual, locked, absence(14), work(15)]);
    addAbsence(snapshot, 14, 14);
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { preserveSavedWorkClocks: true, absencesOnly: true });
    expect(projected.input.assignments).not.toContainEqual(expect.objectContaining({ date: day(10) }));
    expect(projected.input.assignments).toContainEqual(locked);
    expect(projected.input.assignments).toContainEqual(absence(14));
    expect(projected.input.assignments).toContainEqual(work(15));
    // The full update keeps the manual absence it did not create.
    const full = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { preserveSavedWorkClocks: true });
    expect(full.input.assignments).toContainEqual(manual);
  });

  it("só afastamentos: não inclui pessoa nova da base e não muda nada sem afastamento novo", () => {
    const { workspace, snapshot } = fixture([work(21)]);
    snapshot.people.push({ branchCode: "01", dismissedFrom: null, employee: { ...snapshot.people[0].employee, id: "global-2", registration: "0008" } });
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { absencesOnly: true });
    expect(projected.changed).toBe(false);
    expect(projected.input.employees.map(person => person.registration)).toEqual(["0007"]);
  });

  it("aplica afastamento da Base numa folga editável ou dia vazio dentro da vigência de horário manual", () => {
    const { workspace, snapshot } = fixture([off(19)]);
    const manual = {
      shiftId: "manual",
      catalogCode: 1500,
      markings: ["08:30", "12:30", "00:00", "00:00"] as const,
      effectiveFrom: day(13),
      effectiveUntil: day(31),
    };
    workspace.input = materializeManualShiftOverrides({
      ...workspace.input,
      employees: [withManualShiftOverride(workspace.input.employees[0], manual)],
    });
    addAbsence(snapshot, 19, 20);
    const options = { preserveSavedWorkClocks: true };
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, options);
    expect(projected.input.assignments).toEqual([absence(19), absence(20)]);
    expect(projected.input.employees[0].manualShiftOverrides).toEqual([manual]);
    // Horário manual em dia de trabalho não fixado não segura o afastamento; a escolha continua salva para o retorno.
    workspace.input.assignments = [
      { ...work(19), shiftId: manual.shiftId },
      { ...work(21), shiftId: manual.shiftId },
    ];
    const overWork = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, options);
    expect(overWork.input.assignments).toEqual([absence(19), { ...work(21), shiftId: manual.shiftId }, absence(20)]);
    expect(overWork.input.employees[0].manualShiftOverrides).toEqual([manual]);
    workspace.input.assignments = [{ ...work(19), shiftId: manual.shiftId, locked: true }];
    expect(() => materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, options)).toThrow(
      expect.objectContaining({ context: expect.objectContaining({ reason: "PROTECTED_ABSENCE" }) }),
    );
  });

  it("preserva o motivo oficial após reprojetar e mantém os dias anteriores ao recorte", () => {
    const { workspace, snapshot } = fixture([work(23), work(24), absence(26)]);
    workspace.input.scheduleWorkbookDates = [day(24), day(26)];
    snapshot.absences.push({ registration: "0007", startDate: day(23), endDate: null, source: "MANUAL", reason: "VACATION" });
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, new Set([key(26)]), undefined, { preserveSavedWorkClocks: true });
    expect(projected.input.assignments).toEqual([
      work(23),
      {
        ...absence(24),
        absenceReason: "VACATION",
      },
      { ...absence(26), absenceReason: "VACATION" },
    ]);
    expect(projected.managedAbsenceKeys).toEqual(new Set([key(24), key(26)]));
  });

  it("refreshes the inferred 40h load on a draft while keeping saved days during a global source change", () => {
    const { workspace, snapshot } = fixture([work(16), off(17)]);
    Object.assign(workspace.input.employees[0], {
      weeklyHoursMode: "BRANCH",
      weeklyHours: 40,
      sourceSchedule: { report: "FPRE136", code: "001", description: "40h", weekday: "08:00-12:00 / 13:00-17:00", saturday: "00:00-00:00" },
    });
    workspace.input.defaultWeeklyHours = 42;
    Object.assign(snapshot.people[0].employee, {
      weeklyHours: 42,
      weeklyHoursMode: "BRANCH",
      sourceSchedule: { ...workspace.input.employees[0].sourceSchedule, weekday: "08:00-12:00 / 13:00-17:24" },
    });
    const next = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { preserveSavedWorkClocks: true }).input;
    expect(next.employees[0]).toMatchObject({ weeklyHours: 42, weeklyHoursMode: "BRANCH" });
    expect(next.assignments).toEqual(workspace.input.assignments);
    expect(next.needsRegeneration).toBe(true);
  });

  it("após o retorno remove apenas dias geridos e deixa os dias livres sem inventar trabalho ou folga", () => {
    const legacy = absence(19);
    const manual = { ...absence(21), absenceSource: "MANUAL" as const };
    const { workspace, snapshot } = fixture([legacy, absence(20), manual, off(22)]);
    addAbsence(snapshot, 18, 19);
    const keys = new Set([key(20), key(21)]);
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, keys);
    expect(projected.input.assignments).toEqual([legacy, manual, off(22), absence(18)]);
    expect(projected.managedAbsenceKeys).toEqual(new Set([key(18)]));
    const again = materializeEscalaWorkforceDraft({ ...workspace, input: projected.input }, snapshot, projected.managedAbsenceKeys);
    expect(again.changed).toBe(false);
    expect(again.managedAbsenceKeys).toEqual(projected.managedAbsenceKeys);
  });

  it("does not replace existing marks or fill empty dates outside the imported schedule when updating the draft", () => {
    const protectedMarks = [work(5), absence(6), off(7)];
    const { workspace, snapshot } = fixture([...protectedMarks, off(15)]);
    workspace.input.scheduleWorkbookDates = dateRange(day(13), day(31));
    addAbsence(snapshot, 5, 5);
    addAbsence(snapshot, 7, 8);
    addAbsence(snapshot, 15, 15);
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, new Set([key(6)]), undefined, { preserveSavedWorkClocks: true });
    expect(projected.input.assignments).toEqual([...protectedMarks, absence(15)]);
    expect(projected.managedAbsenceKeys).toEqual(new Set([key(6), key(15)]));
  });

  it("preserva dias anteriores ao desligamento e não mantém atribuições após a data efetiva", () => {
    const { workspace, snapshot } = fixture([work(9), off(10), work(11)]);
    snapshot.people[0].dismissedFrom = day(10);
    addAbsence(snapshot, 11, null);
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot);
    expect(projected.input.employees[0].activeUntil).toBe(day(9));
    expect(projected.input.assignments).toEqual([work(9)]);
    expect(projected.managedAbsenceKeys.size).toBe(0);
  });

  it("bloqueia conflito com trava explícita ou ausência anterior não pertencente à base", () => {
    const { workspace: locked, snapshot: lockedBase } = fixture([off(10, true)]);
    addAbsence(lockedBase, 10, null);
    expect(materializeEscalaWorkforceDraft(locked, lockedBase).input.assignments).toContainEqual(expect.objectContaining({ date: day(10), kind: "ABSENCE" }));
    const { workspace, snapshot } = fixture([{ ...work(10), locked: true }]);
    addAbsence(snapshot, 10, null);
    expect(() => materializeEscalaWorkforceDraft(workspace, snapshot)).toThrow("conflita com um dia bloqueado");
    snapshot.people[0].dismissedFrom = day(9);
    // After the dismissal there is no employment left to protect.
    workspace.input.assignments = [absence(10)];
    expect(materializeEscalaWorkforceDraft(workspace, snapshot).input.assignments).toEqual([]);
    expect(workspace.input.assignments).toEqual([absence(10)]);
  });

  it("permite retirar vínculo com histórico conhecido vazio, mas protege decisões reais de continuidade", () => {
    const { workspace, snapshot } = fixture();
    workspace.input.employees[0].historyKnown = true;
    snapshot.people[0].branchCode = "02";
    expect(materializeEscalaWorkforceDraft(workspace, snapshot).input.employees).toEqual([]);
    workspace.input.employees[0].history = [{ ...off(1, true), date: "2026-11-30" }];
    expect(() => materializeEscalaWorkforceDraft(workspace, snapshot)).toThrow("ajuste manual ou registro de continuidade");
  });

  it("mantém turno e dias protegidos quando a geometria é idêntica e só o ID da base difere", () => {
    const days = [{ ...work(2), locked: true }, work(3), off(4)];
    const { workspace, snapshot } = fixture(days);
    snapshot.catalogs[0].shifts[0].id = "novo-turno";
    snapshot.people[0].employee.shiftIds = ["novo-turno"];
    snapshot.people[0].employee.originalShiftIds = ["novo-turno"];
    snapshot.people[0].employee.fixedImportedShiftId = "novo-turno";
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot);
    expect(projected.input.employees[0]).toMatchObject({
      shiftIds: [shift.id],
      originalShiftIds: [shift.id],
      fixedImportedShiftId: shift.id,
    });
    expect(projected.input.assignments).toEqual(days);
    expect(projected.input.shifts).toEqual([shift]);
    expect(materializeEscalaWorkforceDraft({ ...workspace, input: projected.input }, snapshot).changed).toBe(false);
  });

  it("atualiza o cadastro sem substituir horários e marcações já salvos na grade", () => {
    const adapted: EscalaShift = { id: "calculado", name: "Horário calculado", segments: [{ start: 480, end: 735, kind: "WORK" }] };
    const reference = { ...shift, id: "referencia-base" };
    const days = [{ ...work(2), shiftId: adapted.id, locked: true }, { ...work(3), shiftId: adapted.id, locked: undefined }, off(4)];
    const { workspace, snapshot } = fixture(days);
    workspace.input.shifts = [adapted];
    const originalReport = { report: "FPRE136" as const, code: "0010", description: "Referência salva", weekday: "08:00-12:00 / 00:00-00:00", saturday: "" };
    Object.assign(workspace.input.employees[0], { shiftIds: [adapted.id], fixedImportedShiftId: adapted.id, sourceSchedule: originalReport });
    snapshot.catalogs[0].shifts = [reference];
    Object.assign(snapshot.people[0].employee, { shiftIds: [reference.id], role: "Coordenação", sourceSchedule: { ...originalReport, code: "0020" } });

    expect(() => materializeEscalaWorkforceDraft(workspace, snapshot)).toThrow("não é compatível com o turno");
    const sync = (draft: typeof workspace) => materializeEscalaWorkforceDraft(draft, snapshot, undefined, undefined, { preserveSavedWorkClocks: true });
    const projected = sync(workspace);
    expect(projected.input.employees[0]).toMatchObject({
      shiftIds: [adapted.id],
      fixedImportedShiftId: adapted.id,
      role: "Coordenação",
      sourceSchedule: { ...originalReport, code: "0020" },
    });
    expect(projected.input.assignments).toEqual(days);
    expect(projected.input.shifts).toEqual([adapted]);
    expect(projected.input.needsRegeneration).toBe(true);
    expect(sync({ ...workspace, input: projected.input }).changed).toBe(false);

    const emptyGrid = { ...workspace, input: { ...workspace.input, assignments: [off(4)] } };
    expect(sync(emptyGrid).input.employees[0].shiftIds).toEqual([reference.id]);

    addAbsence(snapshot, 2, 2);
    expect(() => sync(workspace)).toThrow("conflita com um dia bloqueado");
    snapshot.absences = [];
    const source = snapshot.people[0].employee;
    source.scheduleMode = "UNTIMED";
    source.shiftIds = [];
    // No clock control in the base: the saved workdays stay as presence, not as a conflict.
    expect(sync(workspace).input.assignments).toEqual(days.map(presenceDay));
  });

  it.each([
    { weekday: "08:00-11:00 / 11:15-14:15", markings: ["08:00", "11:00", "11:15", "14:15"] as const, paid: 360 },
    { weekday: "08:15-11:15 / 11:30-14:20", markings: ["08:15", "11:15", "11:30", "14:20"] as const, paid: 350 },
    { weekday: "08:00-12:00 / 13:00-17:00", markings: ["08:00", "12:00", "13:00", "17:00"] as const, paid: undefined },
  ])("usa a nova referência $weekday na próxima proposta e conserva a grade", ({ weekday, markings, paid }) => {
    const clock = (shiftId: string, values: TurnoClockMarks) =>
      manualCatalogShift({
        shiftId,
        markings: values,
        catalogCode: null,
        effectiveFrom: day(1),
        effectiveUntil: day(31),
      });
    const saved = clock("horario-rascunho", ["08:00", "11:00", "11:15", "14:05"]);
    const official = clock("horario-base", markings);
    const days = [
      { ...work(14), shiftId: saved.id },
      { ...work(15), shiftId: saved.id, locked: true },
      off(16, true),
      { ...work(17), shiftId: saved.id, locked: undefined },
    ];
    const {
      workspace: { input },
      snapshot,
    } = fixture(days);
    input.branchCode = "06";
    input.shifts = [saved];
    const person = input.employees[0];
    const report = { report: "FPRE136" as const, code: "0010", description: "Referência importada", weekday: "08:00-11:00 / 11:15-14:05", saturday: "" };
    Object.assign(person, { sourceSchedule: report, shiftIds: [saved.id], fixedImportedShiftId: saved.id, simulationDailyMinutes: 350 });
    snapshot.catalogs = [{ branchCode: "06", shifts: [official] }];
    snapshot.people = [
      {
        branchCode: "06",
        dismissedFrom: null,
        employee: {
          ...snapshot.people[0].employee,
          sourceSchedule: { ...report, code: "0020", weekday },
          shiftIds: [official.id],
          fixedImportedShiftId: undefined,
        },
      },
    ];

    const options = { preserveSavedWorkClocks: true };
    const previous = { baseRevision: 1, managedAbsenceKeys: [], managedEmploymentEnds: [] };
    const base = { revision: 2, snapshot };
    const synced = projectWorkforceForDraft(input, previous, base, options);
    expect(synced.state.baseRevision).toBe(2);
    expect(synced.input.assignments).toEqual(days);
    expect(synced.input.employees[0].shiftIds).toEqual([saved.id]);
    expect(synced.input.employees[0].fixedImportedShiftId).toBeUndefined();
    expect(prepareGeneration(input).input.employees[0].simulationDailyMinutes).toBe(350);
    const prepared = prepareGeneration(synced.input).input;
    expect(prepared.employees[0].simulationDailyMinutes).toBe(paid);
    const nextId = prepared.employees[0].fixedImportedShiftId;
    expect(prepared.shifts.find(value => value.id === nextId)?.segments).toEqual(official.segments);
    expect(prepared.assignments).not.toContainEqual(days[0]);
    expect(prepared.assignments).toContainEqual(days[1]);
    expect(prepared.assignments).toContainEqual(days[2]);
    expect(prepared.assignments).toContainEqual(days[3]);
    expect(prepared.employees[0].shiftIds).toContain(saved.id);
    const proposal = [{ ...days[0], shiftId: nextId }, ...prepared.assignments];
    const protectedDays = protectedRestFrom(prepared, "OPERATOR").lockedDays;
    expect(validateEscalaProposal({ ...prepared, assignments: proposal }).issues.some(issue => issue.code === "SHIFT_NOT_ALLOWED")).toBe(false);
    expect(matchesRestOnlyReferences(prepared, proposal, protectedDays)).toBe(true);
    expect(matchesRestOnlyReferences(prepared, days, protectedDays)).toBe(false);
    if (paid !== 350) expect(matchesRestOnlyReferences(prepared, proposal)).toBe(false);
    expect(matchesRestOnlyReferences(prepared, [{ ...days[0], shiftId: nextId }, days[1], days[2]])).toBe(true);
    expect(matchesRestOnlyReferences(prepared, days)).toBe(false);
    expect(() => prepareGeneration({ ...synced.input, generationMode: "REST_ONLY" })).toThrow(
      expect.objectContaining({
        code: "ESCALA_REDUCED_CLOCK_REFRESH_REQUIRED",
        message: expect.stringContaining("Folgas e horários"),
      }),
    );
    expect(projectWorkforceForDraft(synced.input, synced.state, base, options).changed).toBe(false);
  });

  it.each(["canônico", "legado"])("aplica o horário padrão confirmado (%s) e protege decisões do rascunho", format => {
    const { workspace, snapshot } = fixture([work(2), off(3, true)]);
    const markings = ["08:15", "12:15", "00:00", "00:00"] as const;
    const confirmed = manualCatalogShift({
      shiftId: format === "canônico" ? branchWorkforceClockId(workspace.input.branchCode, markings) : "turno-base-legado",
      markings,
      catalogCode: 1501,
      effectiveFrom: day(1),
      effectiveUntil: day(31),
    });
    const equivalentOption = { ...confirmed, id: "prep-equivalente" };
    workspace.input.shifts.push(equivalentOption);
    workspace.input.employees[0].shiftIds.push(equivalentOption.id);
    snapshot.catalogs[0].shifts = [confirmed];
    Object.assign(snapshot.people[0].employee, {
      shiftIds: [confirmed.id],
      originalShiftIds: [confirmed.id],
      fixedImportedShiftId: confirmed.id,
    });
    const sync = (draft: typeof workspace) => materializeEscalaWorkforceDraft(draft, snapshot, undefined, undefined, { preserveSavedWorkClocks: true });
    const projected = sync(workspace);
    const updated = projected.input.employees[0];
    expect(updated).toMatchObject({ shiftIds: [confirmed.id], originalShiftIds: [confirmed.id], fixedImportedShiftId: confirmed.id });
    expect(workforceClock(updated, new Map(projected.input.shifts.map(value => [value.id, value])))).toEqual(confirmed);
    expect(projected.input.assignments).toEqual([off(3, true)]);
    expect(projected.input.needsRegeneration).toBe(true);

    for (const locked of [true, undefined]) {
      const protectedDay = { ...work(2), locked };
      workspace.input.assignments[0] = protectedDay;
      const next = sync(workspace).input;
      expect(next.assignments).toEqual([protectedDay, off(3, true)]);
      expect(next.employees[0]).toMatchObject({ fixedImportedShiftId: confirmed.id, shiftIds: [confirmed.id, shift.id] });
    }
    const matchingDay = { ...work(2), shiftId: equivalentOption.id, locked: true };
    workspace.input.assignments[0] = matchingDay;
    expect(sync(workspace).input.assignments).toEqual([matchingDay, off(3, true)]);

    const adaptedDay = { ...work(2), locked: true };
    const afterAdaptation = {
      ...projected.input,
      employees: [{ ...updated, shiftIds: ["prep-adaptado"] }],
      shifts: [...projected.input.shifts, { ...shift, id: "prep-adaptado" }],
      assignments: [{ ...adaptedDay, shiftId: "prep-adaptado" }, off(3, true)],
    };
    snapshot.people[0].employee.role = "Coordenação";
    const refreshed = sync({ ...workspace, input: afterAdaptation });
    expect(refreshed.input.employees[0]).toMatchObject({ fixedImportedShiftId: confirmed.id, role: "Coordenação", shiftIds: ["prep-adaptado"] });
    expect(refreshed.input.assignments).toEqual(afterAdaptation.assignments);
  });

  it("updates the confirmed default around a manual shift, preserving the selected dates", () => {
    const { workspace, snapshot } = fixture();
    const markings = ["08:15", "12:15", "00:00", "00:00"] as const;
    const confirmed = manualCatalogShift({
      shiftId: branchWorkforceClockId("01", markings),
      markings,
      catalogCode: null,
      effectiveFrom: day(1),
      effectiveUntil: day(31),
    });
    const manual = {
      shiftId: "manual",
      markings: ["08:30", "12:30", "00:00", "00:00"] as TurnoClockMarks,
      catalogCode: null,
      effectiveFrom: day(2),
      effectiveUntil: day(2),
    };
    const person = withManualShiftOverride(workspace.input.employees[0], manual);
    const datedWork = { ...work(2), shiftId: manual.shiftId };
    workspace.input = materializeManualShiftOverrides({ ...workspace.input, employees: [person], assignments: [datedWork, work(3)] });
    snapshot.catalogs[0].shifts = [confirmed];
    Object.assign(snapshot.people[0].employee, {
      shiftIds: [confirmed.id],
      originalShiftIds: [confirmed.id],
      fixedImportedShiftId: confirmed.id,
    });
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { preserveSavedWorkClocks: true });
    expect(projected.input.employees[0]).toMatchObject({
      manualShiftOverrides: [manual],
      manualShiftBaseIds: [confirmed.id],
      fixedImportedShiftId: confirmed.id,
    });
    expect(projected.input.assignments).toEqual([datedWork]);
    expect(workspace.input.assignments).toEqual([datedWork, work(3)]);
  });

  it("atualiza o cadastro FPRE136 sem substituir o horário manual da Matriz", () => {
    const { workspace, snapshot } = fixture();
    const manual = {
      shiftId: "manual-matriz",
      markings: ["08:30", "12:30", "00:00", "00:00"] as const,
      catalogCode: null,
      effectiveFrom: day(13),
      effectiveUntil: day(31),
    };
    const official = { id: "importado", name: "Horário da Base", segments: [{ start: 495, end: 735, kind: "WORK" as const }] };
    const datedWork = { ...work(14), shiftId: manual.shiftId, locked: true };
    const days = [off(13, true), datedWork, off(15), { ...work(16), shiftId: manual.shiftId }];
    workspace.input = materializeManualShiftOverrides({
      ...workspace.input,
      generationMode: "DAYS_AND_HOURS",
      scheduleWorkbookDates: dateRange(day(13), day(31)),
      employees: [withManualShiftOverride(workspace.input.employees[0], manual)],
      assignments: days,
    });
    const sourceSchedule = { report: "FPRE136" as const, code: "0018", description: "Horário importado", weekday: "08:15-12:15", saturday: "" };
    snapshot.catalogs[0].shifts = [official];
    const source = snapshot.people[0].employee;
    Object.assign(source, { sourceSchedule, shiftIds: [official.id], role: "Coordenação" });
    const options = { preserveSavedWorkClocks: true };
    const base = { revision: 2, snapshot };
    const previous = { baseRevision: 1, managedAbsenceKeys: [], managedEmploymentEnds: [] };
    const projected = projectWorkforceForDraft(workspace.input, previous, base, options);
    expect(projected.state.baseRevision).toBe(2);
    expect(projected.input.assignments).toEqual(days);
    expect(projected.input.employees[0]).toMatchObject({
      role: "Coordenação",
      sourceSchedule,
      manualShiftOverrides: [manual],
      manualShiftBaseIds: [shift.id],
      shiftIds: workspace.input.employees[0].shiftIds,
    });
    expect(projected.input.shifts).toEqual(workspace.input.shifts);
    expect(projectWorkforceForDraft(projected.input, projected.state, base, options).changed).toBe(false);

    source.scheduleMode = "UNTIMED";
    source.shiftIds = [];
    const untimed = projectWorkforceForDraft(workspace.input, previous, base, options).input;
    expect(untimed.assignments).toEqual(days.map(presenceDay));
    expect(untimed.employees[0]).toMatchObject({ scheduleMode: "UNTIMED", shiftIds: [] });
    expect(untimed.employees[0].manualShiftOverrides).toBeUndefined();
  });

  it("mantém a jornada já gravada quando o cadastro da pessoa só lista um horário diferente", () => {
    const saved = manualCatalogShift({
      shiftId: "trabalho-salvo",
      markings: ["08:00", "12:00", "13:00", "17:24"],
      catalogCode: null,
      effectiveFrom: day(13),
      effectiveUntil: day(31),
    });
    const longer = manualCatalogShift({
      shiftId: "referencia-fpre136",
      markings: ["08:00", "12:00", "13:00", "17:54"],
      catalogCode: null,
      effectiveFrom: day(13),
      effectiveUntil: day(31),
    });
    const scheduled = { ...work(14), shiftId: saved.id };
    const { workspace, snapshot } = fixture([off(13, true), scheduled]);
    workspace.input.shifts = [longer, saved];
    workspace.input.employees[0].shiftIds = [longer.id];
    workspace.input.scheduleWorkbookDates = dateRange(day(13), day(31));
    snapshot.catalogs[0].shifts = [longer];
    Object.assign(snapshot.people[0].employee, { shiftIds: [longer.id], role: "Coordenação" });
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { preserveSavedWorkClocks: true });
    expect(projected.input.assignments).toEqual(workspace.input.assignments);
    expect(projected.input.employees[0]).toMatchObject({ role: "Coordenação", shiftIds: [longer.id, saved.id] });
    expect(projected.input.shifts).toEqual([longer, saved]);
  });

  it.each(["DAYS_AND_HOURS", "HOURS_ONLY", "REST_ONLY"] as const)("conserva 8h24 preparadas em %s mesmo sem dia de trabalho salvo", generationMode => {
    const { workspace, snapshot, prepared, keptDay } = preparedJanuaryFixture();
    const input = { ...workspace.input, generationMode };
    const previous = { baseRevision: 1, managedAbsenceKeys: [], managedEmploymentEnds: [] };
    const base = { revision: 2, snapshot };
    const options = { preserveSavedWorkClocks: true };
    const synced = projectWorkforceForDraft(input, previous, base, options);
    expect(synced.state.baseRevision).toBe(2);
    expect(synced.input.employees[0]).toMatchObject({ name: "Pessoa atualizada", shiftIds: [prepared.id] });
    expect(synced.input.shifts).toEqual([prepared]);
    expect(synced.input.assignments).toEqual([keptDay]);
    expect(prepareGeneration({ ...synced.input, generationMode: "REST_ONLY" }).input.employees[0].shiftIds).toEqual([prepared.id]);
    expect(projectWorkforceForDraft(synced.input, synced.state, base, options).changed).toBe(false);
  });

  it.each(["marcação atualizada", "horário padrão confirmado"] as const)("aplica %s sem conservar a adaptação anterior", changed => {
    const { workspace, snapshot, source, clock } = preparedJanuaryFixture();
    const replacement =
      changed === "marcação atualizada"
        ? clock("importado-atualizado", ["08:15", "12:15", "13:15", "16:35"])
        : clock("padrão-confirmado", ["08:15", "12:39", "13:39", "17:39"]);
    source.shiftIds = [replacement.id];
    if (changed === "marcação atualizada" && source.sourceSchedule) {
      source.sourceSchedule.weekday = "08:15-12:15 / 13:15-16:35";
    } else {
      source.originalShiftIds = [replacement.id];
      source.fixedImportedShiftId = replacement.id;
    }
    snapshot.catalogs[0].shifts = [replacement];
    const result = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { preserveSavedWorkClocks: true });
    expect(result.input.employees[0].shiftIds).toEqual([replacement.id]);
  });

  it.each(["carga de 40h", "fechamento antecipado", "setor em 8h/9h", "vigência com limite de 40h"] as const)(
    "reavalia a referência anterior com %s",
    circumstance => {
      const { workspace, snapshot, fromReport } = preparedJanuaryFixture();
      const input = workspace.input;
      if (circumstance === "carga de 40h") input.defaultWeeklyHours = 40;
      if (circumstance === "fechamento antecipado") input.storeClosingMinutes = 17 * 60;
      if (circumstance === "setor em 8h/9h") input.mixed42Sectors = [input.employees[0].sector];
      if (circumstance === "vigência com limite de 40h") {
        input.startDate = "2027-12-01";
        input.endDate = "2027-12-31";
        input.policy.validFrom = input.startDate;
        input.policy.validUntil = input.endDate;
        input.assignments = [];
      }
      const result = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { preserveSavedWorkClocks: true });
      expect(result.input.employees[0].shiftIds).toEqual([fromReport.id]);
    },
  );

  it("invalida somente trabalho explicitamente livre quando há referência realmente incompatível", () => {
    const days = [work(2), off(3, true), off(4)];
    const { workspace, snapshot } = fixture(days);
    snapshot.catalogs[0].shifts[0].segments[0].end++;
    expect(() => materializeEscalaWorkforceDraft(workspace, snapshot)).toThrow(
      expect.objectContaining({
        context: expect.objectContaining({ reason: "SHIFT_ID_CONFLICT" }),
      }),
    );
    snapshot.catalogs[0].shifts[0].id = "novo-turno";
    snapshot.people[0].employee.shiftIds = ["novo-turno"];
    const projected = materializeEscalaWorkforceDraft(workspace, snapshot);
    expect(projected.input.employees[0].shiftIds).toEqual(["novo-turno"]);
    expect(projected.input.assignments).toEqual([off(3, true), off(4)]);
    expect(projected.input.needsRegeneration).toBe(true);
    expect(workspace.input.assignments).toEqual(days);

    for (const locked of [true, undefined]) {
      workspace.input.assignments[0] = { ...work(2), locked };
      expect(() => materializeEscalaWorkforceDraft(workspace, snapshot)).toThrow("não é compatível com o turno");
    }
    workspace.input.assignments[0] = work(2);
    workspace.input.generationMode = "HOURS_ONLY";
    expect(() => materializeEscalaWorkforceDraft(workspace, snapshot)).toThrow("não é compatível com o turno");
  });

  const past = (date: number): EscalaAssignment => ({ ...off(date, true), date: `2026-11-${date}` });

  it("retira sozinho quem foi desligado antes do período ou admitido depois dele, mesmo com ajuste manual e histórico", () => {
    for (const dates of [
      { dismissedFrom: day(1), activeFrom: "2026-11-01" },
      { dismissedFrom: null, activeFrom: "2027-01-10" },
    ]) {
      const { workspace, snapshot } = fixture([{ ...work(2), locked: true }, off(3, true), absence(4)]);
      const person = workspace.input.employees[0];
      Object.assign(person, {
        activeFrom: "2026-11-01",
        history: [past(30)],
        manualShiftOverrides: [
          { shiftId: shift.id, catalogCode: null, markings: ["08:00", "09:00", "10:00", "12:00"], effectiveFrom: day(1), effectiveUntil: day(31) },
        ],
        manualShiftBaseIds: [shift.id],
      });
      snapshot.people[0].dismissedFrom = dates.dismissedFrom;
      snapshot.people[0].employee.activeFrom = dates.activeFrom;
      const projected = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { preserveSavedWorkClocks: true });
      expect(projected.input.employees).toEqual([]);
      expect(projected.input.assignments).toEqual([]);
    }
  });

  it("corta os dias fora do vínculo novo e mantém os de dentro", () => {
    const dismissed = fixture([off(9, true), off(10, true), absence(11), { ...work(12), locked: true }]);
    dismissed.snapshot.people[0].dismissedFrom = day(10);
    expect(materializeEscalaWorkforceDraft(dismissed.workspace, dismissed.snapshot).input.assignments).toEqual([off(9, true)]);

    const admitted = fixture([off(2, true), work(5)]);
    admitted.workspace.input.employees[0].activeFrom = "2026-11-01";
    admitted.workspace.input.employees[0].history = [past(29), past(30)];
    admitted.snapshot.people[0].employee.activeFrom = day(5);
    const projected = materializeEscalaWorkforceDraft(admitted.workspace, admitted.snapshot);
    expect(projected.input.employees[0]).toMatchObject({ activeFrom: day(5), history: [] });
    expect(projected.input.assignments).toEqual([work(5)]);
  });

  it("mantém manual quem participa de uma realocação de treinamento", () => {
    const { workspace, snapshot } = fixture([off(10, true)]);
    workspace.input.trainingTransfers = [{ registration: "0007" } as NonNullable<EscalaInput["trainingTransfers"]>[number]];
    snapshot.people[0].dismissedFrom = day(10);
    expect(() => materializeEscalaWorkforceDraft(workspace, snapshot)).toThrow("atingiria um dia bloqueado ou protegido");
  });
});

describe("colaborador que passa a não ter controle de horário na Base Global", () => {
  const options = { preserveSavedWorkClocks: true };
  const duty = (date: number, locked = false): EscalaAssignment => ({ employeeId: "local", date: day(date), kind: "DUTY", locked });
  function withoutClock(assignments: EscalaAssignment[]) {
    const data = fixture(assignments);
    Object.assign(data.snapshot.people[0].employee, {
      scheduleMode: "UNTIMED",
      shiftIds: [],
      sourceSchedule: {
        report: "FPRE136",
        code: "ENC",
        description: "Sem controle de horário",
        weekday: "00:00-00:00 / 00:00-00:00",
        saturday: "00:00-00:00 / 00:00-00:00",
      },
    });
    return data;
  }

  it("transforma os dias de trabalho, inclusive fixados, em presença sem horário", () => {
    const { workspace, snapshot } = withoutClock([work(1), { ...work(2), locked: true }, off(6)]);
    const { input } = materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, options);
    expect(input.assignments).toEqual([duty(1), duty(2, true), off(6)]);
    expect(input.employees[0]).toMatchObject({ scheduleMode: "UNTIMED", shiftIds: [] });
    // The preview step must not undo it as a lost workday.
    expect(planWorkforceDraftUpdate(workspace.input, input).input.assignments).toEqual(input.assignments);
  });

  it("descarta o horário manual com data, que não vale sem controle de horário", () => {
    const manual = {
      shiftId: "manual",
      catalogCode: 1500,
      markings: ["08:30", "12:30", "00:00", "00:00"] as const,
      effectiveFrom: day(1),
      effectiveUntil: day(31),
    };
    const { workspace, snapshot } = withoutClock([]);
    const chosen = materializeManualShiftOverrides({
      ...workspace.input,
      employees: [withManualShiftOverride(workspace.input.employees[0], { ...manual, markings: [...manual.markings] })],
      shifts: [shift, manualCatalogShift({ ...manual, markings: [...manual.markings] })],
      assignments: [{ ...work(1), shiftId: "manual" }],
    });
    const { input } = materializeEscalaWorkforceDraft({ ...workspace, input: chosen }, snapshot, undefined, undefined, options);
    expect(input.assignments).toEqual([duty(1)]);
    expect(input.employees[0].manualShiftOverrides).toBeUndefined();
    expect(input.employees[0].manualShiftByDate).toBeUndefined();
    expect(input.employees[0].manualShiftBaseIds).toBeUndefined();
  });
});
