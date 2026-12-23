import type { EscalaEmployee, EscalaShift } from "../types";

const automatic = (id: string) => /^(?:prep|flex|mixed42)-/.test(id);

/** A single deliberate base reference, distinct from computed monthly alternatives. */
export function workforceClock(person: EscalaEmployee, shifts: ReadonlyMap<string, EscalaShift>): EscalaShift | undefined {
  const id = person.originalShiftIds?.length === 1 ? person.originalShiftIds[0] : undefined;
  if (!id || automatic(id)) return undefined;
  const fixed = person.fixedImportedShiftId;
  const base = person.manualShiftBaseIds ?? person.shiftIds;
  if (fixed === id && base.includes(id)) return shifts.get(id);
  // Applying a proposal can replace the operational clock with its adapted
  // form. The original remains the anchor only for an all-generated domain.
  // A legacy mixed draft can also record a single original ID, with no fixed
  // reference and no import. Its normal restoration path must stay unchanged.
  const explicitBasis = Boolean(fixed || person.sourceSchedule || id.startsWith("global-clock-"));
  if (explicitBasis && (!fixed || fixed === id || automatic(fixed)) && base.length > 0 && base.every(automatic)) return shifts.get(id);
  return undefined;
}
