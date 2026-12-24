import { approvedShiftIdsForEmployee, type EscalaApprovedPolicySnapshot } from "../policy/approved-policy";
import { EscalaError } from "../errors";
import type { EscalaWorkforceSnapshot } from "./global-workforce-domain";
import { confirmedBranchWorkforceMarkings, validateBranchWorkforceShift } from "./global-workforce-shift-rules";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { manualCatalogShift } from "../shift-catalog/manual-override";
import type { EscalaEmployee, EscalaInput, EscalaShift } from "../types";

const signature = (shift: EscalaShift | undefined) => shift && stableEscalaJson(shift.segments);

function isConfirmedBranchClock(source: EscalaEmployee | undefined, shift: EscalaShift | undefined, chosen: string, input: EscalaInput) {
  if (!shift || signature(shift) !== chosen) return false;
  const markings = confirmedBranchWorkforceMarkings(source, shift, input.branchCode);
  if (!markings) return false;
  try {
    const exact = manualCatalogShift({ shiftId: shift.id, markings, catalogCode: null, effectiveFrom: input.startDate, effectiveUntil: input.endDate });
    if (signature(exact) !== chosen) return false;
    validateBranchWorkforceShift(shift, input.endDate);
    return true;
  } catch (error) {
    if (error instanceof EscalaError) return false;
    throw error;
  }
}

/** The only new clock accepted outside the approval is the selected, validated default from this branch's stored workforce. */
export function assertApprovedWorkforceClocks(
  prior: EscalaInput,
  next: EscalaInput,
  approval: EscalaApprovedPolicySnapshot,
  storedWorkforce?: EscalaWorkforceSnapshot,
) {
  const previous = new Map(prior.employees.map(person => [person.registration, person]));
  const priorShifts = new Map(prior.shifts.map(shift => [shift.id, shift]));
  const nextShifts = new Map(next.shifts.map(shift => [shift.id, shift]));
  const approvedClocks = new Map(approval.seed.shifts.map(shift => [shift.id, signature(shift)]));
  const branch = prior.branchCode === next.branchCode && approval.configuration.branchCode === next.branchCode ? next.branchCode : undefined;
  const branchPeople = new Map(
    storedWorkforce?.people.filter(item => item.branchCode === branch).map(item => [item.employee.registration, item.employee]) ?? [],
  );
  const branchShifts = new Map(storedWorkforce?.catalogs.find(item => item.branchCode === branch)?.shifts.map(shift => [shift.id, shift]) ?? []);
  for (const person of next.employees) {
    if (!person.fixedImportedShiftId) continue;
    const chosen = signature(nextShifts.get(person.fixedImportedShiftId));
    const old = previous.get(person.registration);
    const oldFixed = old?.fixedImportedShiftId;
    if (chosen && oldFixed && chosen === signature(priorShifts.get(oldFixed))) continue;
    const approved = approvedShiftIdsForEmployee(approval, old ?? person);
    if (chosen && [...approved].some(id => approvedClocks.get(id) === chosen)) continue;
    const source = branchPeople.get(person.registration);
    const branchShift = source?.fixedImportedShiftId ? branchShifts.get(source.fixedImportedShiftId) : undefined;
    if (chosen && isConfirmedBranchClock(source, branchShift, chosen, next)) continue;
    throw new EscalaError(
      409,
      "ESCALA_WORKFORCE_SHIFT_APPROVAL_REQUIRED",
      "O horário padrão da base não pertence à configuração aprovada deste período. Peça ao administrador para revisar a aprovação. O rascunho foi preservado.",
    );
  }
}
