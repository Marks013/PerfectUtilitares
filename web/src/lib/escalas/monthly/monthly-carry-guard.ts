import { assignmentKey } from "../roster/assignment-key";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { dayOfWeek, workbookHistoryDates } from "../dates";
import { EscalaError } from "../errors";
import { SUPERMARKET_CCT } from "../validation/labor-rules";
import { isMonthlyPlanningPeriod, isDecember2026Cutover } from "../calendar/planning-calendar";
import { usesFixedWeekendProfile } from "../rest/rest-configuration";
import type { EscalaInput, EscalaAssignment } from "../types";

const geometry = (shift: EscalaInput["shifts"][number]) => JSON.stringify(shift.segments.map(({ start, end, kind }) => [start, end, kind]));

/** Flags are written by creation, never trusted from a manual request. Changed days become ordinary edits. */
export function retainMonthlyCarry(previous: EscalaInput | undefined, next: EscalaInput): EscalaInput {
  const old = new Map(previous?.assignments.filter(day => day.monthlyCarry).map(day => [assignmentKey(day), day]));
  if (!old.size && !next.assignments.some(day => day.monthlyCarry || day.carriedHolidayRest)) return next;
  const beforeShifts = new Map(previous?.shifts.map(shift => [shift.id, geometry(shift)]));
  const afterShifts = new Map(next.shifts.map(shift => [shift.id, geometry(shift)]));
  const restRule = (person: EscalaInput["employees"][number]) =>
    JSON.stringify([person.offMode, person.fixedOffDays, person.fixedRestSlots, person.offPattern]);
  const oldRosterRules = new Map(previous?.employees.map(person => [person.id, restRule(person)]));
  const revised = new Set(next.employees.filter(person => oldRosterRules.get(person.id) !== restRule(person)).map(person => person.id));
  return {
    ...next,
    assignments: next.assignments.map((day): EscalaAssignment => {
      const { monthlyCarry: _monthly, carriedHolidayRest: _holiday, ...rest } = day;
      const prior = old.get(assignmentKey(day));
      if (
        prior?.kind !== day.kind ||
        prior.shiftId !== day.shiftId ||
        (day.locked === false && revised.has(day.employeeId)) ||
        (day.kind === "WORK" && beforeShifts.get(day.shiftId ?? "") !== afterShifts.get(day.shiftId ?? ""))
      )
        return rest;
      return { ...rest, monthlyCarry: true, ...(prior.carriedHolidayRest ? { carriedHolidayRest: true } : {}) };
    }),
  };
}

export function usesSoftMonthlyCarry(input: EscalaInput): boolean {
  return isMonthlyPlanningPeriod(input) && !isDecember2026Cutover(input) && input.generationMode !== "HOURS_ONLY";
}

/** Only persisted, permitted coincidences are promises, not ordinary learned rests. */
export function inheritedOpenHolidayRestKeys(input: EscalaInput): Set<string> {
  const carried = input.assignments.filter(day => day.kind === "OFF" && day.monthlyCarry && day.carriedHolidayRest);
  if (!carried.length) return new Set();
  const calendar = applyLocalHolidayCalendar(input);
  const holidays = new Set(calendar.policy.holidayDates),
    closed = new Set(calendar.policy.closedDates);
  const historical = workbookHistoryDates(calendar);
  const permitsRest = calendar.policy.holidayRestAllowed && calendar.policy.normativeProfile !== SUPERMARKET_CCT;
  const saturdaySlots = new Set(calendar.employees.filter(person => person.fixedOffDays.includes(5)).map(person => person.id));
  return new Set(
    carried
      .filter(day => {
        if (!holidays.has(day.date) || closed.has(day.date) || historical.has(day.date)) return false;
        const weekday = dayOfWeek(day.date);
        if (weekday === 5) return usesFixedWeekendProfile(calendar) || (permitsRest && saturdaySlots.has(day.employeeId));
        return weekday === 6 || permitsRest;
      })
      .map(assignmentKey),
  );
}

export function preservesInheritedOpenHolidayRests(keys: ReadonlySet<string>, assignments: readonly EscalaAssignment[]): boolean {
  if (!keys.size) return true;
  const remaining = new Set(keys);
  for (const day of assignments) {
    if (day.kind === "OFF") remaining.delete(assignmentKey(day));
    if (!remaining.size) return true;
  }
  return false;
}

/** Prepare against the inherited geometry without turning it into a permanent user lock. */
export function prepareWithMonthlyCarry<T extends { input: EscalaInput }>(input: EscalaInput, prepare: (input: EscalaInput) => T): T {
  const soft = usesSoftMonthlyCarry(input);
  const holidayRests = soft ? inheritedOpenHolidayRestKeys(input) : undefined;
  const pinned = new Map(
    input.assignments
      .filter(day => day.monthlyCarry && day.kind !== "HOLIDAY" && (!soft || holidayRests?.has(assignmentKey(day))))
      .map(day => [assignmentKey(day), day]),
  );
  if (!pinned.size) return prepare(input);
  const result = prepare({ ...input, assignments: input.assignments.map(day => (pinned.has(assignmentKey(day)) ? { ...day, locked: true } : day)) });
  const restored = new Set<string>();
  const assignments = result.input.assignments.map(day => {
    const key = assignmentKey(day),
      old = pinned.get(key);
    if (!old || day.kind !== old.kind || day.shiftId !== old.shiftId) return day;
    restored.add(key);
    return old;
  });
  if (restored.size !== pinned.size) {
    // Name the first day that cannot be kept so the person can fix it in the grid instead of searching the month.
    const [employeeId, date] = [...pinned.keys()].find(key => !restored.has(key))?.split("\0") ?? [];
    const person = input.employees.find(candidate => candidate.id === employeeId);
    const where = person && date ? ` Primeiro dia: ${person.name} (matrícula ${person.registration}) em ${date.split("-").reverse().join("/")}.` : "";
    throw new EscalaError(
      422,
      "ESCALA_MONTHLY_CARRY_CONFLICT",
      `As folgas ou horários herdados conflitam com as regras atuais. Ajuste o rascunho antes de gerar; nada foi alterado.${where}`,
    );
  }
  return { ...result, input: { ...result.input, assignments } };
}
