import { describe, expect, it } from "vitest";
import { validateEmployeeForm } from "../../components/escalas/team/employee-form";
import { pruneMixed42Sectors } from "../../components/escalas/workspace/workspace-model";
import { escalaWorkforceSnapshotSchema } from "./workforce/global-workforce-domain";
import { materializeEscalaWorkforceDraft } from "./workforce/global-workforce-projection";
import { escalaInputSchema } from "./schema";
import { materializeManualShiftOverrides, withManualShiftOverride, withManualShiftsInsideEmployment } from "./shift-catalog/manual-override";
import type { EscalaEmployee, EscalaInput, EscalaShift } from "./types";

/** Dependent metadata must never outlive the field it depends on: the schema refuses the draft and the base stops syncing. */
const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}`;
const shift: EscalaShift = { id: "turno-local", name: "Diurno", segments: [{ start: 480, end: 720, kind: "WORK" }] };
const manual = (from: number, until: number) => ({
  shiftId: "manual",
  catalogCode: 1500,
  markings: ["08:30", "12:30", "00:00", "00:00"] as [string, string, string, string],
  effectiveFrom: day(from),
  effectiveUntil: day(until),
});

function fixture() {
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
    assignments: [],
  };
  const snapshot = escalaWorkforceSnapshotSchema.parse({
    version: 1,
    people: [{ branchCode: "01", dismissedFrom: null, employee: { ...employee, id: "global" } }],
    catalogs: [{ branchCode: "01", shifts: [shift] }],
    absences: [],
  });
  return { workspace: { status: "DRAFT" as const, input }, snapshot };
}

function withChoice(input: EscalaInput, choice = manual(13, 31)): EscalaInput {
  return materializeManualShiftOverrides({ ...input, employees: [withManualShiftOverride(input.employees[0], choice)] });
}
const sync = (workspace: ReturnType<typeof fixture>["workspace"], snapshot: ReturnType<typeof fixture>["snapshot"]) =>
  materializeEscalaWorkforceDraft(workspace, snapshot, undefined, undefined, { preserveSavedWorkClocks: true });

describe("Base Global: vínculo alterado com horários manuais datados", () => {
  it("apara os horários ao desligamento e a sincronização continua válida", () => {
    const { workspace, snapshot } = fixture();
    workspace.input = withChoice(workspace.input);
    expect(escalaInputSchema.safeParse(workspace.input).success).toBe(true);
    snapshot.people[0].dismissedFrom = day(20);

    const { input } = sync(workspace, snapshot);

    const person = input.employees[0];
    expect(person.activeUntil).toBe(day(19));
    expect(person.manualShiftOverrides).toEqual([{ ...manual(13, 19) }]);
    expect(person.manualShiftBaseIds).toEqual([shift.id]);
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
    expect(materializeManualShiftOverrides(input).employees[0].manualShiftByDate).toEqual(
      Object.fromEntries(Array.from({ length: 7 }, (_, index) => [day(13 + index), "manual"])),
    );
  });

  it("descarta os horários inteiros que ficam depois do desligamento e volta ao horário padrão", () => {
    const { workspace, snapshot } = fixture();
    workspace.input = withChoice(workspace.input, manual(20, 31));
    snapshot.people[0].dismissedFrom = day(15);

    const { input } = sync(workspace, snapshot);

    const person = input.employees[0];
    expect(person).toMatchObject({ activeUntil: day(14), shiftIds: [shift.id] });
    expect(person.manualShiftOverrides).toBeUndefined();
    expect(person.manualShiftBaseIds).toBeUndefined();
    expect(person.manualShiftByDate).toBeUndefined();
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
  });

  it("apara os horários que começam antes da nova admissão", () => {
    const { workspace, snapshot } = fixture();
    workspace.input = withChoice(workspace.input);
    snapshot.people[0].employee.activeFrom = day(16);

    const { input } = sync(workspace, snapshot);

    expect(input.employees[0]).toMatchObject({ activeFrom: day(16), manualShiftOverrides: [manual(16, 31)] });
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
  });

  it("mantém igual a pessoa cujo vínculo não mudou", () => {
    const { workspace, snapshot } = fixture();
    workspace.input = withChoice(workspace.input);
    expect(withManualShiftsInsideEmployment(workspace.input.employees[0])).toBe(workspace.input.employees[0]);
    expect(sync(workspace, snapshot).changed).toBe(false);
  });
});

describe("Base Global e equipe: setor que sai da equipe leva a prioridade de movimento junto", () => {
  const priorities = [
    { startDate: day(1), endDate: day(31), sector: "Padaria", level: "HIGH" as const },
    { startDate: day(1), endDate: day(10), level: "LOW" as const },
  ];

  it("a troca de setor na Base mantém a prioridade só dos setores que continuam existindo", () => {
    const { workspace, snapshot } = fixture();
    workspace.input.employees.push({ ...workspace.input.employees[0], id: "padeiro", registration: "0008", sector: "Padaria" });
    workspace.input.movementPriorities = priorities;
    expect(escalaInputSchema.safeParse(workspace.input).success).toBe(true);
    snapshot.people.push({
      branchCode: "01",
      dismissedFrom: null,
      employee: { ...snapshot.people[0].employee, id: "global-2", registration: "0008", sector: "Frios" },
    });

    const { input, changed } = sync(workspace, snapshot);

    expect(changed).toBe(true);
    expect(input.employees.find(person => person.id === "padeiro")?.sector).toBe("Frios");
    expect(input.movementPriorities).toEqual([priorities[1]]);
    expect(escalaInputSchema.safeParse(input).success).toBe(true);
  });

  it("não mexe na prioridade quando o setor continua com gente ou cobertura", () => {
    const { workspace, snapshot } = fixture();
    workspace.input.employees[0].sector = "Padaria";
    snapshot.people[0].employee.sector = "Padaria";
    workspace.input.movementPriorities = priorities;
    expect(sync(workspace, snapshot).input.movementPriorities).toEqual(priorities);
  });

  it("a edição da equipe poda a prioridade do setor que deixou de existir", () => {
    const { workspace } = fixture();
    const edited: EscalaInput = { ...workspace.input, movementPriorities: priorities };
    expect(escalaInputSchema.safeParse(edited).success).toBe(false);
    const pruned = pruneMixed42Sectors(edited);
    expect(pruned.movementPriorities).toEqual([priorities[1]]);
    expect(escalaInputSchema.safeParse(pruned).success).toBe(true);
    expect(pruneMixed42Sectors(pruned)).toBe(pruned);
  });
});

describe("editor da pessoa: horários salvos com data", () => {
  const saved = () => {
    const person = withChoice(fixture().workspace.input, manual(13, 31)).employees[0];
    return { ...person, activeUntil: day(31) };
  };

  it("remove os horários salvos junto ao mudar para horário não informado ou sem horário fixo", () => {
    for (const scheduleMode of ["MISSING", "UNTIMED"] as const) {
      const { employee, errors } = validateEmployeeForm({ ...saved(), scheduleMode, shiftIds: [] }, [saved()]);
      expect(errors).toEqual({});
      expect(employee?.manualShiftOverrides).toBeUndefined();
      expect(employee?.manualShiftByDate).toBeUndefined();
    }
  });

  it("recusa fim de vínculo antes do fim do horário salvo e admissão depois do começo dele", () => {
    expect(validateEmployeeForm({ ...saved(), activeUntil: day(20) }, [saved()]).errors.activeUntil).toMatch(/horários salvos/);
    expect(validateEmployeeForm({ ...saved(), activeFrom: day(14) }, [saved()]).errors.activeFrom).toMatch(/horários salvos/);
  });

  it("aceita o cadastro quando o vínculo cobre os horários salvos", () => {
    const { employee, errors } = validateEmployeeForm({ ...saved(), sector: "Frios" }, [saved()]);
    expect(errors).toEqual({});
    expect(employee?.sector).toBe("Frios");
  });
});
