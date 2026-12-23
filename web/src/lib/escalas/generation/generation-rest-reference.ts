import { EscalaError } from "../errors";
import { isMixed42LongShift } from "../validation/labor-rules";
import {
  type fixedWeekendClockReference,
  type importedShiftReference,
  keepsClockAfterFirstEntry,
  type planningWeeklyHours,
  preparedShiftSignature,
} from "./preparation";
import { fitsStoreClosing } from "../store-hours";
import type { EscalaEmployee, EscalaShift } from "../types";
import { exceedsShiftWorkBlock } from "../shift-catalog/domain";
import { paidMinutes, restOnlyReferences } from "./generation-references";
import type { GenerationContext } from "./generation-context";

/** Only select an existing reference: rest-only generation and individual 40h journeys never move clocks. */
export function selectExistingClockReference(
  context: GenerationContext,
  {
    original,
    person,
    reference,
    configured,
    branchClock,
    imported,
    allowed,
    targets,
    mixedWeeks,
    fixedForty,
    usesBaseReference,
  }: {
    original: EscalaEmployee;
    person: EscalaEmployee;
    reference: ReturnType<typeof planningWeeklyHours>;
    configured: EscalaShift | undefined;
    branchClock: ReturnType<typeof fixedWeekendClockReference>;
    imported: ReturnType<typeof importedShiftReference>;
    allowed: EscalaShift[];
    targets: Set<number>;
    mixedWeeks: boolean;
    fixedForty: boolean;
    usesBaseReference: boolean;
  },
): EscalaEmployee {
  const { input, entryOnly, closing, shifts, savedOrdinaryClocks, invalidAutomaticMeal, manualOnlyEmployees, missingClocks } = context;
  // Only select an existing reference. Rebalancing blocks, moving clocks, or
  // converting a 6×1 journey are hour changes and require the other mode.
  const sound = (shift: EscalaShift) => fitsStoreClosing(shift, closing) && !invalidAutomaticMeal(shift) && !exceedsShiftWorkBlock(shift);
  const accepted = (shift: EscalaShift) => sound(shift) && (!branchClock || keepsClockAfterFirstEntry(branchClock, shift));
  const baseUsable = allowed.filter(shift => accepted(shift) && (!fixedForty || targets.has(paidMinutes(shift))));
  // A dated manual choice that already has the required daily duration also serves the dates it does not cover
  // (weekends, holidays), so the base clock does not have to repeat it; otherwise the whole month would be blocked.
  const covering = !usesBaseReference
    ? []
    : [...new Set((person.manualShiftOverrides ?? []).map(choice => choice.shiftId))]
        .flatMap(id => shifts.get(id) ?? [])
        .filter(
          shift =>
            targets.has(paidMinutes(shift)) &&
            // Sem horário base da duração exigida, a escolha manual vale com as marcações dela, mesmo fora do padrão da filial.
            (accepted(shift) || (sound(shift) && !baseUsable.some(other => targets.has(paidMinutes(other))))) &&
            !baseUsable.some(other => other.id === shift.id) &&
            !baseUsable.some(other => paidMinutes(other) === paidMinutes(shift)),
        );
  const usable = [...baseUsable, ...covering];
  // Matriz e Atacado: quem não tem horário da duração exigida, e ainda não tem dia de trabalho neste planejamento,
  // recebe o horário padrão da filial. Na jornada de 42h só existe a geração de folgas, sem outro caminho.
  if (
    branchClock &&
    !fixedForty &&
    !usable.length &&
    !person.manualShiftOverrides?.length &&
    accepted(branchClock) &&
    targets.has(paidMinutes(branchClock)) &&
    !allowed.some(shift => targets.has(paidMinutes(shift))) &&
    !input.assignments.some(day => day.employeeId === person.id && day.kind === "WORK")
  ) {
    const clock = shifts.get(branchClock.id) ?? branchClock;
    shifts.set(branchClock.id, clock);
    usable.push(clock);
  }
  if (!usesBaseReference && !usable.length && allowed.length) {
    // All editable dates use the explicit clock. Keep the saved, registered base
    // for round-tripping the override, not as the ordinary clock of those dates.
    manualOnlyEmployees.add(person.id);
    return { ...person, ...reference, fixedImportedShiftId: undefined };
  }
  // An explicitly selected normal clock is not interchangeable with legacy
  // references of the same duration. A dated/manual or mixed regime has its own domain.
  const confirmed = (!entryOnly || fixedForty) && !mixedWeeks && configured?.id === original.fixedImportedShiftId ? configured : undefined;
  const active = (id: string | undefined) => usable.find(shift => shift.id === id && targets.has(paidMinutes(shift)));
  const incompatibleConfirmed = usesBaseReference && confirmed && !active(confirmed.id);
  const missingTarget =
    usesBaseReference &&
    ([...targets].some(target => !usable.some(shift => paidMinutes(shift) === target)) || (mixedWeeks && !usable.some(isMixed42LongShift)));
  if (fixedForty && input.generationMode !== "REST_ONLY" && (incompatibleConfirmed || missingTarget)) {
    throw new EscalaError(
      422,
      "ESCALA_IMPORTED_CLOCK_CONFLICT",
      "A jornada individual de 40h precisa de um horário válido de 8h cadastrado na equipe. Nenhum horário foi modificado.",
    );
  }
  if (incompatibleConfirmed) {
    throw new EscalaError(
      422,
      "ESCALA_REST_ONLY_CONFIRMED_CLOCK_CONFLICT",
      `O horário confirmado de ${person.registration} · ${person.name} é incompatível com a jornada, os intervalos ou o fechamento deste período. Corrija esse horário na equipe antes de gerar. Nenhum horário foi trocado.`,
    );
  }
  if (missingTarget) {
    // Keep looking: the whole list of people with the gap is reported at once, not one per attempt.
    missingClocks.push({
      employeeId: person.id,
      registration: person.registration,
      name: person.name,
      requiredMinutes: mixedWeeks ? [...targets, 540] : [...targets],
      availableMinutes: [...new Set(allowed.map(paidMinutes))],
      fixedWeekend: entryOnly,
    });
    return person;
  }
  const saved = savedOrdinaryClocks.get(person.id);
  const preferred =
    active(original.fixedImportedShiftId) ??
    (saved?.size === 1 ? active([...saved][0]) : undefined) ??
    (imported &&
      usable.find(shift => targets.has(paidMinutes(shift)) && (branchClock || preparedShiftSignature(shift) === preparedShiftSignature(imported)))) ??
    (fixedForty ? usable[0] : undefined);
  const usablePerson = { ...person, ...reference, shiftIds: usable.map(shift => shift.id) };
  return {
    ...(branchClock ? usablePerson : restOnlyReferences(usablePerson, shifts)),
    fixedImportedShiftId: !mixedWeeks && targets.size === 1 ? preferred?.id : undefined,
  };
}
