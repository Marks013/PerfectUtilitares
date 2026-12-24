import { isSaturdayClockDay } from "../rest/saturday-clock";
import { canonicalBranchCode } from "../branch/branch-code";
import { presenceDay, withoutDatedClocks } from "../hours/clock-control";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { missingClosedHolidayAssignments } from "../calendar/closed-holiday-assignments";
import { addDays, planningWeekDates, workbookHistoryDates } from "../dates";
import { shortFpre136Minutes } from "../roster/eligibility";
import { EscalaError } from "../errors";
import { applyJourney } from "../hours/journey";
import { effectiveScheduleMode, fpre136WeeklyMinutes, hasFpre136FortyHourWeek } from "../imports/fpre136-schedule";
import { projectEscalaWorkforceDraft, workforceRegistrationsOutsideDates, type EscalaWorkforceSnapshot } from "./global-workforce-domain";
import { hasChosenWorkforceShift } from "./global-workforce-shift-rules";
import { mealMinutes, paidMinutes } from "../generation/generation-references";
import { effectiveWeeklyHours, maximumMealMinutes, minimumMealMinutes, usesMixed42 } from "../validation/labor-rules";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { withoutOrphanMovementPriorities } from "../roster/movement";
import { importedShiftReference, planningWeeklyHours } from "../generation/preparation";
import { usesEntryOnlyClockProfile } from "../rest/rest-configuration";
import { escalaInputSchema } from "../schema";
import { exceedsShiftWorkBlock } from "../shift-catalog/domain";
import { manualShiftAt, withManualShiftsInsideEmployment } from "../shift-catalog/manual-override";
import { fitsStoreClosing, storeClosingMinutes } from "../hours/store-hours";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift, EscalaWorkspace } from "../types";
import { workforceClock } from "./workforce-clock";
import { WorkforceDraftConflict, type WorkforceConflictContext } from "./workforce-conflict";

type Draft = Pick<EscalaWorkspace, "status" | "input">;
type ManagedEmploymentEnd = { employeeId: string; localActiveUntil: string | null; baseActiveUntil: string };
/** `skipRegistrations`: people whose conflict was isolated; their draft data stays exactly as saved. */
/** `absencesOnly`: only the base's absences are projected; people, clocks, shifts and employment dates stay as saved. */
/** `absenceDays`: with `absencesOnly`, only these `registration\0date` days are touched. */
export type WorkforceProjectionOptions = {
  preserveSavedWorkClocks?: boolean;
  skipRegistrations?: ReadonlySet<string>;
  absencesOnly?: boolean;
  absenceDays?: ReadonlySet<string>;
};
const keyOf = (entry: Pick<EscalaAssignment, "employeeId" | "date">) => `${entry.employeeId}\0${entry.date}`;
const same = (a: unknown, b: unknown) => stableEscalaJson(a) === stableEscalaJson(b);
const inEmployment = (person: EscalaEmployee, day: string) => person.activeFrom <= day && (!person.activeUntil || day <= person.activeUntil);

function conflict(reason: WorkforceConflictContext["reason"], message: string, registration?: string, date?: string): never {
  throw new WorkforceDraftConflict(message, { reason, registration, date });
}

/** Continuity records on days a new admission or dismissal date takes away leave together with those days. */
function trimContinuity(old: EscalaEmployee, next: EscalaEmployee, trainingLinked: boolean): EscalaEmployee {
  const stays = (entry: EscalaAssignment) => {
    if (!inEmployment(old, entry.date) || inEmployment(next, entry.date)) return true;
    if (trainingLinked)
      conflict("EMPLOYMENT_CONFLICT", "A vigência da base conflita com uma decisão de continuidade do rascunho.", old.registration, entry.date);
    return false;
  };
  return {
    ...next,
    history: next.history.filter(stays),
    ...(next.planningHistory ? { planningHistory: next.planningHistory.filter(stays) } : {}),
    ...(next.planningFuture ? { planningFuture: next.planningFuture.filter(stays) } : {}),
  };
}

function hasContinuity(person: EscalaEmployee) {
  return Boolean(person.history.length || person.planningHistory?.length || person.planningFuture?.length);
}

