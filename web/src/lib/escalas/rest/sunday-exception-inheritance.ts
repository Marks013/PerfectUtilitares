import { isEscalaPlanningParticipant } from "../roster/eligibility";
import type { EscalaInput } from "../types";

/**
 * The individual "two consecutive Sundays" exception is granted by an administrator to one person.
 * The next monthly draft keeps it for the same registration while the source month is published and
 * the person is still an active planning participant in both. The administrator revokes it by turning
 * it off in any later draft; a third consecutive Sunday stays blocked by the rotation rule itself.
 * Conservative on purpose: unpublished sources and people absent from the source never inherit.
 */
export function inheritSundayExceptions(target: EscalaInput, source: EscalaInput, sourceStatus: "DRAFT" | "PUBLISHED" | undefined): EscalaInput {
  if (sourceStatus !== "PUBLISHED" || target.branchCode !== source.branchCode) return target;
  const stillActive = (person: EscalaInput["employees"][number], input: EscalaInput) =>
    isEscalaPlanningParticipant(person) && (!person.activeUntil || person.activeUntil >= input.startDate);
  const granted = new Set(
    source.employees.filter(person => person.allowTwoConsecutiveSundays === true && stillActive(person, source)).map(person => person.registration.trim()),
  );
  if (!granted.size) return target;
  let changed = false;
  const employees = target.employees.map(person => {
    if (person.allowTwoConsecutiveSundays !== undefined || !stillActive(person, target) || !granted.has(person.registration.trim())) return person;
    changed = true;
    return { ...person, allowTwoConsecutiveSundays: true };
  });
  return changed ? { ...target, employees } : target;
}
