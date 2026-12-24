import { assignmentKey } from "../roster/assignment-key";
import { EscalaError } from "../errors";
import { isHoursReferenceOnly } from "../hours/hours-reference";
import { retainCoverageReference } from "./automatic-coverage";
import { isAdministrativeEscalaSector, isEscalaPlanningParticipant, operationalEscalaInput } from "../roster/eligibility";
import { maximumMealMinutes, usesMixed42 } from "../validation/labor-rules";
import { automaticShiftAlternatives, isAutomaticPreparedShift, preparedShiftSignature, proposeCoverage, stableShiftReferences } from "./preparation";
import { fitsStoreClosing } from "../hours/store-hours";
import type { EscalaEmployee, EscalaGenerationPreparation, EscalaInput, EscalaShift } from "../types";
import { selectMonthlyClockReferences } from "../monthly/monthly-clock-selection";

import { manualShiftAt, manualShiftIssues, materializeManualShiftOverrides } from "../shift-catalog/manual-override";
import { paidMinutes, restOnlyReferences } from "./generation-references";
import type { GenerationContext } from "./generation-context";

/** Seleção mensal, alternativas, grade preservada e cobertura, depois de todas as pessoas. */
export function finalizeGeneration(context: GenerationContext, planned: EscalaEmployee[]): { input: EscalaInput; preparation: EscalaGenerationPreparation } {
  const {
    input,
    rawInput,
    importedPolicy,
    workbookHistory,
    outsideWorkbookTransition,
    closing,
    shifts,
    fullyAbsentEmployees,
    protectedWorkClocks,
    importedProtectedDays,
    invalidAutomaticMeal,
    adjustedEmployeeIds,
    excludedEmployeeIds,
    adaptedOptions,
    refreshedWorkforceClocks,
    manualOnlyEmployees,
    monthlyChoices,
  } = context;
  let adjustedEmployees = planned;
  const selected = selectMonthlyClockReferences(operationalEscalaInput({ ...input, employees: adjustedEmployees }), monthlyChoices).references;
  const choicesByEmployee = new Map(monthlyChoices.map(choice => [choice.employeeId, choice]));
  adjustedEmployees = adjustedEmployees.map(person => {
    const references = selected.get(person.id),
      choice = choicesByEmployee.get(person.id);
    if (!references || !choice) return person;
    const baseline = new Set(choice.baseline.map(shift => shift.id));
    const shiftIds = [...new Set([...references.map(shift => shift.id), ...person.shiftIds.filter(id => !baseline.has(id))])];
    const adapted = adaptedOptions.get(person.id);
    if (adapted) {
      for (const id of baseline) adapted.delete(id);
      for (const shift of references) adapted.add(shift.id);
    }
    return {
      ...person,
      shiftIds,
      fixedImportedShiftId: person.fixedImportedShiftId && baseline.has(person.fixedImportedShiftId) ? references[0]?.id : person.fixedImportedShiftId,
    };
  });
  const administrativeIds = new Set(adjustedEmployees.filter(person => isAdministrativeEscalaSector(person.sector)).map(person => person.id));
  const excluded = new Set([...excludedEmployeeIds, ...adjustedEmployees.filter(person => person.planningEnabled === false).map(person => person.id)]);
  // Existing work also reserves space until the final allowed clocks are known.
  const eligibleAssignments =
    input.generationMode === "HOURS_ONLY"
      ? input.assignments
      : input.assignments.filter(
          item =>
            workbookHistory.has(item.date) ||
            administrativeIds.has(item.employeeId) ||
            !excluded.has(item.employeeId) ||
            item.locked ||
            item.kind === "ABSENCE" ||
            item.kind === "HOLIDAY",
        );
  // Reserve mandatory references before spending the shared limit on optional clocks.
  const used = new Set([
    ...adjustedEmployees.flatMap(person => [...person.shiftIds, ...(person.originalShiftIds ?? [])]),
    ...eligibleAssignments.flatMap(item => (item.shiftId ? [item.shiftId] : [])),
    ...adjustedEmployees.flatMap(person =>
      [...person.history, ...(person.planningHistory ?? []), ...(person.planningFuture ?? [])].flatMap(item => (item.shiftId ? [item.shiftId] : [])),
    ),
  ]);
  // Keep the selected automatic reference through the compatibility pass.
  // Capacity optimization does not authorize extra arrival, departure or meal variants.
  const alternatives = adjustedEmployees.map(person => {
    const automaticClockMode = input.generationMode === "DAYS_AND_HOURS" || input.generationMode === "HOURS_ONLY" || adaptedOptions.has(person.id);
    if (
      !automaticClockMode ||
      input.generationMode === "REST_ONLY" ||
      outsideWorkbookTransition(person) ||
      manualOnlyEmployees.has(person.id) ||
      !isEscalaPlanningParticipant(person) ||
      person.fixedImportedShiftId ||
      person.simulationDailyMinutes !== undefined ||
      person.scheduleMode === "MISSING" ||
      person.scheduleMode === "UNTIMED" ||
      usesMixed42(input, person)
    )
      return person;
    const proposed = new Map(person.shiftIds.map(id => [id, shifts.get(id)]).filter((entry): entry is [string, EscalaShift] => Boolean(entry[1])));
    const durations = new Set<number>();
    for (const id of person.shiftIds) {
      const reference = shifts.get(id);
      if (!reference || durations.has(paidMinutes(reference))) continue;
      durations.add(paidMinutes(reference));
      for (const candidate of automaticShiftAlternatives(
        person,
        reference,
        input.policy.limitContinuousWorkBlocks === true,
        closing,
        maximumMealMinutes(input.policy, input.startDate),
      )) {
        if (!proposed.has(candidate.id) && (proposed.size >= 12 || (!used.has(candidate.id) && used.size >= 120))) continue;
        used.add(candidate.id);
        const existing = shifts.get(candidate.id);
        if (existing && preparedShiftSignature(existing) !== preparedShiftSignature(candidate))
          throw new EscalaError(
            422,
            "ESCALA_SHIFT_CONFLICT",
            "Dois horários têm o mesmo identificador e períodos diferentes. Confira os horários da filial antes de gerar.",
          );
        if (!existing) shifts.set(candidate.id, candidate);
        if (!proposed.has(candidate.id)) {
          proposed.set(candidate.id, candidate);
          adaptedOptions.get(person.id)?.add(candidate.id);
        }
      }
    }
    if (proposed.size > 12)
      throw new EscalaError(
        422,
        "ESCALA_SHIFT_OPTIONS_LIMIT",
        "Os horários propostos e os dias bloqueados excedem 12 alternativas por pessoa. Confira os bloqueios antes de gerar.",
      );
    return { ...person, shiftIds: [...proposed.keys()] };
  });
  const employees = alternatives.map(person => {
    if (administrativeIds.has(person.id) || outsideWorkbookTransition(person) || fullyAbsentEmployees.has(person.id)) return person;
    const prepared = input.generationMode === "REST_ONLY" && !importedPolicy.matchingEmployeeIds.has(person.id) ? restOnlyReferences(person, shifts) : person;
    if (refreshedWorkforceClocks.has(person.id)) {
      const protectedClocks = protectedWorkClocks.get(person.id);
      const missing = protectedClocks && [...protectedClocks].filter(id => !prepared.shiftIds.includes(id));
      if (missing?.length) {
        if (!prepared.fixedImportedShiftId)
          throw new EscalaError(
            422,
            "ESCALA_REFERENCE_REVIEW_REQUIRED",
            "O horário atualizado da base não é compatível com um turno protegido deste planejamento. Confira o dia e a regra de jornada antes de gerar. A grade salva foi preservada.",
          );
        const shiftIds = [...prepared.shiftIds, ...missing];
        if (shiftIds.length > 12)
          throw new EscalaError(422, "ESCALA_SHIFT_OPTIONS_LIMIT", "O horário atualizado e os turnos protegidos excedem 12 alternativas.");
        return { ...prepared, shiftIds };
      }
    }
    return prepared.manualShiftOverrides?.length ? { ...prepared, manualShiftBaseIds: [...prepared.shiftIds] } : prepared;
  });
  // A changed option does not invalidate work that still uses an unchanged permitted clock.
  // HOURS_ONLY keeps the saved work/rest cells; the processor may replace only their clocks.
  const people = new Map(employees.map(person => [person.id, person]));
  const assignments = eligibleAssignments.flatMap(item => {
    const adapted = adaptedOptions.get(item.employeeId);
    const person = people.get(item.employeeId);
    if (
      workbookHistory.has(item.date) ||
      item.kind !== "WORK" ||
      item.locked ||
      !adapted ||
      adapted.has(item.shiftId ?? "") ||
      (refreshedWorkforceClocks.has(item.employeeId) && item.locked !== false) ||
      (person &&
        importedPolicy.matchingEmployeeIds.has(person.id) &&
        (importedProtectedDays.has(assignmentKey(item)) || (item.shiftId && manualShiftAt(person, item.date) === item.shiftId)))
    )
      return [item];
    const old = shifts.get(item.shiftId ?? "");
    if (
      input.generationMode !== "REST_ONLY" &&
      old &&
      invalidAutomaticMeal(old, item.date) &&
      person?.planningEnabled !== false &&
      person &&
      !manualShiftAt(person, item.date)
    ) {
      const fixed = person.fixedImportedShiftId;
      const compatible = (fixed ? [fixed] : person.shiftIds).flatMap(id => {
        const shift = shifts.get(id);
        return shift &&
          adapted.has(id) &&
          isAutomaticPreparedShift(shift) &&
          paidMinutes(shift) === paidMinutes(old) &&
          !invalidAutomaticMeal(shift, item.date) &&
          fitsStoreClosing(shift, closing)
          ? [shift]
          : [];
      });
      const repaired = stableShiftReferences(old, compatible)[0];
      if (repaired) return [{ ...item, shiftId: repaired.id }];
    }
    return input.generationMode === "HOURS_ONLY" ? [item] : [];
  });
  const retainedIds = new Set([
    ...employees.flatMap(person => [...person.shiftIds, ...(person.originalShiftIds ?? [])]),
    ...assignments.flatMap(item => (item.shiftId ? [item.shiftId] : [])),
    ...employees.flatMap(person =>
      [...person.history, ...(person.planningHistory ?? []), ...(person.planningFuture ?? [])].flatMap(item => (item.shiftId ? [item.shiftId] : [])),
    ),
  ]);
  const retained = [...shifts.values()].filter(shift => retainedIds.has(shift.id));
  if (retained.length > 120)
    throw new EscalaError(422, "ESCALA_SHIFT_LIMIT", "A adaptação exige mais de 120 horários. Reduza o período ou as alternativas da filial antes de gerar.");
  const prepared = materializeManualShiftOverrides({ ...input, employees, shifts: retained, assignments });
  const preparedOperational = operationalEscalaInput(prepared);
  const manualIssue = manualShiftIssues(preparedOperational, true)[0];
  if (manualIssue) throw new EscalaError(422, manualIssue.code, manualIssue.message);
  const covered = isHoursReferenceOnly(preparedOperational)
    ? {
        ...prepared,
        coverageBasis: undefined,
        demands: preparedOperational.demands.filter(demand => !demand.estimated),
        ...(preparedOperational.movementPriorities ? { movementPriorities: preparedOperational.movementPriorities } : {}),
        ...(preparedOperational.mixed42Sectors ? { mixed42Sectors: preparedOperational.mixed42Sectors } : {}),
      }
    : (retainCoverageReference(rawInput, prepared, true) ?? proposeCoverage(prepared));
  const generatedCoverageSlots = covered.demands.filter(demand => demand.estimated === true).length;
  const proposal = covered;
  const included = employees.filter(
    person =>
      isEscalaPlanningParticipant(person) &&
      !outsideWorkbookTransition(person) &&
      person.activeFrom <= input.endDate &&
      (!person.activeUntil || person.activeUntil >= input.startDate),
  );
  return {
    input: proposal,
    preparation: {
      adjustedEmployeeIds,
      excludedEmployeeIds,
      generatedCoverageSlots,
      includedEmployees: included.length,
      untimedEmployees: included.filter(person => person.scheduleMode === "UNTIMED" || person.scheduleMode === "MISSING").length,
    },
  };
}
