import { approvedShiftIdsForEmployee, type EscalaApprovedPolicySnapshot } from "./approved-policy";
import { EscalaError } from "./errors";
import { stableEscalaJson } from "./operational-input-policy";
import type { EscalaInput, EscalaShift } from "./types";

const signature = (shift: EscalaShift | undefined) => shift && stableEscalaJson(shift.segments);

/** Updating the team's default never expands the clock approved for a particular period. */
export function assertApprovedWorkforceClocks(prior: EscalaInput, next: EscalaInput, approval: EscalaApprovedPolicySnapshot) {
  const previous = new Map(prior.employees.map(person => [person.registration, person]));
  const priorShifts = new Map(prior.shifts.map(shift => [shift.id, shift]));
  const nextShifts = new Map(next.shifts.map(shift => [shift.id, shift]));
  const approvedClocks = new Map(approval.seed.shifts.map(shift => [shift.id, signature(shift)]));
  for (const person of next.employees) {
    if (!person.fixedImportedShiftId) continue;
    const chosen = signature(nextShifts.get(person.fixedImportedShiftId));
    const old = previous.get(person.registration);
    const oldFixed = old?.fixedImportedShiftId;
    if (chosen && oldFixed && chosen === signature(priorShifts.get(oldFixed))) continue;
    const approved = approvedShiftIdsForEmployee(approval, old ?? person);
    if (!chosen || ![...approved].some(id => approvedClocks.get(id) === chosen)) {
      throw new EscalaError(409, "ESCALA_WORKFORCE_SHIFT_APPROVAL_REQUIRED",
        "O horário padrão da base não pertence à configuração aprovada deste período. Peça ao administrador para revisar a aprovação. O rascunho foi preservado.");
    }
  }
}
