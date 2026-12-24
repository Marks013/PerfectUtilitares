import { currentLeadership } from "./leadership";
import type { EscalaEmployee, EscalaInput } from "../types";

const weights = { LOW: 1, NORMAL: 2, HIGH: 3 };

/** Explicit sector settings override branch settings; absence never implies a peak. */
export function movementLevel(input: EscalaInput, sector: string, date: string) {
  const matches = (input.movementPriorities ?? []).filter(
    priority => priority.startDate <= date && date <= priority.endDate && (!priority.sector || priority.sector === sector),
  );
  const specific = matches.filter(priority => priority.sector === sector);
  return (specific.length ? specific : matches).reduce<"LOW" | "NORMAL" | "HIGH" | undefined>(
    (level, priority) => (!level || weights[priority.level] > weights[level] ? priority.level : level),
    undefined,
  );
}

/** A local presence exchange must not remove the last responsible leader on a declared peak day. */
export function keepsPriorityLeader(input: EscalaInput, person: EscalaEmployee, sourceDate: string): boolean {
  const responsibility = currentLeadership(person);
  const critical =
    responsibility && responsibility.role !== "NONE" ? responsibility.sectors.filter(sector => movementLevel(input, sector, sourceDate) === "HIGH") : [];
  return critical.every(sector =>
    input.employees.some(
      peer =>
        peer.id !== person.id &&
        peer.planningEnabled !== false &&
        currentLeadership(peer)?.role !== "NONE" &&
        currentLeadership(peer)?.sectors.includes(sector) &&
        input.assignments.some(record => record.employeeId === peer.id && record.date === sourceDate && (record.kind === "DUTY" || record.kind === "WORK")),
    ),
  );
}

/**
 * A movement priority names a sector of the team or of the coverage. When the last person or demand of that
 * sector leaves (removal, dismissal, sector change in the base), the priority has nothing left to apply to and
 * the schema would refuse the whole draft. Estimated demands do not count: they are recomputed from the team and
 * disappear with the last person of the sector. Priorities for the branch as a whole (no sector) are never touched.
 */
export function withoutOrphanMovementPriorities(input: Pick<EscalaInput, "employees" | "demands" | "movementPriorities">): EscalaInput["movementPriorities"] {
  const priorities = input.movementPriorities;
  if (!priorities?.length) return priorities;
  const sectors = new Set([...input.employees.map(person => person.sector), ...input.demands.filter(demand => !demand.estimated).map(demand => demand.sector)]);
  const kept = priorities.filter(priority => priority.sector === undefined || sectors.has(priority.sector));
  return kept.length === priorities.length ? priorities : kept.length ? kept : undefined;
}
