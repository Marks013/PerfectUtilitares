import { EscalaError } from "../errors";
import {
  type importedShiftReference,
  isAutomaticPreparedShift,
  type planningWeeklyHours,
  preparedShiftSignature,
  prepareRoster,
  stableShiftReferences,
} from "./preparation";
import type { EscalaEmployee, EscalaShift } from "../types";
import { nightWorkMinutes } from "./generation-references";
import type { GenerationContext } from "./generation-context";

export function adaptPersonRoster(
  context: GenerationContext,
  {
    person,
    reference,
    restoredStandardClock,
    needsBlockBalance,
    needsHoursAdjustment,
    needsMealRepair,
    refreshed,
    mixedWeeks,
    hours,
    targets,
    imported,
    explicitReferences,
    allowed,
  }: {
    person: EscalaEmployee;
    reference: ReturnType<typeof planningWeeklyHours>;
    restoredStandardClock: EscalaShift | null;
    needsBlockBalance: boolean;
    needsHoursAdjustment: boolean;
    needsMealRepair: boolean;
    refreshed: EscalaShift[];
    mixedWeeks: boolean;
    hours: ReturnType<typeof planningWeeklyHours>["weeklyHours"];
    targets: Set<number>;
    imported: ReturnType<typeof importedShiftReference>;
    explicitReferences: string[];
    allowed: EscalaShift[];
  },
): EscalaEmployee {
  const { input, officialFpre136EmployeeIds, entryOnly, shifts, commitmentsByEmployee, adjustedEmployeeIds, adaptedOptions, rememberChoice } = context;
  // Keep both bounded anchors until the collective monthly selection; no daily alternatives reach the processor.
  const rosterReference = {
    ...input,
    employees: [person],
    assignments: [],
    shifts:
      restoredStandardClock && !input.shifts.some(shift => shift.id === restoredStandardClock.id) ? [...input.shifts, restoredStandardClock] : input.shifts,
  };
  const strategy = "BOTH";
  let prepared =
    needsBlockBalance && !needsHoursAdjustment
      ? { ...rosterReference, shifts: refreshed, employees: [{ ...person, shiftIds: refreshed.map(shift => shift.id) }] }
      : mixedWeeks
        ? prepareRoster(rosterReference, hours, "EXCLUDE", "BOTH", true, officialFpre136EmployeeIds)
        : prepareRoster({ ...rosterReference, simulation: false }, hours, "EXCLUDE", strategy, true, officialFpre136EmployeeIds);
  if (!entryOnly && !mixedWeeks && prepared.employees[0].planningEnabled === false)
    prepared = prepareRoster({ ...rosterReference, simulation: false }, hours, "EXCLUDE", "PRESERVE_END", true, officialFpre136EmployeeIds);
  // Prefer a daytime adaptation. Retain short/night references as a bounded civil-minute simulation when needed.
  if (!entryOnly && !mixedWeeks && prepared.employees[0].planningEnabled === false) {
    const arrival = prepareRoster(rosterReference, hours, "EXCLUDE", "PRESERVE_START", true, officialFpre136EmployeeIds);
    const departure = prepareRoster(rosterReference, hours, "EXCLUDE", "PRESERVE_END", true, officialFpre136EmployeeIds);
    prepared = nightWorkMinutes(departure, targets) < nightWorkMinutes(arrival, targets) ? departure : arrival;
  }
  const preparedPerson = prepared.employees[0].manualShiftOverrides?.length
    ? { ...prepared.employees[0], shiftIds: prepared.employees[0].manualShiftBaseIds ?? prepared.employees[0].shiftIds }
    : prepared.employees[0];
  const candidateShifts = prepared.shifts.filter(shift => preparedPerson.shiftIds.includes(shift.id));
  const stableCandidates = imported ? stableShiftReferences(imported, candidateShifts) : candidateShifts;
  if (imported && stableCandidates.every(isAutomaticPreparedShift))
    rememberChoice({ employeeId: person.id, baseline: stableCandidates, candidates: candidateShifts.filter(isAutomaticPreparedShift) });
  const candidate =
    imported && candidateShifts.length
      ? {
          ...preparedPerson,
          shiftIds: stableCandidates.map(shift => shift.id),
          fixedImportedShiftId: !mixedWeeks && stableCandidates.length === 1 ? stableCandidates[0].id : undefined,
        }
      : preparedPerson;
  if (candidate.planningEnabled === false) {
    if (entryOnly)
      throw new EscalaError(
        422,
        "ESCALA_FIRST_ENTRY_CONFLICT",
        `A jornada de ${person.registration} · ${person.name} (${person.sector}) não cabe alterando apenas a primeira entrada. Confira o horário de referência. Intervalo, saída, bloqueios e afastamentos foram preservados.`,
      );
    if (needsMealRepair)
      throw new EscalaError(
        422,
        "ESCALA_MEAL_REFERENCE_CONFLICT",
        "Não foi possível encaixar o intervalo nos limites configurados e antes do fechamento. Confira entrada, saída e intervalo da equipe; nenhum dado foi alterado.",
      );
    if (mixedWeeks)
      throw new EscalaError(
        422,
        "ESCALA_MIXED_42_SHIFT_REQUIRED",
        `Não há horário diurno compatível com 9h de trabalho e 3h de intervalo para ${person.registration} · ${person.name} (${person.sector}). Confira a entrada ou a saída de referência, ou retire o setor da jornada mista. Nenhum registro foi alterado.`,
      );
    if (commitmentsByEmployee.has(person.id))
      throw new EscalaError(
        422,
        "ESCALA_REFERENCE_REVIEW_REQUIRED",
        "Há um horário importado incompatível com a jornada 5×2 e dias bloqueados ou ausências já registrados. Confira as exceções da equipe antes de gerar; os registros foram preservados.",
      );
    throw new EscalaError(
      422,
      "ESCALA_REFERENCE_REVIEW_REQUIRED",
      `Não foi possível adaptar o horário de ${person.registration} · ${person.name} (${person.sector}) para a jornada escolhida. Ninguém foi excluído. Use Ajustar horários para manter a saída ou confira o horário individual; bloqueios e afastamentos permanecem preservados.`,
    );
  }
  const proposedIds = new Set(candidate.shiftIds);
  const proposedSchedules = prepared.shifts
    .filter(shift => proposedIds.has(shift.id))
    .map(preparedShiftSignature)
    .sort();
  const currentSchedules = allowed.map(preparedShiftSignature).sort();
  const unchangedSchedules = JSON.stringify(proposedSchedules) === JSON.stringify(currentSchedules);
  // Rechecking a preserved short reference must not discard an unchanged saved roster.
  // A real journey, clock-reference or permitted-shift change still invalidates its workdays.
  if (hours === person.weeklyHours && candidate.simulationDailyMinutes === person.simulationDailyMinutes && unchangedSchedules) {
    return { ...person, ...reference, fixedImportedShiftId: candidate.fixedImportedShiftId };
  }
  for (const shift of prepared.shifts) {
    const existing = shifts.get(shift.id);
    if (existing && preparedShiftSignature(existing) !== preparedShiftSignature(shift)) {
      throw new EscalaError(
        422,
        "ESCALA_SHIFT_CONFLICT",
        "Dois horários têm o mesmo identificador e períodos diferentes. Confira os horários da filial antes de gerar.",
      );
    }
    if (!existing) shifts.set(shift.id, shift);
  }
  adjustedEmployeeIds.push(person.id);
  adaptedOptions.set(person.id, new Set(candidate.shiftIds));
  const lockedShiftIds = commitmentsByEmployee.get(person.id) ?? [];
  // A locked clock is still in its assignment and shift definition. For this profile
  // it must not become an alternative on another, editable day.
  const shiftIds = [...new Set([...candidate.shiftIds, ...explicitReferences, ...(entryOnly || person.manualShiftOverrides?.length ? [] : lockedShiftIds)])];
  if (shiftIds.length > 12)
    throw new EscalaError(
      422,
      "ESCALA_SHIFT_OPTIONS_LIMIT",
      "Os horários propostos e os dias bloqueados excedem 12 alternativas por pessoa. Confira os bloqueios antes de gerar.",
    );
  return {
    ...person,
    ...reference,
    planningEnabled: true,
    simulationDailyMinutes: candidate.simulationDailyMinutes,
    originalShiftIds: candidate.originalShiftIds,
    fixedImportedShiftId: candidate.fixedImportedShiftId,
    shiftIds,
  };
}
