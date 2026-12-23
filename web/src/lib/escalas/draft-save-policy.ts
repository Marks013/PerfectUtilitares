import { assignmentKey } from "./assignment-key";
import type { Prisma } from "@/generated/prisma/client";
import type { EscalaActor } from "./access/access";
import { EscalaError } from "./errors";
import { generationScenarioBasis, isHoursReferenceOnly, matchesGenerationScenarioBasis } from "./hours-reference";
import { manualRosterKey } from "./manual-roster-edit";
import { isValidatorIntegrationCode } from "./shift-catalog/domain";
import { getValidatorTurnoClock } from "./shift-catalog/validator-registered-clocks";
import { lockValidatorShiftRegistry, requireValidatorShiftWrites, savedShiftCovers } from "./shift-catalog/validator-swap";
import type { EscalaInput, EscalaWorkspace } from "./types";

/** Server-created intent only; no HTTP SAVE command accepts this object or its callback. */
export type AdminImportSaveIntent = {
  removedAbsenceKeys: readonly string[];
  invalidatesApproval: boolean;
  verify: (tx: Prisma.TransactionClient, current: EscalaWorkspace & { approvedPolicyVersionId: string | null }, rawInput: EscalaInput) => Promise<void>;
  audit: {
    purpose: "EMPLOYEES" | "ABSENCES";
    fileHash: string;
    impactHash: string;
    startDate: string;
    endDate: string;
    addedPeople: number;
    removedPeople: number;
    addedAbsenceDays: number;
    removedAbsenceDays: number;
  };
};

export function updateSavedScenario(input: EscalaInput, previous: EscalaInput, removedEmployee: boolean, recheckSunday: boolean): EscalaInput {
  if (removedEmployee) {
    // Taking one person out must not invalidate everyone else's rests: a prepared proposal stays prepared for the smaller team.
    // Coverage is recomputed from the saved days, so a real shortfall still shows up as a coverage error.
    const prepared = !previous.needsRegeneration && matchesGenerationScenarioBasis(previous);
    return prepared
      ? { ...input, generationBasis: generationScenarioBasis(input), coverageBasis: undefined }
      : { ...input, needsRegeneration: true, generationBasis: undefined, coverageBasis: undefined };
  }
  const scenarioChanged = generationScenarioBasis(previous) !== generationScenarioBasis(input);
  const preparedProposal = !input.needsRegeneration && matchesGenerationScenarioBasis(input);
  if (recheckSunday && previous.generationBasis && matchesGenerationScenarioBasis(previous)) {
    return { ...input, generationBasis: generationScenarioBasis(input) };
  }
  if (!recheckSunday && (scenarioChanged || previous.needsRegeneration) && !preparedProposal) {
    input = { ...input, needsRegeneration: true, generationBasis: undefined };
  }
  return isHoursReferenceOnly(input) && !preparedProposal ? { ...input, needsRegeneration: true } : input;
}

export async function assertManualCatalogSelections(
  actor: EscalaActor,
  input: EscalaInput,
  previous: EscalaInput | undefined,
  tx: Prisma.TransactionClient,
  workbook = false,
) {
  const oldPeople = new Map(previous?.employees.map(person => [person.id, person]));
  const changed = input.employees.filter(
    person =>
      person.manualShiftOverrides?.length && JSON.stringify(person.manualShiftOverrides) !== JSON.stringify(oldPeople.get(person.id)?.manualShiftOverrides),
  );
  if (!changed.length) return;
  const checked = new Map<number, readonly string[]>();
  let validatorLocked = false;
  let catalog: typeof import("./shift-catalog/catalog") | undefined;
  for (const person of changed)
    for (const choice of person.manualShiftOverrides ?? []) {
      if (choice.catalogCode === null) {
        const old = oldPeople.get(person.id);
        const existing =
          old?.manualShiftOverrides?.filter(
            reference => reference.catalogCode === null && reference.shiftId === choice.shiftId && reference.markings.join("|") === choice.markings.join("|"),
          ) ?? [];
        if (workbook || existing.some(reference => reference.effectiveFrom <= choice.effectiveFrom && reference.effectiveUntil >= choice.effectiveUntil))
          continue;
        throw new EscalaError(422, "TURNO_CATALOG_REQUIRED", "Importe a planilha para criar um horário local sem código permanente.");
      }
      // A choice already saved keeps its code and clock, even after an administrator corrects the code.
      if (savedShiftCovers(oldPeople.get(person.id)?.manualShiftOverrides, choice)) continue;
      if (isValidatorIntegrationCode(choice.catalogCode)) {
        requireValidatorShiftWrites();
        if (!validatorLocked) {
          await lockValidatorShiftRegistry(tx);
          validatorLocked = true;
        }
        const validatorMarks = checked.get(choice.catalogCode) ?? (await getValidatorTurnoClock(choice.catalogCode, tx))?.markings;
        if (!validatorMarks || validatorMarks.join("|") !== choice.markings.join("|")) {
          throw new EscalaError(409, "TURNO_VALIDATOR_CHANGED", "O código ou as marcações do Validador mudaram. Faça uma nova conferência.");
        }
        checked.set(choice.catalogCode, validatorMarks);
        continue;
      }
      let markings = checked.get(choice.catalogCode);
      if (!markings) {
        if (!catalog) {
          catalog = await import("./shift-catalog/catalog");
          await catalog.lockGlobalTurnoCatalog(tx);
        }
        markings = (await catalog.getTurnoCatalogEntry(actor, choice.catalogCode, tx)).markings;
        checked.set(choice.catalogCode, markings);
      }
      if (markings.join("|") !== choice.markings.join("|"))
        throw new EscalaError(422, "TURNO_CATALOG_CHANGED", "As marcações não correspondem ao código no catálogo global. Atualize a prévia antes de salvar.");
    }
}

