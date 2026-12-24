import { describe, expect, it } from "vitest";
import { dismissEscalaWorkforcePerson, type EscalaWorkforceSnapshot, projectEscalaWorkforceDraft } from "./global-workforce-domain";
import { applyEscalaWorkforceFpre136 } from "./global-workforce-team-import";
import { previewEscalaRows } from "../imports/import";

const startDate = "2026-12-01";
const endDate = "2026-12-31";
const empty: EscalaWorkforceSnapshot = { version: 1, people: [], catalogs: [], absences: [] };
const header = [["0001", "-", "Empresa", "Pág.:", "1"], ["Quadro de Horários"], ["", "Nome", "Cargo", "Horário"]];
type Person = { registration: string; untimed?: boolean; name?: string; role?: string; finish?: string; saturdayOff?: boolean };
type Team = { branch: string; people: Person[] };

function previews(teams: Team[], tail: string[][] = []) {
  const rows = [
    ...header,
    ...teams.flatMap(({ branch, people }) => [
      [`${branch}.01 , FILIAL SINTÉTICA, LOJA`],
      ["Horário:", "0026", "-", "Referência"],
      ...people.flatMap(({ registration, untimed, name = "Pessoa sintética", role = "Operador", finish = "16:20", saturdayOff }) => {
        const [start, pause, resume, end] = untimed ? ["00:00", "00:00", "00:00", "00:00"] : ["07:00", "11:00", "13:00", finish];
        const [saturdayStart, saturdayPause, saturdayResume, saturdayEnd] = saturdayOff ? ["00:00", "00:00", "00:00", "00:00"] : [start, pause, resume, end];
        return [
          [registration, "-", name, role, start, "-", pause, resume, "-", end],
          ["Sábado:", saturdayStart, "-", saturdayPause, saturdayResume, "-", saturdayEnd, saturdayStart, "0026"],
        ];
      }),
    ]),
    ...tail,
  ];
  return teams.map(({ branch }) => previewEscalaRows(rows, { branchCode: branch, startDate, defaultWeeklyHours: 42 }));
}

const apply = (snapshot: EscalaWorkforceSnapshot, teams: Team[]) =>
  applyEscalaWorkforceFpre136(
    snapshot,
    previews(teams),
    teams.map(({ branch }) => branch),
  );

const localShiftId = "global-clock-referencia-sintetica";
const primaryTeam: Team = { branch: "02", people: [{ registration: "0007" }, { registration: "0008" }] };
const secondaryTeam: Team = { branch: "06", people: [{ registration: "0009" }] };

function pickedDefault() {
  const original = apply(empty, [primaryTeam, secondaryTeam]);
  const person = original.people.find(({ employee }) => employee.registration === "0007");
  const catalog = original.catalogs.find(({ branchCode }) => branchCode === "02");
  if (!person || !catalog) throw new Error("Fixture sintética incompleta");
  catalog.shifts.push({
    id: localShiftId,
    name: "08:00 12:00 14:00 17:20",
    segments: [
      { kind: "WORK", start: 480, end: 720 },
      { kind: "BREAK", start: 720, end: 840 },
      { kind: "WORK", start: 840, end: 1040 },
    ],
  });
  Object.assign(person.employee, { shiftIds: [localShiftId], originalShiftIds: [localShiftId], fixedImportedShiftId: localShiftId });
  return { original, person, catalog };
}

