import { civilNightWorkMinutes, preparedShiftSignature } from "../hours/shift-measures";
import { stableEscalaJson } from "../stable-json";
import { assignmentKey } from "../roster/assignment-key";
import { workbookHistoryDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { fpre136ClockPolicy } from "../imports/fpre136-clock-policy";
import { manualAssignmentIssues, manualShiftAt } from "../shift-catalog/manual-override";
import { exceedsShiftWorkBlock } from "../shift-catalog/domain";
import { isPreservedImportedPartialClock, paidMinutes, reducedClockMinutes } from "../hours/reduced-clock";
import type { EscalaEmployee, EscalaInput, EscalaShift } from "../types";
export { paidMinutes } from "../hours/reduced-clock";

export function preservesWorkbookHistory(previous: EscalaInput, assignments: EscalaInput["assignments"]): boolean {
  const history = workbookHistoryDates(previous);
  if (!history.size) return true;
  const key = (day: EscalaInput["assignments"][number]) => `${day.employeeId}\0${day.date}`;
  const baseline = new Map(previous.assignments.filter(day => history.has(day.date)).map(day => [key(day), day]));
  const selected = assignments.filter(day => history.has(day.date));
  const candidate = new Map(selected.map(day => [key(day), day]));
  return (
    selected.length === candidate.size &&
    candidate.size === baseline.size &&
    [...candidate].every(([id, day]) => {
      const original = baseline.get(id);
      return Boolean(original && stableEscalaJson(day) === stableEscalaJson(original));
    })
  );
}

export function mealMinutes(shift: EscalaShift): number {
  const first = shift.segments[0].start,
    last = shift.segments.at(-1)?.end ?? first;
  return Math.max(
    0,
    ...shift.segments.filter(segment => segment.kind === "BREAK" && segment.start > first && segment.end < last).map(segment => segment.end - segment.start),
  );
}

/** Compare civil work minutes only; this neither calculates night credits nor approves night work. */
export function nightWorkMinutes(input: EscalaInput, targets: Set<number>): number {
  const person = input.employees[0];
  if (!person || person.planningEnabled === false || !person.shiftIds.length) return Infinity;
  const allowed = new Set(person.shiftIds);
  const shifts = input.shifts.filter(shift => allowed.has(shift.id));
  if ([...targets].some(target => !shifts.some(shift => paidMinutes(shift) === Math.min(target, person.simulationDailyMinutes ?? Infinity)))) return Infinity;
  return shifts.reduce((total, shift) => total + civilNightWorkMinutes(shift), 0);
}

/** Order references without deleting manual alternatives needed when the mode changes. */
export function restOnlyReferences(person: EscalaEmployee, shifts: Map<string, EscalaShift>): EscalaEmployee {
  if (person.planningEnabled === false || person.scheduleMode === "UNTIMED" || person.scheduleMode === "MISSING") return person;
  const original = [...(person.sourceSchedule?.weekday ?? "").matchAll(/(\d{2}):(\d{2})\s*-\s*(\d{2}):(\d{2})/g)];
  const arrival = original.length ? Number(original[0][1]) * 60 + Number(original[0][2]) : null;
  const last = original.at(-1);
  const departure = last ? Number(last[3]) * 60 + Number(last[4]) : null;
  const distance = (shift: EscalaShift) => {
    const work = shift.segments.filter(segment => segment.kind !== "BREAK");
    return [arrival === null ? 0 : Math.abs((work[0]?.start ?? 0) - arrival), departure === null ? 0 : Math.abs((work.at(-1)?.end ?? 0) - departure)];
  };
  const references = new Map<number, string>();
  for (const id of person.shiftIds) {
    const candidate = shifts.get(id);
    if (!candidate || exceedsShiftWorkBlock(candidate)) continue;
    const minutes = paidMinutes(candidate),
      previous = references.get(minutes);
    const existing = previous ? shifts.get(previous) : undefined;
    const a = distance(candidate),
      b = existing ? distance(existing) : null;
    if (!b || a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])) references.set(minutes, id);
  }
  return { ...person, shiftIds: [...new Set([...references.values(), ...person.shiftIds])] };
}

