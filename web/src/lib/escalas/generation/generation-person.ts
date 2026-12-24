import { assignmentKey } from "../roster/assignment-key";
import { EscalaError } from "../errors";
import { journeyDailyMinutes } from "../hours/journey";
import { applyRestEligibility, isAdministrativeEscalaSector, isRestPlanningExcludedRole, shortFpre136Minutes } from "../roster/eligibility";
import { effectiveScheduleMode, hasFpre136FortyHourWeek } from "../imports/fpre136-schedule";
import { effectiveWeeklyHours, isMixed42LongShift, maximumMealMinutes, minimumMealMinutes, usesMixed42 } from "../validation/labor-rules";
import {
  fixedWeekendClockReference,
  importedShiftReference,
  isAutomaticPreparedShift,
  isGeneratedMixed42Shift,
  planningWeeklyHours,
  preparedShiftSignature,
  preserveReducedClock,
  refreshProposedWorkBlocks,
  stableShiftReferences,
} from "./preparation";
import { fitsStoreClosing, storeClosingLabel } from "../hours/store-hours";
import type { EscalaEmployee, EscalaShift } from "../types";

import { manualShiftAt } from "../shift-catalog/manual-override";
import { exceedsShiftWorkBlock, turnoMealMinimum } from "../shift-catalog/domain";
import { mealMinutes, paidMinutes } from "./generation-references";
import { workforceClock } from "../workforce/workforce-clock";
import { reducedClockMinutes } from "../hours/reduced-clock";
import type { GenerationContext } from "./generation-context";
import { importedClockConflict, officialFpre136Clock } from "./generation-imported-clock";
import { selectExistingClockReference } from "./generation-rest-reference";
import { adaptPersonRoster } from "./generation-roster-adaptation";

