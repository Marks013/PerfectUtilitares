import { closedHolidayDates, holidayCalendarFor } from "./calendar";
import { addDays, dayOfWeek, workbookHistoryDates } from "./dates";
import { isEscalaPlanningParticipant } from "./eligibility";
import { EscalaError } from "./errors";
import type { EscalaAssignment, EscalaInput } from "./types";

export const manualHolidayRestMessage = "Não é possível criar ou mover uma folga manualmente para um feriado.";

export function holidayRestDates(input: EscalaInput): Set<string> {
  const dates = new Set(input.policy.holidayDates);
  if (input.policy.calendarMode === "LOCAL") {
    for (const holiday of holidayCalendarFor(input).holidays) dates.add(holiday.date);
  }
  return dates;
}

export function decemberHolidayRestDates(input: EscalaInput): Set<string> {
  const holidays = holidayRestDates(input);
  if (input.policy.calendarMode === "LOCAL") {
    for (const holiday of holidayCalendarFor({ ...input, startDate: addDays(input.startDate, -1), endDate: addDays(input.endDate, 1) }).holidays) {
      holidays.add(holiday.date);
    }
  }
  for (const year of [input.startDate.slice(0, 4), input.endDate.slice(0, 4)]) {
    holidays.add(`${year}-12-25`);
    holidays.add(`${Number(year) + 1}-01-01`);
  }
  const blocked = new Set<string>();
  for (const holiday of holidays) for (const delta of [-1, 1]) {
    const day = addDays(holiday, delta);
    if (day.slice(5, 7) === "12" && day >= input.startDate && day <= input.endDate && !input.policy.closedDates.includes(day)) blocked.add(day);
  }
  return blocked;
}

const restKey = (day: EscalaAssignment) => JSON.stringify([day.employeeId, day.date]);

function someDecemberHolidayRest(
  after: EscalaInput, ignore: (day: EscalaAssignment) => boolean, operationalOnly = false,
): boolean {
  const dates = decemberHolidayRestDates(after);
  if (!dates.size) return false;
  const people = new Map(after.employees.map(person => [person.id, person]));
  const paid = closedHolidayDates(after);
  return after.assignments.some(day => {
    if (day.kind !== "OFF" || !dates.has(day.date) || ignore(day)) return false;
    const person = people.get(day.employeeId), weekday = dayOfWeek(day.date);
    if (operationalOnly && person && !isEscalaPlanningParticipant(person)) return false;
    return !person?.fixedOffDays.includes(weekday)
      && !(weekday === 5 && person?.offPattern === "CONSECUTIVE" && paid.has(addDays(day.date, 1)));
  });
}

export function introducesDecemberHolidayRest(before: EscalaInput | undefined, after: EscalaInput): boolean {
  const existing = new Set(before?.assignments.filter(day => day.kind === "OFF").map(restKey));
  return someDecemberHolidayRest(after, day => existing.has(restKey(day)));
}

/** A recalculation cannot keep an old mutable OFF just because it was in the saved draft. */
export function hasBlockingDecemberHolidayRest(reference: EscalaInput, candidate: EscalaInput, preserveImplicitLocks = false): boolean {
  const workbookHistory = workbookHistoryDates(reference);
  const protectedRest = new Set(reference.assignments.filter(day => day.kind === "OFF" && (
    workbookHistory.has(day.date) || reference.generationMode === "HOURS_ONLY" || day.locked || day.monthlyCarry
    || (preserveImplicitLocks && day.locked === undefined)
  )).map(restKey));
  return someDecemberHolidayRest(candidate, day => protectedRest.has(restKey(day)), true);
}

export const decemberHolidayRestConflictMessage = "Não foi validada uma proposta que redistribua as folgas variáveis na véspera ou após os feriados de dezembro mantendo as demais regras. A grade salva foi preservada.";
export const decemberHolidayRestConflict = () => new EscalaError(422, "ESCALA_DECEMBER_HOLIDAY_REST_CONFLICT", decemberHolidayRestConflictMessage);

/** Compare kinds, not edit intent supplied by a client. An existing OFF survives a calendar update. */
export function assertNoNewManualHolidayRest(previous: EscalaInput | undefined, next: EscalaInput): void {
  const holidays = holidayRestDates(next);
  if (previous) for (const date of holidayRestDates(previous)) holidays.add(date);
  const paid = closedHolidayDates(next);
  const existing = new Set(previous?.assignments.filter(day => day.kind === "OFF")
    .map(day => JSON.stringify([day.employeeId, day.date])));
  const added = next.assignments.find(day => day.kind === "OFF" && holidays.has(day.date)
    && !(next.policy.planningProfile === "FIXED_WEEKEND_ENTRY_ONLY" && dayOfWeek(day.date) >= 5 && !paid.has(day.date))
    && !existing.has(JSON.stringify([day.employeeId, day.date])));
  if (added) throw new EscalaError(422, "ESCALA_MANUAL_HOLIDAY_REST", manualHolidayRestMessage);
  if (introducesDecemberHolidayRest(previous, next)) {
    throw new EscalaError(422, "ESCALA_DECEMBER_HOLIDAY_REST", "Em dezembro, não é possível criar ou mover uma folga variável para a véspera ou o dia seguinte de um feriado.");
  }
}