/** Existing reduced WORK clocks are conditional on working that date, never attendance locks. */
export function savedReducedClocks(input: EscalaInput): Map<string, Record<string, string>> {
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const history = workbookHistoryDates(input);
  const people = new Map(
    input.employees.flatMap(person => {
      const minutes = isEscalaPlanningParticipant(person) ? reducedClockMinutes(person, shifts) : undefined;
      return minutes === undefined ? [] : [[person.id, { person, minutes }] as const];
    }),
  );
  const clocks = new Map<string, Record<string, string>>();
  for (const day of input.assignments) {
    const reduced = people.get(day.employeeId);
    const shift = day.shiftId && shifts.get(day.shiftId);
    if (
      !reduced ||
      day.kind !== "WORK" ||
      !shift ||
      !reduced.person.shiftIds.includes(shift.id) ||
      day.locked ||
      history.has(day.date) ||
      day.date < reduced.person.activeFrom ||
      (reduced.person.activeUntil && day.date > reduced.person.activeUntil) ||
      manualShiftAt(reduced.person, day.date) ||
      (input.generationMode !== "HOURS_ONLY" && paidMinutes(shift) !== reduced.minutes)
    )
      continue;
    const byDate = clocks.get(day.employeeId) ?? {};
    byDate[day.date] = shift.id;
    clocks.set(day.employeeId, byDate);
  }
  return clocks;
}

export function matchesImportedClockAlias(
  person: EscalaEmployee,
  fixedId: string,
  optionId: string | undefined,
  shifts: ReadonlyMap<string, EscalaShift>,
): boolean {
  if (!optionId || !person.shiftIds.includes(optionId)) return false;
  const official = shifts.get(fixedId),
    option = shifts.get(optionId);
  return Boolean(official && option && preparedShiftSignature(official) === preparedShiftSignature(option));
}

/** Independently reject free-day clock substitutions even if the transport returns a valid-shaped result. */
export function matchesRestOnlyReferences(
  input: EscalaInput,
  assignments: EscalaInput["assignments"],
  protectedDays?: ReadonlySet<string>,
  officialFpre136EmployeeIds?: readonly string[],
): boolean {
  if (!preservesWorkbookHistory(input, assignments)) return false;
  const history = workbookHistoryDates(input);
  if (manualAssignmentIssues({ ...input, assignments }, input.assignments).length) return false;
  const fixedReference = (person: EscalaEmployee) =>
    person.fixedImportedShiftId && person.shiftIds.includes(person.fixedImportedShiftId) ? person.fixedImportedShiftId : undefined;
  const savedClocks = savedReducedClocks(input);
  if (input.generationMode !== "REST_ONLY" && !savedClocks.size && !input.employees.some(fixedReference)) return true;
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const imported = fpre136ClockPolicy(input, officialFpre136EmployeeIds).matchingEmployeeIds;
  const employees = new Map(input.employees.map(person => [person.id, person]));
  const locked = new Map(
    input.assignments
      .filter(day => day.kind === "WORK" && (day.locked || protectedDays?.has(assignmentKey(day))))
      .map(day => [JSON.stringify([day.employeeId, day.date]), day.shiftId]),
  );
  const references = new Map(
    input.employees.map(person => {
      const byDuration = new Map<number, string>();
      const fixed = fixedReference(person);
      for (const id of fixed ? [fixed] : person.shiftIds) {
        const shift = shifts.get(id);
        if (shift && (!exceedsShiftWorkBlock(shift) || isPreservedImportedPartialClock(person, shift, shift)) && !byDuration.has(paidMinutes(shift)))
          byDuration.set(paidMinutes(shift), id);
      }
      return [person.id, byDuration];
    }),
  );
  return assignments.every(day => {
    if (day.kind !== "WORK" || history.has(day.date)) return true;
    const person = employees.get(day.employeeId);
    if (person?.planningEnabled === false) return true;
    const selected = person && manualShiftAt(person, day.date);
    if (selected) return day.shiftId === selected;
    const savedClock = savedClocks.get(day.employeeId)?.[day.date];
    if (savedClock) return day.shiftId === savedClock;
    if (person && input.generationMode !== "REST_ONLY" && !fixedReference(person)) return true;
    const shift = shifts.get(day.shiftId ?? "");
    const official = person && imported.has(person.id) ? fixedReference(person) : undefined;
    return Boolean(
      shift &&
        (locked.get(JSON.stringify([day.employeeId, day.date])) === day.shiftId ||
          references.get(day.employeeId)?.get(paidMinutes(shift)) === day.shiftId ||
          (official && person && matchesImportedClockAlias(person, official, day.shiftId, shifts))),
    );
  });
}
