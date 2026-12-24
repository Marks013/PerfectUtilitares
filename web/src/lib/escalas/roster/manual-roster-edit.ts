import { dayOfWeek, isDate, operationalDates } from "../dates";
import { EscalaError } from "../errors";
import { holidayRestDates } from "../holidays/holiday-rest";
import type { EscalaAssignment, EscalaInput } from "../types";

export const manualRosterKey = ({ employeeId, date }: Pick<EscalaAssignment, "employeeId" | "date">) => `${employeeId}\0${date}`;

function isWorkOrRestMark(kind: EscalaAssignment["kind"]) {
  return kind === "WORK" || kind === "DUTY" || kind === "OFF";
}

export function manualCalendarProtection(input: EscalaInput) {
  return new Set([...holidayRestDates(input), ...input.policy.closedDates]);
}

/** A reference may begin on a regular closed Sunday; the saved rest cannot change. */
export function canStartShiftOnClosedSunday(input: EscalaInput, employeeId: string, date: string, holidays = holidayRestDates(input)) {
  return (
    input.policy.closedDates.includes(date) &&
    !holidays.has(date) &&
    isDate(date) &&
    dayOfWeek(date) === 6 &&
    input.assignments.some(day => day.employeeId === employeeId && day.date === date && day.kind === "OFF")
  );
}

export function assertManualWorkProtection(previous: EscalaAssignment | undefined, next: EscalaAssignment) {
  if (previous?.locked !== true && next.locked === true && (next.kind === "WORK" || next.kind === "DUTY")) {
    throw new EscalaError(
      409,
      "ESCALA_MANUAL_WORK_PROTECTION",
      "Só é possível ativar a proteção para folgas nas próximas gerações. Marque o trabalho sem proteção.",
    );
  }
}

/** A manual edit may change a cell while keeping its protection for future proposals. */
export function draftManualRosterEdits(before: EscalaInput, after: EscalaInput) {
  const visible = new Set(operationalDates(before));
  const closed = manualCalendarProtection(before);
  const previous = new Map(before.assignments.map(day => [manualRosterKey(day), day]));
  const next = new Map(after.assignments.map(day => [manualRosterKey(day), day]));
  const edits = new Set<string>();
  for (const key of new Set([...previous.keys(), ...next.keys()])) {
    const old = previous.get(key),
      day = next.get(key);
    if (day) assertManualWorkProtection(old, day);
    if (old?.kind === day?.kind && old?.shiftId === day?.shiftId) continue;
    const date = day?.date ?? old?.date;
    if (!date) continue;
    if (old?.kind === "HOLIDAY" || closed.has(date)) {
      throw new EscalaError(409, "ESCALA_MANUAL_HOLIDAY", "As marcações de feriados e fechamentos são protegidas neste rascunho.");
    }
    if (
      !old ||
      !day ||
      !visible.has(date) ||
      !isWorkOrRestMark(old.kind) ||
      !isWorkOrRestMark(day.kind) ||
      old.locked !== day.locked ||
      old.absenceSource !== day.absenceSource
    )
      continue;
    edits.add(key);
  }
  return edits;
}
