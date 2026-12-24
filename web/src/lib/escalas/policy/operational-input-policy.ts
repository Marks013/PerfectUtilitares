import { stableEscalaJson } from "../stable-json";
import { isSaturdayClockDay, withoutAddedSaturdayShifts } from "../rest/saturday-clock";
import { applyLocalHolidayCalendar, closedHolidayDates } from "../calendar/calendar";
import { EscalaError } from "../errors";
import { manualRosterKey } from "../roster/manual-roster-edit";
import type { EscalaCapability } from "../access/permissions";
import { planningWeeklyHours } from "../generation/preparation";
import type { EscalaInput } from "../types";

export { stableEscalaJson };

const same = (a: unknown, b: unknown) => stableEscalaJson(a) === stableEscalaJson(b);
const brDate = (date: string) => (/^\d{4}-\d{2}-\d{2}$/.test(date) ? date.split("-").reverse().join("/") : date);
const KIND_LABEL: Record<string, string> = {
  ABSENCE: "afastamento",
  HOLIDAY: "feriado fechado",
  OFF: "folga bloqueada",
  WORK: "dia de trabalho bloqueado",
  DUTY: "plantão",
};
/** Names the protected day when known, without personal data, and says where to correct it. */
const forbidden = (entry?: { date: string; kind: string }) => {
  throw new EscalaError(
    403,
    "ESCALA_PROTECTED_INPUT",
    entry
      ? `A alteração tocaria o ${KIND_LABEL[entry.kind] ?? "registro protegido"} de ${brDate(entry.date)}. Nada foi salvo. Use a ação própria na grade ou peça a um administrador para desbloquear o dia.`
      : "A alteração contém campos administrativos ou registros protegidos. Os dados foram preservados. Peça a um administrador para conferir a mudança em Colaboradores ou nas regras.",
  );
};
const generationFields = ["generationMode", "defaultWeeklyHours", "storeClosingMinutes", "mixed42Sectors"] as const;

/** A pure Sunday setting edit can recheck saved days without requiring a new proposal. */
export function onlyIndividualSundayExceptionsChanged(previous: EscalaInput, next: EscalaInput): boolean {
  if (!previous.assignments.length || previous.needsRegeneration || next.needsRegeneration) return false;
  const before = new Map(previous.employees.map(person => [person.id, person.allowTwoConsecutiveSundays === true]));
  if (!next.employees.some(person => before.has(person.id) && before.get(person.id) !== (person.allowTwoConsecutiveSundays === true))) return false;
  const withoutException = (input: EscalaInput) => ({
    ...input,
    employees: input.employees.map(({ allowTwoConsecutiveSundays: _exception, ...person }) => person).sort((left, right) => left.id.localeCompare(right.id)),
  });
  return same(withoutException(previous), withoutException(next));
}

export function escalaGenerationSettingsChanged(previous: EscalaInput, next: EscalaInput) {
  return generationFields.some(field => !same(previous[field], next[field]));
}

function onlyUpdatesWorkShifts(previous: EscalaInput["assignments"], next: EscalaInput["assignments"], manualEdits?: ReadonlySet<string>) {
  return (
    previous.length === next.length &&
    previous.every((old, index) => {
      const updated = next[index];
      return (
        same(old, updated) ||
        (old.kind === "WORK" &&
          (old.locked === false || manualEdits?.has(manualRosterKey(old))) &&
          Boolean(old.shiftId && updated.shiftId) &&
          same({ ...old, shiftId: updated.shiftId }, updated))
      );
    })
  );
}

/** Preservation check independent of permission to apply; generation previews must also preserve these records. */
export function assertEscalaProtectedAssignments(
  previous: EscalaInput,
  next: EscalaInput,
  trustedProposal = false,
  allowExplicitUnlock = false,
  manualEdits?: ReadonlySet<string>,
  trustedCalendar = previous,
) {
  const key = manualRosterKey;
  const previousAssignments = new Map(previous.assignments.map(entry => [key(entry), entry]));
  const nextAssignments = new Map(next.assignments.map(entry => [key(entry), entry]));
  const unlock = (old: EscalaInput["assignments"][number] | undefined, entry: EscalaInput["assignments"][number] | undefined) =>
    allowExplicitUnlock &&
    old?.locked === true &&
    entry?.locked === false &&
    old.kind !== "ABSENCE" &&
    old.kind !== "HOLIDAY" &&
    same({ ...old, locked: false }, entry);
  for (const entry of previous.assignments) {
    if (entry.locked !== false || entry.kind === "ABSENCE" || entry.kind === "HOLIDAY") {
      if (!same(entry, nextAssignments.get(key(entry))) && !unlock(entry, nextAssignments.get(key(entry))) && !manualEdits?.has(key(entry))) forbidden(entry);
    }
  }
  let trustedHolidays: Set<string> | undefined;
  for (const entry of next.assignments) {
    const old = previousAssignments.get(key(entry));
    if (!old && trustedProposal && entry.kind === "HOLIDAY") {
      // A signed proposal may project server-derived store closures. Never use
      // holiday data from the candidate to authorize a previously unknown date.
      trustedHolidays ??= new Set([...trustedCalendar.policy.holidayDates, ...closedHolidayDates(applyLocalHolidayCalendar(trustedCalendar))]);
      if (trustedHolidays.has(entry.date)) continue;
    }
    const changedLock = old ? entry.locked !== old.locked : entry.locked !== false;
    if ((entry.kind === "ABSENCE" || entry.kind === "HOLIDAY" || changedLock) && !same(old, entry) && !unlock(old, entry)) forbidden(entry);
  }
}

