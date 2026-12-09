import type { EscalaAssignment, EscalaEmployee, EscalaShift } from "../types";
import { dayOfWeek } from "../dates";
import { shortFpre136Minutes } from "../eligibility";
import type { TurnoClockMarks } from "./contracts";
import type { TurnoPayrollComparison } from "./flow-contracts";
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

function workedDayTypes(dates: readonly string[]) {
  // With no saved WORK, the export reference is the regular clock.
  let weekday = dates.length === 0, saturday = false;
  for (const date of dates) {
    if (dayOfWeek(date) === 5) saturday = true;
    else weekday = true;
    if (weekday && saturday) break;
  }
  return { weekday, saturday };
}

export function matchesImportedClockMarks(person: EscalaEmployee, marks: TurnoClockMarks, workedDates: readonly string[]): boolean {
  const source = person.sourceSchedule;
  if (source?.report !== "FPRE136") return false;
  const key = markingKey(marks);
  const matches = (value: string) => {
    const imported = readImportedClockMarks(value);
    return imported !== null && markingKey(imported) === key;
  };
  const days = workedDayTypes(workedDates);
  return (!days.weekday || matches(source.weekday)) && (!days.saturday || matches(source.saturday));
}

/** Compare the selected shift with the imported payroll reference, not with OFF/FE cells
 * or with another proposed shift. A finished download is not proof of a payroll update. */
export function importedPayrollComparison(person: EscalaEmployee, workedDates: readonly string[]): TurnoPayrollComparison | undefined {
  const source = person.sourceSchedule;
  if (source?.report !== "FPRE136" || !/^\d{1,10}$/.test(source.code)) return undefined;
  const code = Number(source.code);
  if (code < 1 || code > 2_147_483_647) return undefined;
  const days = workedDayTypes(workedDates);
  // A missing/zero Saturday describes no scheduled work, not a different clock.
  const hasSaturdayClock = days.saturday && !/^(?:00:00-00:00(?:\s*\/\s*00:00-00:00)?)?$/.test(source.saturday.trim());
  const required = new Set<string>();
  if (days.weekday || !hasSaturdayClock) required.add(source.weekday);
  if (hasSaturdayClock) required.add(source.saturday);
  const clocks = new Map<string, TurnoClockMarks>();
  for (const reference of required) {
    const marks = readImportedClockMarks(reference);
    if (!marks) return undefined;
    clocks.set(markingKey(marks), marks);
  }
  return { code: String(code).padStart(4, "0"), clocks: [...clocks].sort(([left], [right]) => left.localeCompare(right)).map(([, marks]) => marks) };
}

/** Guide a recorded partial journey to its own review; do not create a regular shift by inference. */
export function needsReducedClockReview(person: EscalaEmployee, marks: TurnoClockMarks): boolean {
  if (fitsTurnoWorkBlockLimit(marks) || shortFpre136Minutes(person) === undefined || !person.sourceSchedule) return false;
  const weekday = readImportedClockMarks(person.sourceSchedule.weekday);
  return weekday !== null && markingKey(weekday) === markingKey(marks);
}