export function preserveLockedAssignments(previous: EscalaInput, next: EscalaInput, canUnlock = false, manualEdits?: ReadonlySet<string>) {
  const assignments = new Map(next.assignments.map(item => [assignmentKey(item), item]));
  const previousShifts = new Map(previous.shifts.map(shift => [shift.id, shift]));
  const nextShifts = new Map(next.shifts.map(shift => [shift.id, shift]));
  for (const item of previous.assignments.filter(assignment => assignment.locked)) {
    const proposed = assignments.get(assignmentKey(item));
    const sameAssignment = proposed?.kind === item.kind && proposed.shiftId === item.shiftId && Boolean(proposed.locked) === Boolean(item.locked);
    const explicitUnlock = canUnlock && proposed?.locked === false && proposed.kind === item.kind && proposed.shiftId === item.shiftId;
    if (
      (!sameAssignment && !explicitUnlock && !manualEdits?.has(manualRosterKey(item))) ||
      (item.shiftId && JSON.stringify(previousShifts.get(item.shiftId)) !== JSON.stringify(nextShifts.get(item.shiftId)))
    ) {
      throw new EscalaError(
        409,
        "ESCALA_LOCKED_ASSIGNMENT",
        "A proposta altera um dia bloqueado ou seu horário. Um aprovador pode desmarcar o bloqueio e salvar, preservando a atribuição; depois poderá editá-la.",
      );
    }
  }
}

export function excludeConfirmedImportAbsences(current: EscalaInput, next: EscalaInput, intent?: AdminImportSaveIntent) {
  const removed = new Set(intent?.removedAbsenceKeys ?? []);
  if (!removed.size) return current;
  const nextKeys = new Set(next.assignments.map(assignmentKey));
  if (
    intent?.audit.purpose !== "ABSENCES" ||
    [...removed].some(
      key =>
        nextKeys.has(key) ||
        !current.assignments.some(
          day => assignmentKey(day) === key && day.kind === "ABSENCE" && day.date >= intent.audit.startDate && day.date <= intent.audit.endDate,
        ),
    )
  ) {
    throw new EscalaError(403, "ESCALA_IMPORT_INTENT_INVALID", "O delta de afastamentos não corresponde à confirmação.");
  }
  return { ...current, assignments: current.assignments.filter(day => !removed.has(assignmentKey(day))) };
}

/** Source ownership alone does not change an approved day in a confirmed absence import. */
export function importAbsenceApprovalView(previous: EscalaInput, next: EscalaInput, startDate: string, endDate: string): EscalaInput {
  const manual = new Map(
    previous.assignments
      .filter(day => day.kind === "ABSENCE" && day.absenceSource === "MANUAL" && day.date >= startDate && day.date <= endDate)
      .map(day => [assignmentKey(day), day]),
  );
  if (!manual.size) return next;
  return {
    ...next,
    assignments: next.assignments.map(day => {
      const old = manual.get(assignmentKey(day));
      return old && day.kind === "ABSENCE" && day.absenceSource === undefined && day.locked === old.locked && day.shiftId === old.shiftId ? old : day;
    }),
  };
}