function whyNotInBranch(snapshot: EscalaWorkforceSnapshot, branch: string, registration: string, training: boolean) {
  if (training) return "Há uma realocação de treinamento ligada à pessoa.";
  const person = snapshot.people.find(item => item.employee.registration === registration);
  if (!person) return "A matrícula não está na Base Global.";
  if (person.branchCode !== branch) return `Na Base Global, está na filial ${person.branchCode}.`;
  return "Na Base Global, saiu da equipe desta filial sem data de desligamento.";
}

function earlierEnd(local: string | undefined, base: string | undefined) {
  return local && (!base || local < base) ? local : base;
}

/** Preserve a valid draft reference from a 44h source whose imported clock did not change. */
export function canRetainPreparedWorkforceClock(
  input: EscalaInput,
  prior: EscalaEmployee,
  imported: EscalaEmployee,
  shifts: ReadonlyMap<string, EscalaShift>,
  importedShifts: ReadonlyMap<string, EscalaShift> = shifts,
): boolean {
  const schedule = imported.sourceSchedule;
  if (
    input.defaultWeeklyHours !== 42 ||
    usesEntryOnlyClockProfile(input) ||
    prior.registration !== imported.registration ||
    prior.manualShiftOverrides?.length ||
    prior.manualShiftBaseIds?.length ||
    imported.manualShiftOverrides?.length ||
    schedule?.report !== "FPRE136" ||
    !same(prior.sourceSchedule, schedule) ||
    fpre136WeeklyMinutes(schedule) !== 44 * 60 ||
    effectiveScheduleMode(prior) !== "TIMED" ||
    effectiveScheduleMode(imported) !== "TIMED" ||
    (imported.fixedImportedShiftId && hasChosenWorkforceShift(imported, imported.fixedImportedShiftId)) ||
    !prior.shiftIds.length ||
    !imported.shiftIds.length ||
    (prior.fixedImportedShiftId && !prior.shiftIds.includes(prior.fixedImportedShiftId))
  )
    return false;
  const official = importedShiftReference(imported);
  if (!official || paidMinutes(official) === 42 * 12 || !imported.shiftIds.every(id => same(importedShifts.get(id)?.segments, official.segments))) return false;
  const load = planningWeeklyHours(prior, input.defaultWeeklyHours, input.defaultWeeklyHours);
  const target = load.weeklyHours * 12;
  const weeks = planningWeekDates(input).filter(week =>
    week.some(date => date >= input.startDate && date <= input.endDate && inEmployment(prior, date) && inEmployment(imported, date)),
  );
  if (
    target !== 42 * 12 ||
    target > input.policy.dailyLimitMinutes ||
    (prior.simulationDailyMinutes !== undefined && prior.simulationDailyMinutes < target) ||
    usesMixed42(input, { ...prior, ...load, sector: imported.sector }) ||
    !weeks.length ||
    weeks.some(week => effectiveWeeklyHours(load, week[0], input) !== 42)
  )
    return false;
  const closing = storeClosingMinutes(input);
  return prior.shiftIds.every(id => {
    const shift = shifts.get(id);
    if (!shift || paidMinutes(shift) !== target || exceedsShiftWorkBlock(shift) || !fitsStoreClosing(shift, closing)) return false;
    const meal = mealMinutes(shift);
    return meal >= minimumMealMinutes(input.policy, target, input.simulation) && weeks.every(week => meal <= maximumMealMinutes(input.policy, week[0]));
  });
}

function reconcileShiftIds(
  old: EscalaEmployee,
  source: EscalaEmployee,
  localShifts: ReadonlyMap<string, EscalaShift>,
  sourceShifts: ReadonlyMap<string, EscalaShift>,
  chosenDefaultId?: string,
): EscalaEmployee {
  const preferred = [...new Set([...(old.manualShiftBaseIds ?? old.shiftIds), ...(old.originalShiftIds ?? [])])];
  const localId = (id: string) => {
    const incoming = sourceShifts.get(id);
    if (!incoming) conflict("SHIFT_REFERENCE_MISSING", "O cadastro exige uma referência de turno não encontrada.", old.registration);
    const collision = localShifts.get(id);
    if (collision && !same(collision.segments, incoming.segments)) {
      conflict("SHIFT_ID_CONFLICT", "Um identificador de turno da base já existe no rascunho com outras marcações.", old.registration);
    }
    if (id === chosenDefaultId && !old.manualShiftOverrides?.length) return id;
    // Keep the draft identity when only the external ID differs.
    return preferred.find(candidate => same(localShifts.get(candidate)?.segments, incoming.segments)) ?? id;
  };
  return {
    ...source,
    shiftIds: [...new Set(source.shiftIds.map(localId))],
    originalShiftIds: source.originalShiftIds && [...new Set(source.originalShiftIds.map(localId))],
    fixedImportedShiftId: source.fixedImportedShiftId && localId(source.fixedImportedShiftId),
  };
}

