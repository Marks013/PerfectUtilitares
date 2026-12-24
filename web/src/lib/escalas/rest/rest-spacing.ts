import { assignmentKey } from "../roster/assignment-key";
import { addDays, dayOfWeek, weekStart } from "../dates";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "../types";
import { decemberWorkbookRotationStart } from "../validation/labor-rules";

/** Operational planning quality, not an assertion about legal rest entitlements. */
export function regularRestQuality(
  input: EscalaInput,
  person: EscalaEmployee,
  current: readonly EscalaAssignment[] = input.assignments.filter(record => record.employeeId === person.id),
  protectedDays?: ReadonlySet<string>,
) {
  const longWindows: string[] = [],
    boundaryTriples: string[] = [];
  if (person.planningEnabled === false || person.offMode !== "VARIABLE") return { adjacentPairs: 0, longWindows, boundaryTriples };
  const rotationStart = decemberWorkbookRotationStart(input);
  const records = new Map(
    [...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? []), ...current]
      .filter(record => !rotationStart || record.date >= rotationStart)
      .map(record => [record.date, record]),
  );
  const closed = new Set(input.policy.closedDates);
  const approvedRests = new Set(
    [...current, ...(person.planningHistory ?? []), ...(person.planningFuture ?? [])]
      .filter(record => record.kind === "HOLIDAY" && record.holidayRestApproved)
      .map(record => record.date),
  );
  const regularRest = (day: string) => {
    const record = records.get(day);
    return record?.kind === "OFF" || (record?.kind === "HOLIDAY" && approvedRests.has(day));
  };
  const mutable = (day: string) => {
    const record = records.get(day);
    return Boolean(
      record &&
        day >= input.startDate &&
        day <= input.endDate &&
        day >= person.activeFrom &&
        (!person.activeUntil || day <= person.activeUntil) &&
        !(protectedDays?.has(assignmentKey(record)) ?? record.locked) &&
        record.kind !== "ABSENCE" &&
        record.kind !== "HOLIDAY" &&
        !closed.has(day) &&
        !person.fixedOffDays.includes(dayOfWeek(day)),
    );
  };
  let adjacentPairs = 0;
  for (const day of records.keys()) {
    if (!regularRest(day)) continue;
    const next = addDays(day, 1),
      last = addDays(day, 2);
    if (!regularRest(next)) continue;
    if (person.offPattern === "ANY" && [day, next].some(mutable)) adjacentPairs++;
    if (!regularRest(last)) continue;
    const preceding = addDays(day, -1),
      following = addDays(last, 1);
    const extended = [preceding, following].filter(regularRest);
    // A protected triple can still form an invalid longer run with a mutable neighbor.
    if (![day, next, last, ...extended].some(mutable)) continue;
    if (!extended.length && weekStart(day, input) !== weekStart(last, input)) boundaryTriples.push(day);
    else longWindows.push(day);
  }
  return { adjacentPairs, longWindows: longWindows.sort(), boundaryTriples: boundaryTriples.sort() };
}
