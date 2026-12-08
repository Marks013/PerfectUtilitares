import { shortFpre136Minutes } from "./eligibility";
import { clockMinutes, MAX_TURNO_WORK_BLOCK_MINUTES } from "./shift-catalog/domain";
import type { EscalaEmployee, EscalaShift } from "./types";
import { workforceClock } from "./workforce-clock";

export function paidMinutes(shift: EscalaShift): number {
  return shift.segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);
}

/** The calculation already resolved a reduced clock. This does not infer missing attendance. */
export function hasPreparedReducedClock(person: EscalaEmployee): boolean {
  return person.simulationDailyMinutes !== undefined && person.simulationDailyMinutes > 0
    && person.simulationDailyMinutes <= 360 && person.scheduleMode !== "MISSING" && person.scheduleMode !== "UNTIMED";
}

/** A recorded partial clock is not an exception for a new catalog entry or another person's shift. */
export function isPreservedImportedPartialClock(person: EscalaEmployee | undefined, shift: EscalaShift,
  fixedClock: EscalaShift | undefined, date?: string): boolean {
  if (!person || !hasPreparedReducedClock(person) || !fixedClock || fixedClock.id !== person.fixedImportedShiftId
    || !person.shiftIds.includes(fixedClock.id) || person.sourceSchedule?.report !== "FPRE136") return false;
  const duration = person.simulationDailyMinutes ?? 0;
  if (duration <= MAX_TURNO_WORK_BLOCK_MINUTES) return false;
  const match = /^(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})(?:\s*\/\s*(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2}))?$/.exec(person.sourceSchedule.weekday.trim());
  if (!match) return false;
  const active = [[match[1], match[2]], ...(match[3] ? [[match[3], match[4]]] : [])]
    .filter(([start, end]) => start !== "00:00" || end !== "00:00");
  if (active.length !== 1) return false;
  const start = clockMinutes(active[0][0]), end = clockMinutes(active[0][1]);
  if (start === null || end === null || end - start !== duration) return false;
  const matches = (clock: EscalaShift) => clock.segments.length === 1 && clock.segments[0].kind === "WORK"
    && clock.segments[0].start === start && clock.segments[0].end === end;
  return matches(fixedClock) && matches(shift) && (shift.id === fixedClock.id || Boolean(date
    && person.manualShiftByDate?.[date] === shift.id));
}

/** Recognize a reduced weekday clock from recorded marks, without changing the weekly contract. */
export function reducedClockMinutes(person: EscalaEmployee, shifts: ReadonlyMap<string, EscalaShift>): number | undefined {
  if (person.scheduleMode === "MISSING" || person.scheduleMode === "UNTIMED") return undefined;
  const imported = shortFpre136Minutes(person);
  if (imported !== undefined) return imported;
  const base = person.manualShiftBaseIds ?? person.shiftIds;
  const confirmed = workforceClock(person, shifts);
  if (confirmed) {
    const minutes = paidMinutes(confirmed);
    return minutes > 0 && minutes <= 360 ? minutes : undefined;
  }
  const ids = base.length ? base : (person.manualShiftOverrides ?? []).map(choice => choice.shiftId);
  const clocks = ids.flatMap(id => {
    const shift = shifts.get(id);
    return shift ? [paidMinutes(shift)] : [];
  });
  const minutes = clocks[0];
  if (clocks.length === ids.length && minutes > 0 && minutes <= 360 && clocks.every(value => value === minutes)) return minutes;
  // A previously prepared duration with a matching base clock is evidence even
  // in a legacy mixed list. Do not let it override a newer official reference.
  const prepared = person.simulationDailyMinutes;
  const fixed = person.fixedImportedShiftId && shifts.get(person.fixedImportedShiftId);
  if (!person.sourceSchedule && hasPreparedReducedClock(person) && prepared !== undefined
    && clocks.includes(prepared) && (!fixed || paidMinutes(fixed) === prepared)) return prepared;
  return undefined;
}
