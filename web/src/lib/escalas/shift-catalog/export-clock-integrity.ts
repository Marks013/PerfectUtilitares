import type { EscalaEmployee } from "../types";
import { dayOfWeek } from "../dates";
import type { TurnoClockMarks } from "./contracts";
import type { TurnoPayrollComparison } from "./flow-contracts";
import { markingKey, readTurnoClockMarks } from "./domain";

/** Marks as the payroll report writes them: "08:00-12:00 / 14:00-18:24". */
export function readImportedClockMarks(value: string): TurnoClockMarks | null {
  const periods = value.trim().split(/\s*\/\s*/);
  if (periods.length === 1) periods.push("00:00-00:00");
  if (periods.length !== 2) return null;
  const marks = periods
    .join(" ")
    .replace(/\s*-\s*/g, " ")
    .split(/\s+/);
  return readTurnoClockMarks((marks[0] === "00:00" && marks[1] === "00:00" ? [...marks.slice(2), "00:00", "00:00"] : marks).join(" "));
}

function workedDayTypes(dates: readonly string[]) {
  // With no saved WORK, the export reference is the regular clock.
  let weekday = dates.length === 0,
    saturday = false;
  for (const date of dates) {
    if (dayOfWeek(date) === 5) saturday = true;
    else weekday = true;
    if (weekday && saturday) break;
  }
  return { weekday, saturday };
}

/** Compare the selected shift with the imported payroll reference, not with OFF/FE cells
 * or with another proposed shift. */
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
