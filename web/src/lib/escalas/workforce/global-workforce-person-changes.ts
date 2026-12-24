import { createHash } from "node:crypto";
import type { Transaction } from "@/lib/db";
import type { EscalaActor } from "../access/access";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { EscalaError } from "../errors";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { applyJourney } from "../hours/journey";
import { dismissEscalaWorkforcePerson, type EscalaWorkforceSnapshot, setEscalaWorkforceAbsence, setEscalaWorkforceReturnDate } from "./global-workforce-domain";
import { branchWorkforceClockId, validateBranchWorkforceShift, validateDefaultWorkforceShift } from "./global-workforce-shift-rules";
import { workforceShiftLoadCheck } from "./global-workforce-shift-load";
import { findTurnoCatalogMarkings, getActiveTurnoCatalogEntry, lockGlobalTurnoCatalog } from "../shift-catalog/catalog";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { markingKey, markingsFromShift } from "../shift-catalog/domain";
import { manualCatalogShift } from "../shift-catalog/manual-override";
import type { EscalaShift } from "../types";
import type { ManualCommand, WorkforcePerson } from "./global-workforce-commands";

const workforceDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
function setPersonShift(snapshot: EscalaWorkforceSnapshot, person: WorkforcePerson, shift: EscalaShift): EscalaWorkforceSnapshot {
  const employee = person.employee;
  const today = workforceDate.format(new Date());
  if (
    person.listed === false ||
    (person.dismissedFrom && person.dismissedFrom <= today) ||
    employee.activeFrom > today ||
    !isEscalaPlanningParticipant(employee)
  ) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_PERSON_INACTIVE", "Escolha um colaborador ativo da equipe da filial.");
  }
  if (
    snapshot.absences.some(
      absence => absence.registration === employee.registration && absence.startDate <= today && (!absence.endDate || absence.endDate >= today),
    )
  ) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_PERSON_ABSENT", "Colaboradores em afastamento vigente não recebem um novo horário padrão.");
  }
  const source = employee.sourceSchedule?.weekday;
  const zeroSource = source && /^00:00(?:\s*(?:[-/]\s*)?00:00){3}$/.test(source.trim());
  if (effectiveScheduleMode(employee) === "UNTIMED" || zeroSource) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_UNTIMED", "Colaboradores sem controle de horário não recebem um horário padrão.");
  }

  const shifts = snapshot.catalogs.find(catalog => catalog.branchCode === person.branchCode)?.shifts ?? [];
  const duration = validateDefaultWorkforceShift(shift, today);
  const shiftId = shift.id;

  const issue = workforceShiftLoadCheck(employee, shifts, today)(duration);
  if (issue) throw new EscalaError(422, issue.code, issue.message);

  if (
    employee.scheduleMode === "TIMED" &&
    employee.fixedImportedShiftId === shiftId &&
    employee.shiftIds.length === 1 &&
    employee.shiftIds[0] === shiftId &&
    employee.originalShiftIds?.length === 1 &&
    employee.originalShiftIds[0] === shiftId
  )
    return snapshot;
  return {
    ...snapshot,
    people: snapshot.people.map(item =>
      item === person
        ? {
            ...item,
            employee: { ...employee, scheduleMode: "TIMED", shiftIds: [shiftId], originalShiftIds: [shiftId], fixedImportedShiftId: shiftId },
          }
        : item,
    ),
  };
}

export function findBranchCatalog(snapshot: EscalaWorkforceSnapshot, branchCode: string) {
  const catalog = snapshot.catalogs.find(entry => entry.branchCode === branchCode);
  if (!catalog) throw new EscalaError(404, "ESCALA_WORKFORCE_INVALID_BRANCH", "A filial não está cadastrada na base global.");
  return catalog;
}

export function appendBranchClock(
  snapshot: EscalaWorkforceSnapshot,
  catalog: ReturnType<typeof findBranchCatalog>,
  markings: TurnoClockMarks,
  catalogCode: number,
  canonical = false,
) {
  const shiftId = branchWorkforceClockId(catalog.branchCode, markings);
  const today = workforceDate.format(new Date());
  const shift = manualCatalogShift({ catalogCode, shiftId, markings, effectiveFrom: today, effectiveUntil: today });
  const sameClock = (existing: EscalaShift) => {
    const result = markingsFromShift(existing);
    return result.ok && markingKey(result.markings) === markingKey(markings);
  };
  const existing = catalog.shifts.find(item => item.id === shiftId);
  if (existing && !sameClock(existing)) {
    throw new EscalaError(409, "TURNO_LOCAL_ID_CONFLICT", "O horário conflita com uma referência existente da filial.");
  }
  validateBranchWorkforceShift(shift, today);
  const registered = existing ?? (!canonical ? catalog.shifts.find(sameClock) : undefined);
  if (registered) return { snapshot, shift: registered };
  // A foreign/imported ID is not an authority for approval. Keep its historical
  // references, and create at most one context-bound alias for active choices.
  if (catalog.shifts.length >= 120) {
    throw new EscalaError(422, "ESCALA_SHIFT_LIMIT", "O catálogo da filial atingiu o limite de 120 horários.");
  }

  const next = {
    ...snapshot,
    catalogs: snapshot.catalogs.map(item =>
      item === catalog
        ? {
            ...item,
            shifts: [...item.shifts, shift],
          }
        : item,
    ),
  };
  return { snapshot: next, shift };
}