function mergeExistingPerson(
  old: EscalaEmployee,
  source: EscalaEmployee,
  activeUntil: string | undefined,
  preserveSavedWorkClocks: boolean,
  keepChosenClock: boolean,
  updateAroundManualShift: boolean,
  defaultHours: EscalaInput["defaultWeeklyHours"],
  trainingLinked: boolean,
): EscalaEmployee {
  const sourceSchedule = source.sourceSchedule ?? old.sourceSchedule;
  const updatedReference = { ...old, sourceSchedule, scheduleMode: source.scheduleMode ?? old.scheduleMode };
  const importedForty = hasFpre136FortyHourWeek(updatedReference);
  const dated = {
    ...old,
    ...(old.weeklyHoursMode !== "INDIVIDUAL" && (importedForty || hasFpre136FortyHourWeek(old))
      ? { weeklyHours: importedForty ? (40 as const) : defaultHours, weeklyHoursMode: "BRANCH" as const }
      : {}),
    name: source.name,
    sector: source.sector,
    role: source.role,
    activeFrom: source.activeFrom || old.activeFrom,
    activeUntil,
    sex: source.sex ?? old.sex,
    leadership: old.leadership?.source === "MANUAL" ? old.leadership : source.leadership,
  };
  // The journey is a registry choice of the base; the draft only repeats it.
  const next = trimContinuity(old, applyJourney(dated, source.journey ?? "42H", defaultHours), trainingLinked);

  // The current import guides new proposals while existing work keeps its saved shift IDs.
  if (preserveSavedWorkClocks) {
    const refreshed =
      !keepChosenClock && (shortFpre136Minutes(old) !== undefined || shortFpre136Minutes(source) !== undefined) ? importedShiftReference(source) : null;
    const importedChanged = refreshed && !same(importedShiftReference(old)?.segments, refreshed.segments);
    return {
      ...next,
      sourceSchedule: source.sourceSchedule ?? old.sourceSchedule,
      fixedImportedShiftId: importedChanged ? undefined : old.fixedImportedShiftId,
    };
  }
  // A source without an explicit clock reference does not erase a draft's local choice.
  if (!source.sourceSchedule && !source.scheduleMode && !source.shiftIds.length) return next;
  const newIds = source.shiftIds;
  const untimed = source.scheduleMode === "UNTIMED";
  if (old.manualShiftOverrides?.length && !untimed) {
    const oldBase = old.manualShiftBaseIds ?? old.shiftIds;
    if (updateAroundManualShift && newIds.length && (!source.scheduleMode || source.scheduleMode === "TIMED")) {
      return {
        ...next,
        shiftIds: newIds,
        manualShiftBaseIds: newIds,
        originalShiftIds: source.originalShiftIds,
        fixedImportedShiftId: source.fixedImportedShiftId,
        sourceSchedule: source.sourceSchedule ?? old.sourceSchedule,
      };
    }
    if (!same(oldBase, newIds) || (source.scheduleMode && source.scheduleMode !== "TIMED")) {
      conflict(
        "MANUAL_SHIFT_CONFLICT",
        "A referência da base conflita com um turno escolhido manualmente.",
        old.registration,
        old.manualShiftOverrides[0].effectiveFrom,
      );
    }
    return { ...next, sourceSchedule: source.sourceSchedule ?? old.sourceSchedule };
  }
  return {
    ...(untimed ? withoutDatedClocks(next) : next),
    shiftIds: newIds,
    originalShiftIds: source.originalShiftIds,
    fixedImportedShiftId: source.fixedImportedShiftId,
    scheduleMode: source.scheduleMode ?? old.scheduleMode,
    sourceSchedule: source.sourceSchedule ?? old.sourceSchedule,
  };
}

