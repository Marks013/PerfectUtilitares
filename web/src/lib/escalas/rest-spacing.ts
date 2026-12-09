import { addDays, dayOfWeek, weekStart } from "./dates";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "./types";
import { assignmentKey } from "./manual-absence";
import { decemberWorkbookRotationStart } from "./labor-rules";

/** Operational planning quality, not an assertion about legal rest entitlements. */
export function regularRestQuality(input: EscalaInput, person: EscalaEmployee,
  current: readonly EscalaAssignment[] = input.assignments.filter(record => record.employeeId === person.id),
  protectedDays?: ReadonlySet<string>) {
  const longWindows: string[] = [], boundaryTriples: string[] = [];
  if (person.planningEnabled === false || person.offMode !== "VARIABLE") return { adjacentPairs: 0, longWindows, boundaryTriples };
  const rotationStart = decemberWorkbookRotationStart(input);
  const records = new Map([...(person.planningHistory ?? []), ...person.history, ...current, ...(person.planningFuture ?? [])]
    .filter(record => !rotationStart || record.date >= rotationStart).map(record => [record.date, record]));
  const closed = new Set(input.policy.closedDates);
  const mutable = (day: string) => {
    const record = records.get(day);
    return Boolean(record && day >= input.startDate && day <= input.endDate && day >= person.activeFrom
      && (!person.activeUntil || day <= person.activeUntil) && !(protectedDays?.has(assignmentKey(record)) ?? record.locked)
      && record.kind !== "ABSENCE" && record.kind !== "HOLIDAY" && !closed.has(day)
      && !person.fixedOffDays.includes(dayOfWeek(day)));
  };
  let adjacentPairs = 0;
  for (const [day, record] of records) {
    if (record.kind !== "OFF") continue;
    const next = addDays(day, 1), last = addDays(day, 2);
    if (records.get(next)?.kind !== "OFF") continue;
    if (person.offPattern === "ANY" && [day, next].some(mutable)) adjacentPairs++;
    if (records.get(last)?.kind !== "OFF") continue;
    const preceding = addDays(day, -1), following = addDays(last, 1);
    const extended = [preceding, following].filter(date => records.get(date)?.kind === "OFF");
    // A protected triple can still form an invalid longer run with a mutable neighbor.
    if (![day, next, last, ...extended].some(mutable)) continue;
    if (!extended.length && weekStart(day, input) !== weekStart(last, input)) boundaryTriples.push(day);
    else longWindows.push(day);
  }
  return { adjacentPairs, longWindows: longWindows.sort(), boundaryTriples: boundaryTriples.sort() };
}
