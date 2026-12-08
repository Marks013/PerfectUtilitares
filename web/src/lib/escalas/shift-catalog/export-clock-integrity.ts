import type { EscalaAssignment, EscalaEmployee, EscalaShift } from "../types";
import { dayOfWeek } from "../dates";
import { shortFpre136Minutes } from "../eligibility";
import type { TurnoClockMarks } from "./contracts";
import { fitsTurnoWorkBlockLimit, markingKey, markingsFromShift, readTurnoClockMarks } from "./domain";

/** Undated files cannot represent two clock geometries for a single person. */
export function hasConflictingWorkedClocks(days: readonly EscalaAssignment[], shifts: ReadonlyMap<string, EscalaShift>): boolean {
  const ids = new Set(days.map(day => day.shiftId));
  if (ids.size < 2) return false;
  let first: string | undefined;
  for (const id of ids) {
    const shift = id ? shifts.get(id) : undefined;
    const clock = shift && markingsFromShift(shift);
    if (!clock?.ok) return true;
    const key = markingKey(clock.markings);
    if (first !== undefined && first !== key) return true;
    first = key;
  }
  return false;
}

export function readImportedClockMarks(value: string): TurnoClockMarks | null {
  const periods = value.trim().split(/\s*\/\s*/);
  if (periods.length === 1) periods.push("00:00-00:00");
  if (periods.length !== 2) return null;
  const marks = periods.join(" ").replace(/\s*-\s*/g, " ").split(/\s+/);
  return readTurnoClockMarks((marks[0] === "00:00" && marks[1] === "00:00"
    ? [...marks.slice(2), "00:00", "00:00"] : marks).join(" "));
}

export function matchesImportedClockMarks(person: EscalaEmployee, marks: TurnoClockMarks, workedDates: readonly string[]): boolean {
  const source = person.sourceSchedule;
  if (source?.report !== "FPRE136") return false;
  const key = markingKey(marks);
  const weekday = readImportedClockMarks(source.weekday);
  const matchesWeekday = weekday !== null && markingKey(weekday) === key;
  // A reference without saved WORK is the regular weekday clock, never a Saturday-only clock.
  if (!workedDates.length) return matchesWeekday;
  const saturday = readImportedClockMarks(source.saturday);
  const matchesSaturday = saturday !== null && markingKey(saturday) === key;
  return workedDates.every(date => dayOfWeek(date) === 5 ? matchesSaturday : matchesWeekday);
}

/** Guide a recorded partial journey to its own review; do not create a regular shift by inference. */
export function needsReducedClockReview(person: EscalaEmployee, marks: TurnoClockMarks): boolean {
  if (fitsTurnoWorkBlockLimit(marks) || shortFpre136Minutes(person) === undefined || !person.sourceSchedule) return false;
  const weekday = readImportedClockMarks(person.sourceSchedule.weekday);
  return weekday !== null && markingKey(weekday) === markingKey(marks);
}