function appendReferencedShifts(shifts: EscalaShift[], sources: EscalaShift[], employees: EscalaEmployee[]) {
  const byId = new Map(shifts.map(shift => [shift.id, shift]));
  const referenced = new Set(
    employees.flatMap(person => [
      ...person.shiftIds,
      ...(person.originalShiftIds ?? []),
      ...(person.fixedImportedShiftId ? [person.fixedImportedShiftId] : []),
    ]),
  );
  for (const shift of sources) {
    if (!referenced.has(shift.id)) continue;
    const prior = byId.get(shift.id);
    if (prior && !same(prior.segments, shift.segments)) {
      conflict("SHIFT_ID_CONFLICT", "Um identificador de turno da base já existe no rascunho com outras marcações.");
    }
    if (!prior) byId.set(shift.id, structuredClone(shift));
  }
  if ([...referenced].some(id => !byId.has(id))) conflict("SHIFT_REFERENCE_MISSING", "O cadastro exige uma referência de turno não encontrada.");
  return [...byId.values()];
}

/** Managed keys must come from the server's previous projection, never from client input. */
export function materializeEscalaWorkforceDraft(
  workspace: Draft,
  snapshot: EscalaWorkforceSnapshot,
  previousManagedAbsenceKeys: ReadonlySet<string> = new Set(),
  previousManagedEmploymentEnds: readonly ManagedEmploymentEnd[] = [],
  { preserveSavedWorkClocks = false, skipRegistrations = new Set<string>(), absencesOnly = false, absenceDays }: WorkforceProjectionOptions = {},
) {
  if (workspace.status !== "DRAFT") {
    throw new EscalaError(409, "ESCALA_WORKFORCE_PUBLISHED", "Reabra a publicação como rascunho antes de sincronizar a base.");
  }
  const input = workspace.input;
  const branch = canonicalBranchCode(input.branchCode);
  if (!snapshot.catalogs.some(catalog => catalog.branchCode === branch)) {
    conflict("BASE_UNCONFIRMED", "A filial não tem uma equipe global confirmada. O rascunho foi preservado.");
  }
  const {
    employees: projectedSources,
    shifts: sourceShifts,
    absenceDates,
    absenceReasons,
  } = projectEscalaWorkforceDraft(snapshot, branch, input.startDate, input.endDate);
  const sources = projectedSources.filter(person => !skipRegistrations.has(person.registration));
  const localShiftById = new Map(input.shifts.map(shift => [shift.id, shift]));
  const sourceShiftById = new Map(sourceShifts.map(shift => [shift.id, shift]));
  const oldByRegistration = new Map<string, EscalaEmployee>();
  for (const old of input.employees) {
    if (oldByRegistration.has(old.registration)) conflict("DUPLICATE_EMPLOYMENT", "Há mais de um vínculo local para a mesma matrícula.", old.registration);
    oldByRegistration.set(old.registration, old);
  }
  const sourceByRegistration = new Map(sources.map(person => [person.registration, person]));
  // The dates filled in the base settle these exits. A transfer, a delisting without date or a training link still needs a person.
  const outsideDates = workforceRegistrationsOutsideDates(snapshot, branch, input.startDate, input.endDate);
  const trainingLinked = new Set((input.trainingTransfers ?? []).map(link => link.registration));
  const leavesByDate = (registration: string) => outsideDates.has(registration) && !trainingLinked.has(registration);
  const peopleWithSavedWork =
    preserveSavedWorkClocks && input.generationMode !== "HOURS_ONLY"
      ? new Set(input.assignments.filter(entry => entry.kind === "WORK").map(entry => entry.employeeId))
      : undefined;
  const previousEnds = new Map(previousManagedEmploymentEnds.map(entry => [entry.employeeId, entry]));
  const managedEmploymentEnds: ManagedEmploymentEnd[] = [];
  const employmentEnd = (id: string, local: string | undefined, base: string | undefined) => {
    if (base && (!local || base < local)) managedEmploymentEnds.push({ employeeId: id, localActiveUntil: local ?? null, baseActiveUntil: base });
    return earlierEnd(local, base);
  };
  const employees: EscalaEmployee[] = [];
  const retainedDraftClocks = new Set<string>();
  for (const old of input.employees) {
    if (absencesOnly || skipRegistrations.has(old.registration)) {
      // An isolated conflict, or an absences-only update, keeps this person and any managed bookkeeping exactly as saved.
      employees.push(old);
      const kept = previousEnds.get(old.id);
      if (kept) managedEmploymentEnds.push(kept);
      continue;
    }
    const source = sourceByRegistration.get(old.registration);
    if (!source) {
      if (!leavesByDate(old.registration) && (old.manualShiftOverrides?.length || hasContinuity(old))) {
        const cause = whyNotInBranch(snapshot, branch, old.registration, trainingLinked.has(old.registration));
        conflict("EMPLOYMENT_CONFLICT", `A retirada de um vínculo atingiria um ajuste manual ou registro de continuidade. ${cause}`, old.registration);
      }
      continue;
    }
    const previous = previousEnds.get(old.id);
    const local = previous && old.activeUntil === previous.baseActiveUntil ? (previous.localActiveUntil ?? undefined) : old.activeUntil;
    const sourceDefault = sourceShiftById.get(source.fixedImportedShiftId ?? "");
    const chosenDefault = sourceDefault && hasChosenWorkforceShift(source, sourceDefault.id) ? sourceDefault : undefined;
    const localDefault = workforceClock(old, localShiftById);
    const newChosenDefault = chosenDefault && !same(chosenDefault.segments, localDefault?.segments);
    // A routine import is a reference for future proposals. It must not replace the
    // base of an existing dated manual choice or invalidate its saved workdays.
    const preserveDraftClock =
      (peopleWithSavedWork?.has(old.id) === true || (preserveSavedWorkClocks && Boolean(old.manualShiftOverrides?.length))) &&
      old.scheduleMode !== "UNTIMED" &&
      old.scheduleMode !== "MISSING" &&
      old.shiftIds.length > 0 &&
      source.scheduleMode !== "UNTIMED" &&
      source.scheduleMode !== "MISSING" &&
      source.shiftIds.length > 0 &&
      !newChosenDefault;
    if (preserveDraftClock) retainedDraftClocks.add(old.id);
    const preserveClocks =
      preserveDraftClock || (preserveSavedWorkClocks && canRetainPreparedWorkforceClock(input, old, source, localShiftById, sourceShiftById));
    const chosenDefaultId = preserveSavedWorkClocks ? chosenDefault?.id : undefined;
    // A new admission or dismissal date trims the dated clock choices to the employment instead of refusing the whole base.
    employees.push(
      withManualShiftsInsideEmployment(
        mergeExistingPerson(
          old,
          reconcileShiftIds(old, source, localShiftById, sourceShiftById, chosenDefaultId),
          employmentEnd(old.id, local, source.activeUntil),
          preserveClocks,
          Boolean(chosenDefault || localDefault),
          preserveSavedWorkClocks && Boolean(newChosenDefault),
          input.defaultWeeklyHours,
          trainingLinked.has(old.registration),
        ),
      ),
    );
  }
  const newEmployeeIds = new Set<string>();
  for (const source of absencesOnly ? [] : sources) {
    if (!oldByRegistration.has(source.registration)) {
      employmentEnd(source.id, undefined, source.activeUntil);
      employees.push(structuredClone(source));
      newEmployeeIds.add(source.id);
    }
  }
  const peopleById = new Map(employees.map(person => [person.id, person]));
  if (peopleById.size !== employees.length) conflict("DUPLICATE_EMPLOYMENT", "O identificador global colide com outro vínculo do rascunho.");
  const shifts = absencesOnly ? input.shifts : appendReferencedShifts(input.shifts, sourceShifts, employees);
  const shiftsById = new Map(shifts.map(shift => [shift.id, shift]));
  const calendar = applyLocalHolidayCalendar(input).policy;
  const closed = new Set(calendar.closedDates);
  const holidays = new Set(calendar.holidayDates);
  const historicalDays = preserveSavedWorkClocks ? workbookHistoryDates(input) : new Set<string>();
  const inScope = (registration: string | undefined, date: string) => !absenceDays || absenceDays.has(`${registration}\0${date}`);
  const desiredAbsence = new Map<string, EscalaAssignment>();
  for (const person of employees) {
    if (skipRegistrations.has(person.registration)) continue;
    for (const date of absenceDates.get(person.registration) ?? []) {
      if (!inEmployment(person, date) || historicalDays.has(date) || !inScope(person.registration, date)) continue;
      const reason = absenceReasons?.get(person.registration)?.get(date);
      const entry = { employeeId: person.id, date, kind: "ABSENCE", ...(reason ? { absenceReason: reason } : {}) } as const;
      desiredAbsence.set(keyOf(entry), entry);
    }
  }

  // A person's days are collected before refusing, so the manual fix lists all of them at once.
  const blockedDays = new Map<string, { reason: WorkforceConflictContext["reason"]; message: string; dates: Set<string> }>();
  const blockDay = (reason: WorkforceConflictContext["reason"], message: string, registration: string | undefined, date: string) => {
    if (!registration) conflict(reason, message, registration, date);
    const blocked = blockedDays.get(registration) ?? { reason, message, dates: new Set<string>() };
    blocked.dates.add(date);
    blockedDays.set(registration, blocked);
  };
  const assignments = new Map<string, EscalaAssignment>();
  const previousPeople = new Map(input.employees.map(person => [person.id, person]));
  // A clock retained for one protected date must not become a default for an editable date.
  const projectedClocks = new Map(employees.map(person => [person.id, new Set(person.shiftIds)]));
  const managedAbsenceKeys = new Set<string>();
  for (const entry of input.assignments) {
    const key = keyOf(entry);
    const person = peopleById.get(entry.employeeId);
    if (person && skipRegistrations.has(person.registration)) {
      assignments.set(key, entry);
      if (previousManagedAbsenceKeys.has(key)) managedAbsenceKeys.add(key);
      continue;
    }
    if (absencesOnly && (!person || !inEmployment(person, entry.date) || !inScope(person.registration, entry.date))) {
      // People are not touched here, so a day outside their saved employment (or outside the asked days) stays as it is.
      assignments.set(key, entry);
      if (previousManagedAbsenceKeys.has(key)) managedAbsenceKeys.add(key);
      continue;
    }
    const requested = desiredAbsence.get(key);
    desiredAbsence.delete(key);
    const historical = historicalDays.has(entry.date);
    const officialHoliday = entry.kind === "HOLIDAY" && (closed.has(entry.date) || holidays.has(entry.date));
    // The absences-only update aligns the draft with the Base Global: an unlocked absence the base does not list goes away.
    const ownedAbsence = entry.kind === "ABSENCE" && !entry.locked && (absencesOnly || (!entry.absenceSource && previousManagedAbsenceKeys.has(key)));
    if (!person || !inEmployment(person, entry.date)) {
      // Days before the admission or after the dismissal leave the draft, adjusted by hand or not.
      const registration = previousPeople.get(entry.employeeId)?.registration ?? "";
      const byDate = person ? !trainingLinked.has(registration) : leavesByDate(registration);
      if (!byDate && (historical || entry.locked || (entry.kind === "ABSENCE" && !ownedAbsence) || (entry.kind === "HOLIDAY" && !officialHoliday))) {
        blockDay("EMPLOYMENT_CONFLICT", "A vigência da base atingiria um dia bloqueado ou protegido.", registration || undefined, entry.date);
      }
      continue;
    }
    if (ownedAbsence && !requested && !historical) continue;
    if (ownedAbsence) {
      managedAbsenceKeys.add(key);
      if (requested && !historical && requested.absenceReason !== entry.absenceReason) {
        const { absenceReason: _previous, ...rest } = entry;
        assignments.set(key, { ...rest, ...(requested.absenceReason ? { absenceReason: requested.absenceReason } : {}) });
        continue;
      }
    }
    if (requested && entry.kind !== "ABSENCE" && !officialHoliday) {
      // An existing absence wins over a day off, locked or not (e.g. a Sunday folga).
      if ((entry.kind !== "OFF" && entry.locked === true) || entry.kind === "HOLIDAY" || closed.has(entry.date)) {
        blockDay("PROTECTED_ABSENCE", "O afastamento da base conflita com um dia bloqueado ou um fechamento.", person.registration, entry.date);
      }
      assignments.set(key, requested);
      managedAbsenceKeys.add(key);
      continue;
    }
    // The base says there is no clock control: saved workdays, locked or not, stay as presence.
    if (entry.kind === "WORK" && !absencesOnly && person.scheduleMode === "UNTIMED") {
      assignments.set(key, presenceDay(entry));
      continue;
    }
    if (entry.kind === "WORK" && !absencesOnly && !isSaturdayClockDay(person, entry, localShiftById)) {
      const manual = manualShiftAt(person, entry.date);
      const timed = person.scheduleMode !== "UNTIMED" && person.scheduleMode !== "MISSING";
      const allowed = projectedClocks.get(person.id);
      if (!timed || !entry.shiftId || (manual ? manual !== entry.shiftId : !allowed?.has(entry.shiftId))) {
        const previousShift = entry.shiftId && localShiftById.get(entry.shiftId);
        const equivalent = timed && !manual && previousShift && allowed && [...allowed].some(id => same(previousShift.segments, shiftsById.get(id)?.segments));
        const previous = previousPeople.get(entry.employeeId);
        const keepSavedClock =
          preserveSavedWorkClocks &&
          timed &&
          !manual &&
          previousShift &&
          (((entry.locked !== false || historical) && previous?.shiftIds.includes(previousShift.id)) ||
            (retainedDraftClocks.has(person.id) && !previous?.manualShiftOverrides?.some(choice => choice.shiftId === previousShift.id)));
        if ((equivalent || keepSavedClock) && entry.shiftId && (person.shiftIds.includes(entry.shiftId) || person.shiftIds.length < 12)) {
          // A clock used by a saved workday may outlive the employee's list of defaults.
          if (!person.shiftIds.includes(entry.shiftId)) {
            person.shiftIds = [...person.shiftIds, entry.shiftId];
            if (person.manualShiftBaseIds) person.manualShiftBaseIds = [...person.shiftIds];
          }
        } else {
          if (entry.locked === false && !manual && !closed.has(entry.date) && !holidays.has(entry.date) && input.generationMode !== "HOURS_ONLY") continue;
          blockDay("PROTECTED_WORK", "Uma atribuição existente não é compatível com o turno indicado pela base.", person.registration, entry.date);
        }
      }
    }
    assignments.set(key, entry);
  }
  for (const [key, entry] of desiredAbsence) {
    if (closed.has(entry.date)) continue;
    assignments.set(key, entry);
    managedAbsenceKeys.add(key);
  }
  for (const entry of assignments.values()) {
    if (entry.kind !== "WORK" || !entry.shiftId || !shiftsById.get(entry.shiftId)?.segments.some(segment => segment.kind !== "BREAK" && segment.end > 1440))
      continue;
    const person = peopleById.get(entry.employeeId);
    if (person && skipRegistrations.has(person.registration)) continue;
    const nextDate = addDays(entry.date, 1);
    const nextKey = keyOf({ employeeId: entry.employeeId, date: nextDate });
    if (managedAbsenceKeys.has(nextKey) || person?.activeUntil === entry.date) {
      blockDay("OVERNIGHT_CONFLICT", "Um turno existente ultrapassa o início de um afastamento ou desligamento.", person?.registration, entry.date);
    }
  }

  const [blocked] = blockedDays;
  if (blocked) {
    const [registration, { reason, message, dates }] = blocked;
    const sorted = [...dates].sort();
    throw new WorkforceDraftConflict(message, { reason, registration, date: sorted[0], dates: sorted.slice(0, 62) });
  }

  const nextAssignments = [...assignments.values()];
  // Only the explicit draft sync seeds missing closures for the new team members.
  if (preserveSavedWorkClocks && newEmployeeIds.size) {
    nextAssignments.push(...missingClosedHolidayAssignments({ ...input, employees, shifts, assignments: nextAssignments }, newEmployeeIds));
  }
  // A sector that left the team (removed link, sector changed in the base) takes its movement priority with it.
  const movementPriorities = withoutOrphanMovementPriorities({ ...input, employees });
  const changed =
    !same(input.employees, employees) ||
    !same(input.shifts, shifts) ||
    !same(input.assignments, nextAssignments) ||
    !same(input.movementPriorities, movementPriorities);
  if (!changed) return { input, managedAbsenceKeys, managedEmploymentEnds, changed };
  const parsed = escalaInputSchema.safeParse({
    ...input,
    employees,
    shifts,
    assignments: nextAssignments,
    ...(input.movementPriorities ? { movementPriorities } : {}),
    needsRegeneration: true,
    generationBasis: undefined,
    coverageBasis: undefined,
  });
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.map(String).join(".");
    throw new WorkforceDraftConflict("A base não pode ser aplicada sem revisar as vigências e os ajustes do rascunho.", {
      reason: "INVALID_PROJECTED_DRAFT",
      field,
    });
  }
  return { input: parsed.data, managedAbsenceKeys, managedEmploymentEnds, changed };
}
