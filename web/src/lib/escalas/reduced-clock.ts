import { shortFpre136Minutes } from "./eligibility";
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
  return clocks.length === ids.length && minutes > 0 && minutes <= 360 && clocks.every(value => value === minutes)
    ? minutes : undefined;
}