export async function expectedCatalogClock(tx: Transaction, actor: EscalaActor, catalogCode: number, expectedMarkings: TurnoClockMarks) {
  const entry = await getActiveTurnoCatalogEntry(actor, catalogCode, tx);
  if (markingKey(expectedMarkings) !== markingKey(entry.markings)) {
    throw new EscalaError(409, "TURNO_CATALOG_STALE", "O código agora corresponde a outro horário. Atualize o catálogo antes de confirmar.");
  }
  return entry;
}

export async function resolvePersonClock(
  tx: Transaction,
  actor: EscalaActor,
  snapshot: EscalaWorkforceSnapshot,
  person: WorkforcePerson,
  command: Extract<ManualCommand, { action: "SET_PERSON_SHIFT" }>,
) {
  const catalog = findBranchCatalog(snapshot, person.branchCode);
  await lockGlobalTurnoCatalog(tx);
  const entry =
    command.catalogCode !== undefined && command.expectedMarkings
      ? await expectedCatalogClock(tx, actor, command.catalogCode, command.expectedMarkings)
      : await resolveLegacyPersonClock(tx, actor, catalog, command.shiftId);
  const selected = appendBranchClock(snapshot, catalog, entry.markings, entry.code, true);
  return setPersonShift(selected.snapshot, person, selected.shift);
}

async function resolveLegacyPersonClock(tx: Transaction, actor: EscalaActor, catalog: ReturnType<typeof findBranchCatalog>, shiftId: string | undefined) {
  const old = catalog.shifts.find(item => item.id === shiftId);
  if (!old) throw new EscalaError(404, "ESCALA_WORKFORCE_SHIFT_NOT_FOUND", "O horário não consta no catálogo desta filial.");
  validateDefaultWorkforceShift(old, workforceDate.format(new Date()));
  const result = markingsFromShift(old);
  const registered = result.ok ? await findTurnoCatalogMarkings(actor, result.markings, tx) : null;
  if (!result.ok || !registered || registered.archived) {
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_CATALOG_REQUIRED",
      "Esse horário não possui código ativo no catálogo. Selecione um horário do catálogo do sistema.",
    );
  }
  return { code: registered.code, markings: result.markings };
}

export function applyManualChange(
  snapshot: EscalaWorkforceSnapshot,
  person: WorkforcePerson,
  command: Exclude<ManualCommand, { action: "CREATE_PERSON" | "ADD_BRANCH_SHIFT" | "CREATE_BRANCH_SHIFT" | "SET_PERSON_SHIFT" }>,
  keepOrigin: boolean,
): EscalaWorkforceSnapshot {
  switch (command.action) {
    case "UPDATE_PERSON": {
      const { name, sector, role, activeFrom, sex, journey } = command;
      const current = journey ? applyJourney(person.employee, journey, branchHours) : person.employee;
      const employee = {
        ...current,
        name: name ?? person.employee.name,
        sector: sector ?? person.employee.sector,
        role: role ?? person.employee.role,
        activeFrom: activeFrom ?? person.employee.activeFrom,
        sex: sex ?? person.employee.sex,
      };
      if (
        current === person.employee &&
        employee.name === person.employee.name &&
        employee.sector === person.employee.sector &&
        employee.role === person.employee.role &&
        employee.activeFrom === person.employee.activeFrom &&
        employee.sex === person.employee.sex
      )
        return snapshot;
      return { ...snapshot, people: snapshot.people.map(item => (item === person ? { ...item, employee } : item)) };
    }
    case "SET_ABSENCE":
      return setEscalaWorkforceAbsence(snapshot, person, command, keepOrigin);
    case "REMOVE_ABSENCE": {
      const absences = snapshot.absences.filter(absence => absence.registration !== command.registration || absence.startDate !== command.startDate);
      return absences.length === snapshot.absences.length ? snapshot : { ...snapshot, absences };
    }
    case "SET_RETURN_DATE":
      return setEscalaWorkforceReturnDate(snapshot, command, command.returnDate);
    case "DISMISS_PERSON":
      return dismissEscalaWorkforcePerson(snapshot, command.registration, command.dismissedFrom);
  }
}

/** Carga padrão de quem é cadastrado à mão na base. */
const branchHours = 42;

export function addWorkforcePerson(snapshot: EscalaWorkforceSnapshot, command: Extract<ManualCommand, { action: "CREATE_PERSON" }>): EscalaWorkforceSnapshot {
  const { branchCode, registration, name, sector, role, activeFrom, sex, journey } = command;
  const identity = (value: string) => value.replace(/^0+(?=\d)/, "");
  if (snapshot.people.some(person => identity(person.employee.registration) === identity(registration))) {
    throw new EscalaError(409, "ESCALA_WORKFORCE_DUPLICATE_REGISTRATION", "A matrícula informada já consta na base global.");
  }
  if (!snapshot.catalogs.some(catalog => catalog.branchCode === branchCode)) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_BRANCH", "A filial não está cadastrada na base global.");
  }
  const employee: EscalaWorkforceSnapshot["people"][number]["employee"] = {
    id: `global-${createHash("sha256").update(registration).digest("hex").slice(0, 24)}`,
    registration,
    name,
    sector,
    role,
    activeFrom,
    sex,
    weeklyHours: branchHours,
    weeklyHoursMode: "BRANCH",
    shiftIds: [],
    scheduleMode: "MISSING",
    offMode: "VARIABLE",
    fixedOffDays: [],
    offPattern: "ANY",
    maxConsecutiveSundays: 1,
    preferredOffDays: [],
    sundayRestRule: "PROTECTIVE",
    historyKnown: false,
    history: [],
  };
  return { ...snapshot, people: [...snapshot.people, { branchCode, dismissedFrom: null, employee: applyJourney(employee, journey ?? "42H", branchHours) }] };
}
