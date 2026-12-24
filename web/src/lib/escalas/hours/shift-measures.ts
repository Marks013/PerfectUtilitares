import type { EscalaShift } from "../types";

export function preparedShiftSignature(shift: EscalaShift): string {
  // PostgreSQL JSONB may reorder object keys without changing the shift.
  return JSON.stringify(shift.segments.map(({ start, end, kind }) => ({ start, end, kind })));
}

/** Civil work only: unpaid meals and paid pauses do not create night attendance. */
export function civilNightWorkMinutes(shift: EscalaShift): number {
  return shift.segments.reduce((sum, segment) => {
    if (segment.kind !== "WORK") return sum;
    let night = 0;
    for (let day = Math.floor(segment.start / 1440); day <= Math.floor((segment.end - 1) / 1440); day++) {
      const midnight = day * 1440;
      night += Math.max(0, Math.min(segment.end, midnight + 300) - Math.max(segment.start, midnight));
      night += Math.max(0, Math.min(segment.end, midnight + 1440) - Math.max(segment.start, midnight + 1320));
    }
    return sum + night;
  }, 0);
}