describe("importação global da equipe FPRE136", () => {
  it("refreshes a FPRE136-derived 40h week on reimport while preserving an explicit individual contract", () => {
    const team = (finish: string): Team => ({ branch: "02", people: [{ registration: "0007", finish, saturdayOff: true }] });
    const previous = apply(empty, [team("17:00")]);
    const loaded = previous.people[0].employee;
    expect(loaded).toMatchObject({ weeklyHours: 40, weeklyHoursMode: "BRANCH" });
    expect(apply(previous, [team("17:24")]).people[0].employee).toMatchObject({
      weeklyHours: 42,
      weeklyHoursMode: "BRANCH",
      sourceSchedule: { weekday: "07:00-11:00 / 13:00-17:24" },
    });
    const explicit = structuredClone(previous).people[0].employee;
    if (!explicit) throw new Error("Expected a matched workforce record");
    explicit.weeklyHoursMode = "INDIVIDUAL";
    const manualBase = { ...previous, people: [{ ...previous.people[0], employee: explicit }] };
    expect(apply(manualBase, [team("17:24")]).people[0].employee).toMatchObject({ weeklyHours: 40, weeklyHoursMode: "INDIVIDUAL" });
  });
  it("mantém a jornada escolhida no cadastro até a folha trazer um horário diferente", () => {
    const previous = apply(empty, [primaryTeam]);
    const chosen = previous.people.find(({ employee }) => employee.registration === "0007");
    if (!chosen) throw new Error("Fixture sintética incompleta");
    chosen.employee.journey = "35H";
    const renamed: Team = { branch: "02", people: [{ ...primaryTeam.people[0], name: "Nome atualizado" }, primaryTeam.people[1]] };
    const kept = apply(previous, [renamed]).people.find(({ employee }) => employee.registration === "0007")?.employee;
    expect(kept).toMatchObject({ name: "Nome atualizado", journey: "35H" });
    const changedClock: Team = { branch: "02", people: [{ ...primaryTeam.people[0], finish: "17:20" }, primaryTeam.people[1]] };
    const replaced = apply(previous, [changedClock]).people.find(({ employee }) => employee.registration === "0007")?.employee;
    expect(replaced?.journey).toBeUndefined();
  });

  it("mantém a escolha de horário da mesma filial e fonte em importação idêntica ou com alteração de nome e cargo", () => {
    const { original, person, catalog } = pickedDefault();
    const saved = structuredClone(original);
    expect(apply(original, [primaryTeam, secondaryTeam])).toBe(original);
    const renamed = { branch: "02", people: [{ ...primaryTeam.people[0], name: "Nome atualizado", role: "Caixa" }, primaryTeam.people[1]] };
    const updated = apply(original, [renamed, secondaryTeam]);
    expect(updated.people.find(({ employee }) => employee.registration === "0007")?.employee).toMatchObject({
      name: "Nome atualizado",
      role: "Caixa",
      sourceSchedule: person.employee.sourceSchedule,
      shiftIds: [localShiftId],
      originalShiftIds: [localShiftId],
      fixedImportedShiftId: localShiftId,
    });
    expect(updated.catalogs.find(item => item.branchCode === "02")).toEqual(catalog);
    expect(apply(updated, [renamed, secondaryTeam])).toBe(updated);
    expect(original).toEqual(saved);
  });

  it("retoma o relógio oficial quando mudam a fonte, a carga efetiva ou um cadastro deixa de estar coerente", () => {
    const { original, person } = pickedDefault();
    const changes = (result: EscalaWorkforceSnapshot) => result.people.find(({ employee }) => employee.registration === "0007")?.employee;
    const changedClock = { branch: "02", people: [{ ...primaryTeam.people[0], finish: "17:20" }, primaryTeam.people[1]] };
    const changed = changes(apply(original, [changedClock, secondaryTeam]));
    expect(changed).toMatchObject({ sourceSchedule: { weekday: "07:00-11:00 / 13:00-17:20" } });
    expect(changed?.shiftIds).not.toContain(localShiftId);
    expect(changed?.fixedImportedShiftId).toBeUndefined();
    expect(changed?.originalShiftIds).toBeUndefined();

    const [newLoad] = previews([primaryTeam]);
    newLoad.employees[0].weeklyHours = 40;
    const contract = changes(applyEscalaWorkforceFpre136(original, [newLoad], ["02"]));
    expect(contract).toMatchObject({ weeklyHours: 40 });
    expect(contract?.fixedImportedShiftId).toBeUndefined();

    person.employee.scheduleMode = "MISSING";
    expect(changes(apply(original, [primaryTeam, secondaryTeam]))?.fixedImportedShiftId).toBeUndefined();
    person.employee.scheduleMode = "TIMED";
    const untimed = { branch: "02", people: [{ ...primaryTeam.people[0], untimed: true }, primaryTeam.people[1]] };
    expect(changes(apply(original, [untimed, secondaryTeam]))).toMatchObject({ scheduleMode: "UNTIMED", shiftIds: [] });
  });

  it("não transfere o horário escolhido para outra filial ainda que o arquivo traga a mesma jornada", () => {
    const { original, person } = pickedDefault();
    const moved = apply(original, [
      { branch: "02", people: [primaryTeam.people[1]] },
      { branch: "06", people: [primaryTeam.people[0], ...secondaryTeam.people] },
    ]);
    const transferred = moved.people.find(({ employee }) => employee.registration === person.employee.registration);
    expect(transferred).toMatchObject({
      branchCode: "06",
      previousBranchCodes: ["02"],
      employee: {
        id: person.employee.id,
        sourceSchedule: person.employee.sourceSchedule,
        scheduleMode: "TIMED",
      },
    });
    expect(transferred?.employee.fixedImportedShiftId).toBeUndefined();
    expect(transferred?.employee.shiftIds).not.toContain(localShiftId);
    expect(moved.catalogs.find(({ branchCode }) => branchCode === "06")?.shifts.map(shift => shift.id)).not.toContain(localShiftId);
    expect(moved.catalogs.find(({ branchCode }) => branchCode === "02")?.shifts.map(shift => shift.id)).toContain(localShiftId);
  });

  it("mantém matrícula e ID na mudança entre filiais do mesmo lote e guarda a admissão conhecida", () => {
    const original = apply(empty, [
      { branch: "02", people: [{ registration: "0007" }, { registration: "0008" }] },
      { branch: "06", people: [{ registration: "0009" }] },
      { branch: "18", people: [{ registration: "0010" }] },
    ]);
    const originalPerson = original.people.find(({ employee }) => employee.registration === "0007");
    if (!originalPerson) throw new Error("Cadastro sintético ausente");
    originalPerson.employee.activeFrom = "2026-12-03";
    originalPerson.employee.weeklyHours = 44;
    originalPerson.employee.weeklyHoursMode = "INDIVIDUAL";
    original.absences.push({ registration: "0007", startDate: "2026-12-05", endDate: "2026-12-06", source: "MANUAL" });
    const originalCopy = structuredClone(original);
    const moved = apply(original, [
      { branch: "02", people: [{ registration: "0008" }] },
      { branch: "06", people: [{ registration: "0007", untimed: true }, { registration: "0009" }] },
    ]);
    expect(moved.people.find(({ employee }) => employee.registration === "0007")).toMatchObject({
      branchCode: "06",
      dismissedFrom: null,
      employee: {
        id: originalPerson.employee.id,
        registration: "0007",
        activeFrom: "2026-12-03",
        weeklyHours: 44,
        weeklyHoursMode: "INDIVIDUAL",
        scheduleMode: "UNTIMED",
        shiftIds: [],
        sourceSchedule: { report: "FPRE136", weekday: "00:00-00:00 / 00:00-00:00" },
      },
    });
    const origin = projectEscalaWorkforceDraft(moved, "02", startDate, endDate);
    const destination = projectEscalaWorkforceDraft(moved, "06", startDate, endDate);
    expect(origin.employees.map(person => person.registration)).toEqual(["0008"]);
    expect(origin.absenceDates.size).toBe(0);
    expect(destination.employees.map(person => person.registration)).toEqual(["0007", "0009"]);
    expect(destination.absenceDates.get("0007")).toEqual(new Set(["2026-12-05", "2026-12-06"]));
    expect(moved.people.find(({ branchCode }) => branchCode === "18")).toEqual(original.people.find(({ branchCode }) => branchCode === "18"));
    expect(original).toEqual(originalCopy);
  });

  it("guarda a identidade e o afastamento de quem sai da lista, sem inventar desligamento", () => {
    const first = { branch: "02", people: [{ registration: "0007" }, { registration: "0008" }] };
    const original = apply(empty, [first]);
    original.absences.push({ registration: "0007", startDate, endDate: null, source: "FPHI105" });
    const second = { branch: "02", people: [{ registration: "0008" }] };
    const removed = apply(original, [second]);
    expect(removed.people.find(({ employee }) => employee.registration === "0007")).toMatchObject({
      listed: false,
      dismissedFrom: null,
      employee: { id: original.people[0].employee.id, registration: "0007" },
    });
    expect(removed.absences).toEqual(original.absences);
    const projected = projectEscalaWorkforceDraft(removed, "02", startDate, endDate);
    expect(projected.employees.map(person => person.registration)).toEqual(["0008"]);
    expect(projected.absenceDates.size).toBe(0);
    const listedAgain = apply(removed, [first]);
    expect(listedAgain.people.find(({ employee }) => employee.registration === "0007")?.listed).toBeUndefined();
    expect(projectEscalaWorkforceDraft(listedAgain, "02", startDate, endDate).absenceDates.get("0007")?.size).toBe(31);
  });

  it("não reativa pessoa desligada ao reencontrá-la no arquivo e não cria revisão para repetição exata", () => {
    const team = { branch: "02", people: [{ registration: "0007" }] };
    const original = apply(empty, [team]);
    const dismissed = dismissEscalaWorkforcePerson(original, "0007", "2026-12-15");
    expect(apply(dismissed, [team])).toBe(dismissed);
    expect(projectEscalaWorkforceDraft(dismissed, "02", "2026-12-15", endDate).employees).toEqual([]);
  });

  it("bloqueia seleção parcial, linha truncada, transferência sem origem e colisões de matrícula", () => {
    const a = { branch: "02", people: [{ registration: "0007" }] };
    const b = { branch: "06", people: [{ registration: "0008" }] };
    const source = apply(empty, [a, b]);
    const original = structuredClone(source);
    const complete = previews([a, b]);
    const code = { code: "ESCALA_WORKFORCE_INCOMPLETE_TEAM" };
    expect(() => applyEscalaWorkforceFpre136(source, [complete[0]], ["02"])).toThrow(expect.objectContaining(code));
    expect(() => applyEscalaWorkforceFpre136(source, previews([a, b], [["0009", "-", "Truncada"]]), ["02", "06"])).toThrow(expect.objectContaining(code));
    expect(() => apply(source, [{ branch: "06", people: [{ registration: "0007" }] }])).toThrow(expect.objectContaining(code));
    expect(() => apply(source, [a, { branch: "06", people: [{ registration: "0007" }] }])).toThrow(expect.objectContaining(code));
    expect(() => apply(source, [{ branch: "02", people: [{ registration: "7" }] }])).toThrow(expect.objectContaining(code));
    expect(source).toEqual(original);
  });

  it("rejeita códigos de turno duplicados ou com outra geometria no catálogo da filial", () => {
    const team = { branch: "02", people: [{ registration: "0007" }] };
    const source = apply(empty, [team]);
    const original = structuredClone(source);
    const [duplicate] = previews([team]);
    duplicate.shifts.push(duplicate.shifts[0]);
    const code = { code: "ESCALA_WORKFORCE_INCOMPLETE_TEAM" };
    expect(() => applyEscalaWorkforceFpre136(source, [duplicate], ["02"])).toThrow(expect.objectContaining(code));
    const [conflict] = previews([team]);
    conflict.shifts[0].segments[0].start += 30;
    expect(() => applyEscalaWorkforceFpre136(source, [conflict], ["02"])).toThrow(expect.objectContaining(code));
    expect(source).toEqual(original);
  });
});