/** Compare parsed raw input. Returns whether personal rest edits require a transactional grant check. */
export function assertEscalaOperationalInput(
  previous: EscalaInput,
  next: EscalaInput,
  capabilities: readonly EscalaCapability[],
  trustedProposal = false,
  catalogIntent = false,
  allowExplicitUnlock = false,
  manualEdits?: ReadonlySet<string>,
  trustedCalendar = previous,
) {
  const has = (capability: EscalaCapability) => capabilities.includes(capability);
  assertEscalaProtectedAssignments(previous, next, trustedProposal, allowExplicitUnlock, manualEdits, trustedCalendar);
  if (!same(previous.assignments, next.assignments) && !has("schedule.apply")) {
    // The catalog service computes the dated swap after checking the approved clock and preview.
    if (!catalogIntent || !has("shift.manage") || !has("workspace.save") || !onlyUpdatesWorkShifts(previous.assignments, next.assignments, manualEdits))
      forbidden();
  }
  if (trustedProposal) return false;
  const rootExceptions = new Set(["employees", "assignments", ...(catalogIntent ? ["shifts"] : [])]);
  const generationChanged = escalaGenerationSettingsChanged(previous, next);
  const weeklyHoursChanged = previous.defaultWeeklyHours !== next.defaultWeeklyHours;
  if (generationChanged) {
    if (
      !has("workspace.save") ||
      !has("schedule.generate") ||
      catalogIntent ||
      (!same(previous.demands, next.demands) &&
        !same(
          previous.demands.filter(demand => demand.estimated !== true),
          next.demands,
        )) ||
      (!same(previous.needsRegeneration, next.needsRegeneration) && next.needsRegeneration !== true)
    )
      forbidden();
    for (const field of [...generationFields, "demands", "needsRegeneration"]) rootExceptions.add(field);
    if (!same(previous.mixed42Sectors, next.mixed42Sectors) && next.mixed42Sectors?.length) {
      if (
        next.defaultWeeklyHours !== 42 ||
        next.simulation !== true ||
        next.mixed42Sectors.some(sector => !previous.employees.some(person => person.sector === sector))
      )
        forbidden();
      rootExceptions.add("simulation");
    }
  }
  for (const field of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    const value = field === "shifts" ? withoutAddedSaturdayShifts(previous, next) : next[field as keyof EscalaInput];
    if (!rootExceptions.has(field) && !same(previous[field as keyof EscalaInput], value)) forbidden();
  }
  if (previous.employees.length !== next.employees.length) forbidden();
  const oldById = new Map(previous.employees.map(person => [person.id, person]));
  let fixedRestChanged = false;
  for (const person of next.employees) {
    const old = oldById.get(person.id);
    if (!old) forbidden();
    const permittedHours =
      old && weeklyHoursChanged
        ? {
            ...old,
            ...planningWeeklyHours(old, previous.defaultWeeklyHours, next.defaultWeeklyHours),
          }
        : undefined;
    for (const field of new Set([...Object.keys(old ?? {}), ...Object.keys(person)])) {
      if (same(old?.[field as keyof typeof person], person[field as keyof typeof person])) continue;
      if ((field === "weeklyHours" || field === "weeklyHoursMode") && permittedHours && same(permittedHours[field], person[field])) continue;
      if ((field === "name" || field === "preferredOffDays") && has("employee.manage")) continue;
      if (
        (field === "offMode" || field === "fixedOffDays" || field === "fixedRestSlots") &&
        previous.generationMode !== "HOURS_ONLY" &&
        has("employee.manage")
      ) {
        fixedRestChanged = true;
        continue;
      }
      if (catalogIntent && has("shift.manage") && ["manualShiftOverrides", "manualShiftBaseIds", "manualShiftByDate", "shiftIds"].includes(field)) continue;
      forbidden();
    }
  }
  const people = new Map(next.employees.map(person => [person.id, person]));
  for (const assignment of next.assignments) {
    if (assignment.kind !== "WORK") continue;
    const person = people.get(assignment.employeeId);
    // The preservation check above already requires a locked assignment to be identical.
    if (
      person &&
      assignment.locked === true &&
      previous.policy.planningProfile === "FIXED_WEEKEND_ENTRY_ONLY" &&
      !manualEdits?.has(manualRosterKey(assignment))
    )
      continue;
    if (
      !person ||
      !(
        person.shiftIds.includes(assignment.shiftId ?? "") ||
        person.manualShiftByDate?.[assignment.date] === assignment.shiftId ||
        isSaturdayClockDay(person, assignment, new Map(next.shifts.map(shift => [shift.id, shift])))
      )
    )
      forbidden();
  }
  return fixedRestChanged;
}
