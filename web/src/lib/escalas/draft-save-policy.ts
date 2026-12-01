import type { Prisma } from "@/generated/prisma/client";
import type { EscalaActor } from "./access";
import { dateRange } from "./dates";
import { EscalaError } from "./errors";
import { assignmentKey } from "./manual-absence";
import type { AssignedLocalCatalogIntent } from "./shift-catalog/local-options";
import type { EscalaInput, EscalaWorkspace } from "./types";

/** Server-created intent only; no HTTP SAVE command accepts this object or its callback. */
export type AdminImportSaveIntent = {
  removedAbsenceKeys: readonly string[]; invalidatesApproval: boolean;
  verify: (tx: Prisma.TransactionClient, current: EscalaWorkspace & { approvedPolicyVersionId: string | null }, rawInput: EscalaInput) => Promise<void>;
  audit: { purpose: "EMPLOYEES" | "ABSENCES"; fileHash: string; impactHash: string; startDate: string; endDate: string;
    addedPeople: number; removedPeople: number; addedAbsenceDays: number; removedAbsenceDays: number };
};

export async function assertManualCatalogSelections(actor: EscalaActor, input: EscalaInput, previous: EscalaInput | undefined, tx: Prisma.TransactionClient,
  workbook = false, local?: { current: Pick<EscalaWorkspace, "input"> & { approvedPolicyVersionId?: string | null }; intent: AssignedLocalCatalogIntent }) {
  if (local) {
    const { assertLocalCatalogChoice } = await import("./shift-catalog/local-options");
    await assertLocalCatalogChoice(actor, local.current, local.intent, tx);
  }
  const oldPeople = new Map(previous?.employees.map(person => [person.id, person]));
  const changed = input.employees.filter(person => person.manualShiftOverrides?.length
    && JSON.stringify(person.manualShiftOverrides) !== JSON.stringify(oldPeople.get(person.id)?.manualShiftOverrides));
  if (!changed.length) return;
  const checked = new Map<number, readonly string[]>();
  for (const person of changed) for (const choice of person.manualShiftOverrides ?? []) {
    if (choice.catalogCode === null) {
      const old = oldPeople.get(person.id);
      const existing = old?.manualShiftOverrides?.filter(reference => reference.catalogCode === null
        && reference.shiftId === choice.shiftId && reference.markings.join("|") === choice.markings.join("|")
      ) ?? [];
      if (workbook || existing.some(reference => reference.effectiveFrom <= choice.effectiveFrom
        && reference.effectiveUntil >= choice.effectiveUntil)) continue;
      const intent = local?.intent;
      if (intent && person.id === intent.employeeId && choice.shiftId === intent.shiftId
        && choice.markings.join("|") === intent.markings.join("|")
        && dateRange(choice.effectiveFrom, choice.effectiveUntil).every(day => day >= intent.from && day <= intent.until
          || existing.some(reference => day >= reference.effectiveFrom && day <= reference.effectiveUntil))) continue;
      throw new EscalaError(422, "TURNO_CATALOG_REQUIRED", "Importe a planilha para criar um horário local sem código permanente.");
    }
    let markings = checked.get(choice.catalogCode);
    if (!markings) {
      const { getTurnoCatalogEntry } = await import("./shift-catalog/catalog");
      markings = (await getTurnoCatalogEntry(actor, choice.catalogCode, tx)).markings;
      checked.set(choice.catalogCode, markings);
    }
    if (markings.join("|") !== choice.markings.join("|")) throw new EscalaError(422, "TURNO_CATALOG_CHANGED", "As marcações não correspondem ao código no catálogo desta empresa. Atualize a prévia antes de salvar.");
  }
}

export function preserveLockedAssignments(previous: EscalaInput, next: EscalaInput, canUnlock = false) {
  const assignments = new Map(next.assignments.map(item => [assignmentKey(item), item]));
  const previousShifts = new Map(previous.shifts.map(shift => [shift.id, shift]));
  const nextShifts = new Map(next.shifts.map(shift => [shift.id, shift]));
  for (const item of previous.assignments.filter(assignment => assignment.locked)) {
    const proposed = assignments.get(assignmentKey(item));
    const sameAssignment = proposed?.kind === item.kind && proposed.shiftId === item.shiftId && Boolean(proposed.locked) === Boolean(item.locked);
    const explicitUnlock = canUnlock && proposed?.locked === false && proposed.kind === item.kind && proposed.shiftId === item.shiftId;
    if ((!sameAssignment && !explicitUnlock) || (item.shiftId && JSON.stringify(previousShifts.get(item.shiftId)) !== JSON.stringify(nextShifts.get(item.shiftId)))) {
      throw new EscalaError(409, "ESCALA_LOCKED_ASSIGNMENT", "A proposta altera um dia bloqueado ou seu horário. Um aprovador pode desmarcar o bloqueio e salvar, preservando a atribuição; depois poderá editá-la.");
    }
  }
}

export function excludeConfirmedImportAbsences(current: EscalaInput, next: EscalaInput, intent?: AdminImportSaveIntent) {
  const removed = new Set(intent?.removedAbsenceKeys ?? []);
  if (!removed.size) return current;
  const nextKeys = new Set(next.assignments.map(assignmentKey));
  if (intent?.audit.purpose !== "ABSENCES" || [...removed].some(key => nextKeys.has(key) || !current.assignments.some(day =>
    assignmentKey(day) === key && day.kind === "ABSENCE" && day.date >= intent.audit.startDate && day.date <= intent.audit.endDate))) {
    throw new EscalaError(403, "ESCALA_IMPORT_INTENT_INVALID", "O delta de afastamentos não corresponde à confirmação.");
  }
  return { ...current, assignments: current.assignments.filter(day => !removed.has(assignmentKey(day))) };
}

/** Source ownership alone does not change an approved day in a confirmed absence import. */
export function importAbsenceApprovalView(previous: EscalaInput, next: EscalaInput, startDate: string, endDate: string): EscalaInput {
  const manual = new Map(previous.assignments.filter(day => day.kind === "ABSENCE" && day.absenceSource === "MANUAL"
    && day.date >= startDate && day.date <= endDate).map(day => [assignmentKey(day), day]));
  if (!manual.size) return next;
  return { ...next, assignments: next.assignments.map(day => {
    const old = manual.get(assignmentKey(day));
    return old && day.kind === "ABSENCE" && day.absenceSource === undefined && day.locked === old.locked && day.shiftId === old.shiftId
      ? old : day;
  }) };
}