export function adaptPersonClock(context: GenerationContext, original: EscalaEmployee): EscalaEmployee {
  const {
    input,
    rawInput,
    importedPolicy,
    entryOnly,
    workbookHistory,
    restClockHistoryEnd,
    outsideWorkbookTransition,
    dates,
    restClockDates,
    closing,
    shifts,
    absentDaysByEmployee,
    closedHolidayDaysByEmployee,
    fullyAbsentEmployees,
    savedWorkClocks,
    savedOrdinaryClocks,
    lockedWorkByEmployee,
    lockedClockIds,
    importedWorkByEmployee,
    importedProtectedDays,
    employeesWithEditableWork,
    invalidAutomaticMeal,
    excludedEmployeeIds,
    adaptedOptions,
    refreshedWorkforceClocks,
    manualOnlyEmployees,
    rememberChoice,
    weeks,
    missingClocks,
  } = context;
  if (isAdministrativeEscalaSector(original.sector) || outsideWorkbookTransition(original)) return original;
  const configured = workforceClock(original, shifts);
  const person: EscalaEmployee = {
    ...applyRestEligibility(original),
    scheduleMode: effectiveScheduleMode(original),
    fixedImportedShiftId: configured?.id,
    shiftIds: original.manualShiftBaseIds ?? original.shiftIds,
  };
  if (isRestPlanningExcludedRole(person.role)) excludedEmployeeIds.push(person.id);
  if (
    person.planningEnabled === false ||
    person.activeFrom > input.endDate ||
    (person.activeUntil && person.activeUntil < input.startDate) ||
    person.scheduleMode === "UNTIMED" ||
    person.scheduleMode === "MISSING"
  )
    return person;
  const absentDays = absentDaysByEmployee.get(person.id);
  if (
    absentDays &&
    restClockDates.every(
      date =>
        date < person.activeFrom ||
        (person.activeUntil && date > person.activeUntil) ||
        absentDays.has(date) ||
        closedHolidayDaysByEmployee.get(person.id)?.has(date),
    )
  ) {
    fullyAbsentEmployees.add(person.id);
    return applyRestEligibility(original);
  }
  const savedClocks = savedOrdinaryClocks.get(person.id);
  const reference = planningWeeklyHours(person, input.defaultWeeklyHours, input.defaultWeeklyHours);
  const hours = reference.weeklyHours;
  if (importedPolicy.matchingEmployeeIds.has(person.id)) {
    const ordinary = new Set(
      dates.filter(
        date => !workbookHistory.has(date) && date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil) && !manualShiftAt(person, date),
      ),
    );
    if (!ordinary.size) {
      manualOnlyEmployees.add(person.id);
      return { ...person, ...reference, fixedImportedShiftId: undefined };
    }
    const officialWeekHours = weeks.filter(week => week.some(date => ordinary.has(date))).map(week => effectiveWeeklyHours(reference, week[0], input));
    const fixed = officialFpre136Clock(input, { ...person, ...reference }, [...ordinary], officialWeekHours, shifts, configured);
    const signature = preparedShiftSignature(fixed);
    const isCompatible = (id: string) => {
      const shift = shifts.get(id);
      return shift && preparedShiftSignature(shift) === signature;
    };
    const required = new Set([fixed.id]);
    const compatible = new Set([fixed.id]);
    for (const day of importedWorkByEmployee.get(person.id) ?? []) {
      const id = day.shiftId;
      if (!id) continue;
      const matches = isCompatible(id);
      if (matches) compatible.add(id);
      if (importedProtectedDays.has(assignmentKey(day)) || manualShiftAt(person, day.date) === id || matches) {
        required.add(id);
      } else if (input.generationMode === "HOURS_ONLY" && ordinary.has(day.date)) {
        importedClockConflict(person, "A grade contém um horário editável diferente do horário oficial. Use “Folgas e horários” para atualizar a proposta.");
      }
    }
    if (required.size > 12) importedClockConflict(person, "O horário oficial e os horários dos dias preservados excedem o limite de 12 horários por pessoa.");
    const equivalent = person.shiftIds.filter(isCompatible);
    for (const id of equivalent) compatible.add(id);
    const shiftIds = [...new Set([...required, ...equivalent, ...person.shiftIds])].slice(0, 12);
    adaptedOptions.set(person.id, compatible);
    return { ...person, ...reference, shiftIds, simulationDailyMinutes: undefined, fixedImportedShiftId: fixed.id };
  }
  const changedImport =
    rawInput.needsRegeneration &&
    !original.fixedImportedShiftId &&
    !configured &&
    !person.manualShiftOverrides?.length &&
    input.generationMode !== "HOURS_ONLY";
  const preferOfficialClock = changedImport && shortFpre136Minutes(person) !== undefined;
  const restoredStandardClock =
    changedImport && !preferOfficialClock && reducedClockMinutes(person, shifts) !== undefined ? importedShiftReference(person) : null;
  if (restoredStandardClock) {
    if (input.generationMode === "REST_ONLY" && savedClocks?.size)
      throw new EscalaError(
        422,
        "ESCALA_REDUCED_CLOCK_REFRESH_REQUIRED",
        "O horário reduzido da base mudou. Selecione “Folgas e horários” para usar a referência atualizada sem alterar os dias protegidos.",
      );
    const sameId = shifts.get(restoredStandardClock.id);
    if (sameId && preparedShiftSignature(sameId) !== preparedShiftSignature(restoredStandardClock)) {
      throw new EscalaError(
        422,
        "ESCALA_SHIFT_CONFLICT",
        "Dois horários têm o mesmo identificador e períodos diferentes. Confira os horários da filial antes de gerar.",
      );
    }
    if (!sameId) shifts.set(restoredStandardClock.id, restoredStandardClock);
    person.shiftIds = [restoredStandardClock.id];
    person.simulationDailyMinutes = undefined;
    refreshedWorkforceClocks.add(person.id);
  }
  const reduced = preserveReducedClock(
    { ...person, fixedImportedShiftId: original.fixedImportedShiftId },
    shifts,
    savedClocks?.size === 1 ? [...savedClocks][0] : undefined,
    preferOfficialClock,
  );
  if (reduced) {
    const fixed = reduced.fixedImportedShiftId && shifts.get(reduced.fixedImportedShiftId);
    if (preferOfficialClock && fixed && savedClocks) {
      const geometry = preparedShiftSignature(fixed);
      const equivalent = new Set(
        reduced.shiftIds.filter(id => {
          const shift = shifts.get(id);
          return shift && preparedShiftSignature(shift) === geometry;
        }),
      );
      if ([...savedClocks].some(id => !equivalent.has(id))) {
        if (input.generationMode === "REST_ONLY")
          throw new EscalaError(
            422,
            "ESCALA_REDUCED_CLOCK_REFRESH_REQUIRED",
            "O horário reduzido da base mudou. Selecione “Folgas e horários” para usar a referência atualizada sem alterar os dias protegidos.",
          );
        refreshedWorkforceClocks.add(person.id);
        adaptedOptions.set(person.id, equivalent);
      }
    }
    // Jornada escolhida no cadastro sem horário da duração dela: pede o horário em vez de planejar sem relógio.
    if (person.journey && !fixed && !person.manualShiftOverrides?.length) {
      missingClocks.push({
        employeeId: person.id,
        registration: person.registration,
        name: person.name,
        requiredMinutes: [journeyDailyMinutes[person.journey]],
        fixedWeekend: entryOnly,
        availableMinutes: [
          ...new Set(
            person.shiftIds.flatMap(id => {
              const shift = shifts.get(id);
              return shift ? [paidMinutes(shift)] : [];
            }),
          ),
        ].slice(0, 12),
      });
      return person;
    }
    if (input.generationMode !== "HOURS_ONLY") return reduced;
    const shiftIds = [...new Set([...reduced.shiftIds, ...person.shiftIds])];
    if (shiftIds.length > 12) throw new EscalaError(422, "ESCALA_SHIFT_OPTIONS_LIMIT", "A referência reduzida e os horários da grade excedem 12 alternativas.");
    return { ...reduced, shiftIds, ...(person.manualShiftOverrides?.length ? { manualShiftBaseIds: shiftIds } : {}) };
  }
  // A saved December prefix uses its recorded clocks and requires no selectable clock for those weeks.
  const activeWeeks = weeks.filter(week => {
    const end = week[week.length - 1];
    return (!restClockHistoryEnd || end > restClockHistoryEnd) && person.activeFrom <= end && (!person.activeUntil || person.activeUntil >= week[0]);
  });
  const weekHours = activeWeeks.map(week => effectiveWeeklyHours({ weeklyHours: hours }, week[0], input));
  const branchClock = fixedWeekendClockReference(input, person, configured);
  const imported = branchClock ?? configured ?? importedShiftReference(person);
  const compatibleImport = Boolean(imported && weekHours.length && weekHours.every(week => paidMinutes(imported) === week * 12));
  // A legacy short-clock marker must not activate mixed hours only after the clock choice is frozen.
  if (compatibleImport) person.simulationDailyMinutes = undefined;
  const mixedWeeks = usesMixed42(input, { ...person, ...reference }) && weekHours.includes(42);
  const targets = new Set(weekHours.map(hours => (mixedWeeks ? 480 : Math.min(hours * 12, person.simulationDailyMinutes ?? Infinity))));
  const allowed = person.shiftIds.map(id => shifts.get(id)).filter((shift): shift is EscalaShift => Boolean(shift));
  const explicitReferences = entryOnly
    ? []
    : allowed
        .filter(
          shift =>
            !isAutomaticPreparedShift(shift) &&
            !isGeneratedMixed42Shift(shift.id) &&
            !exceedsShiftWorkBlock(shift) &&
            (targets.has(paidMinutes(shift)) || (mixedWeeks && isMixed42LongShift(shift))),
        )
        .map(shift => shift.id);
  // Explicit normal options stay registered; the fixed reference still prevents free daily clock rotation.
  const needsClosingAdjustment = allowed.some(shift => !fitsStoreClosing(shift, closing));
  const needsMealRepair = allowed.some(shift => invalidAutomaticMeal(shift));
  const lockedWork = lockedWorkByEmployee.get(person.id) ?? [];
  if (
    lockedWork.some(day => {
      const shift = shifts.get(day.shiftId ?? "");
      return shift && invalidAutomaticMeal(shift, day.date);
    })
  )
    throw new EscalaError(
      422,
      "ESCALA_MEAL_LOCK_CONFLICT",
      "Há um horário automático bloqueado com intervalo fora dos limites configurados. Confira o registro e seu bloqueio antes de gerar; os dados foram preservados.",
    );
  if (
    lockedWork.some(day => {
      const lockedShift = shifts.get(day.shiftId ?? "");
      return lockedShift && !fitsStoreClosing(lockedShift, closing);
    })
  ) {
    throw new EscalaError(
      422,
      "ESCALA_CLOSING_LOCK_CONFLICT",
      `Há um dia bloqueado com saída após ${storeClosingLabel(input)}. Ajuste esse horário ou desbloqueie o dia antes de gerar. O registro foi preservado.`,
    );
  }
  // Five matching workdays prove compatibility with this scenario, not the original employment contract.
  const fixedForty = hasFpre136FortyHourWeek(person);
  const usesBaseReference =
    !person.manualShiftOverrides?.length ||
    restClockDates.some(
      date =>
        (entryOnly || !workbookHistory.has(date)) &&
        date >= person.activeFrom &&
        (!person.activeUntil || date <= person.activeUntil) &&
        !manualShiftAt(person, date),
    );
  if ((!entryOnly || fixedForty) && !usesBaseReference) {
    // Historical work keeps its own clock. Every other date uses the dated
    // choice, so do not adapt the saved base or add automatic alternatives.
    manualOnlyEmployees.add(person.id);
    return { ...person, ...reference, fixedImportedShiftId: undefined };
  }
  if (
    !entryOnly &&
    imported &&
    compatibleImport &&
    !mixedWeeks &&
    usesBaseReference &&
    mealMinutes(imported) > maximumMealMinutes(input.policy, input.startDate) &&
    allowed.some(shift => preparedShiftSignature(shift) === preparedShiftSignature(imported) || isAutomaticPreparedShift(shift))
  ) {
    throw new EscalaError(
      422,
      "ESCALA_IMPORTED_MEAL_CONFLICT",
      "O horário importado já corresponde à jornada escolhida, mas o intervalo excede o máximo configurado. Ele não foi alterado. Confira o horário individual ou a configuração documentada do intervalo antes de gerar.",
    );
  }
  if (input.generationMode === "REST_ONLY" || fixedForty)
    return selectExistingClockReference(context, {
      original,
      person,
      reference,
      configured,
      branchClock,
      imported,
      allowed,
      targets,
      activeWeeks,
      weekHours,
      mixedWeeks,
      fixedForty,
      usesBaseReference,
    });
  if (
    !entryOnly &&
    imported &&
    compatibleImport &&
    !mixedWeeks &&
    !exceedsShiftWorkBlock(imported) &&
    mealMinutes(imported) >= minimumMealMinutes(input.policy, paidMinutes(imported), input.simulation) &&
    allowed.some(shift => preparedShiftSignature(shift) === preparedShiftSignature(imported) || isAutomaticPreparedShift(shift))
  ) {
    if (!fitsStoreClosing(imported, closing))
      throw new EscalaError(
        422,
        "ESCALA_IMPORTED_CLOSING_CONFLICT",
        `O horário importado já corresponde à jornada escolhida, mas termina após ${storeClosingLabel(input)}. Ele não foi alterado. Corrija o horário na equipe ou ajuste o fechamento da loja antes de gerar.`,
      );
    const fixed = allowed.find(shift => preparedShiftSignature(shift) === preparedShiftSignature(imported)) ?? imported;
    const existing = shifts.get(fixed.id);
    if (existing && preparedShiftSignature(existing) !== preparedShiftSignature(fixed))
      throw new EscalaError(
        422,
        "ESCALA_SHIFT_CONFLICT",
        "Dois horários têm o mesmo identificador e períodos diferentes. Confira os horários da filial antes de gerar.",
      );
    if (!existing) shifts.set(fixed.id, fixed);
    const lockedIds = lockedClockIds.get(person.id) ?? [];
    const shiftIds = [...new Set([fixed.id, ...explicitReferences, ...(person.manualShiftOverrides?.length ? [] : lockedIds)])];
    if (shiftIds.length > 12)
      throw new EscalaError(
        422,
        "ESCALA_SHIFT_OPTIONS_LIMIT",
        "O horário importado e os dias bloqueados excedem 12 alternativas por pessoa. Confira os horários antes de gerar.",
      );
    adaptedOptions.set(person.id, new Set([fixed.id]));
    return { ...person, ...reference, simulationDailyMinutes: undefined, shiftIds, fixedImportedShiftId: fixed.id };
  }
  // Keep a sole compatible clock used on editable days, not a lock-only exception
  // or a rotation between multiple clocks.
  const workedClocks = savedWorkClocks.get(person.id);
  const savedClock =
    !entryOnly &&
    workedClocks?.size === 1 &&
    employeesWithEditableWork.has(person.id) &&
    !rawInput.needsRegeneration &&
    !mixedWeeks &&
    !person.manualShiftOverrides?.length &&
    hours === person.weeklyHours &&
    targets.size === 1
      ? allowed.find(
          shift =>
            workedClocks.has(shift.id) &&
            isAutomaticPreparedShift(shift) &&
            targets.has(paidMinutes(shift)) &&
            !invalidAutomaticMeal(shift) &&
            fitsStoreClosing(shift, closing) &&
            !exceedsShiftWorkBlock(shift),
        )
      : undefined;
  if (savedClock) {
    adaptedOptions.set(person.id, new Set([savedClock.id]));
    return { ...person, ...reference, shiftIds: [...new Set([savedClock.id, ...explicitReferences])], fixedImportedShiftId: savedClock.id };
  }
  // Preserve custom distributions. Imported references require adaptation from 6x1 to the requested 5x2 target.
  const refreshed = entryOnly
    ? allowed
    : allowed.map(shift => {
        const paid = paidMinutes(shift),
          maximum = maximumMealMinutes(input.policy, input.startDate);
        return refreshProposedWorkBlocks(
          person,
          shift,
          true,
          closing,
          Math.max(turnoMealMinimum(paid, input.simulation, input.policy.allowShortMealSimulation), minimumMealMinutes(input.policy, paid, input.simulation)),
          paid === 350 ? Math.min(15, maximum) : maximum,
        );
      });
  const needsBlockBalance = refreshed.some((shift, index) => shift.id !== allowed[index].id);
  const needsMixedAdjustment = mixedWeeks && (Boolean(imported) || !allowed.some(isMixed42LongShift) || !allowed.some(shift => paidMinutes(shift) === 480));
  const removingMixed = !mixedWeeks && allowed.some(shift => isGeneratedMixed42Shift(shift.id));
  const needsHoursAdjustment =
    entryOnly ||
    needsClosingAdjustment ||
    needsMixedAdjustment ||
    removingMixed ||
    hours !== person.weeklyHours ||
    refreshed.some(exceedsShiftWorkBlock) ||
    ((person.sourceSchedule || person.weeklyHoursMode === "BRANCH") && [...targets].some(target => !allowed.some(shift => paidMinutes(shift) === target)));
  if (needsMealRepair && !needsHoursAdjustment && refreshed.some(shift => invalidAutomaticMeal(shift))) {
    throw new EscalaError(
      422,
      "ESCALA_MEAL_REFERENCE_CONFLICT",
      "Não foi possível encaixar o intervalo nos limites configurados e antes do fechamento. Confira entrada, saída e intervalo da equipe; nenhum dado foi alterado.",
    );
  }
  const needsAdjustment = needsBlockBalance || needsHoursAdjustment;
  if (!needsAdjustment) {
    const source = imported ?? allowed[0];
    if (!source || (!imported && !allowed.some(shift => isAutomaticPreparedShift(shift) || isGeneratedMixed42Shift(shift.id)))) return person;
    const lockedIds = lockedClockIds.get(person.id) ?? [];
    const compatible = allowed.filter(shift => targets.has(paidMinutes(shift)) || (mixedWeeks && isMixed42LongShift(shift)));
    const normal = compatible.filter(shift => !lockedIds.includes(shift.id));
    const saved = compatible.find(shift => shift.id === original.fixedImportedShiftId);
    const candidates = saved ? [saved] : normal.length ? normal : compatible;
    const stable = stableShiftReferences(source, candidates);
    if (stable.every(isAutomaticPreparedShift))
      rememberChoice({ employeeId: person.id, baseline: stable, candidates: candidates.filter(isAutomaticPreparedShift) });
    const stableIds = stable.map(shift => shift.id);
    adaptedOptions.set(person.id, new Set(stableIds));
    return {
      ...person,
      ...reference,
      shiftIds: [...new Set([...stableIds, ...explicitReferences, ...(person.manualShiftOverrides?.length ? [] : lockedIds)])],
      originalShiftIds:
        person.originalShiftIds ??
        (imported && allowed.some(shift => !isAutomaticPreparedShift(shift) && !isGeneratedMixed42Shift(shift.id)) ? [...person.shiftIds] : undefined),
      fixedImportedShiftId: !mixedWeeks && stableIds.length === 1 ? stableIds[0] : undefined,
    };
  }
  return adaptPersonRoster(context, {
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
  });
}
