import { assignmentKey } from "../assignment-key";
import { EscalaError } from "../errors";
import { RestOnlyClockRequired, type RestOnlyClockContext } from "../rest/rest-only-clock-error";
import { applyBranchRestCalendar, applyFixedWeekendProfile, usesEntryOnlyClockProfile } from "../rest/rest-configuration";
import { fixedRestConfigurationError } from "../rest/fixed-rest";
import { applyLocalHolidayCalendar, assertHolidayLocks } from "../calendar";
import { isHoursReferenceOnly } from "../hours-reference";
import { retainCoverageReference } from "./automatic-coverage";
import {
  applyRestEligibility,
  isAdministrativeEscalaSector,
  isEscalaPlanningParticipant,
  isRestPlanningExcludedRole,
  operationalEscalaInput,
  shortFpre136Minutes,
} from "../eligibility";
import { effectiveScheduleMode, hasFpre136FortyHourWeek } from "../imports/fpre136-schedule";
import { fpre136ClockPolicy } from "../imports/fpre136-clock-policy";
import { assertImportedClockSuggestionAllowed } from "./generation-readiness";
import { dateRange, dayOfWeek, planningWeekDates, workbookHistoryDates, workbookOptionalHistoryDates } from "../dates";
import {
  effectiveWeeklyHours,
  effectiveWorkDayLimit,
  isMixed42LongShift,
  maximumMealMinutes,
  minimumMealMinutes,
  usesMixed42,
} from "../validation/labor-rules";
import {
  automaticShiftAlternatives,
  fixedWeekendClockReference,
  importedShiftReference,
  isAutomaticPreparedShift,
  isGeneratedMixed42Shift,
  keepsClockAfterFirstEntry,
  planningWeeklyHours,
  preparedShiftSignature,
  prepareRoster,
  preserveReducedClock,
  proposeCoverage,
  refreshProposedWorkBlocks,
  stableShiftReferences,
} from "./preparation";
import { fitsStoreClosing, storeClosingLabel, storeClosingMinutes } from "../store-hours";
import type { EscalaEmployee, EscalaGenerationPreparation, EscalaInput, EscalaShift } from "../types";
import { selectMonthlyClockReferences, type MonthlyClockChoice } from "../monthly/monthly-clock-selection";

import { manualShiftAt, manualShiftIssues, materializeManualShiftOverrides } from "../shift-catalog/manual-override";
import { exceedsShiftWorkBlock, turnoMealIssue, turnoMealMinimum } from "../shift-catalog/domain";
import { mealMinutes, nightWorkMinutes, paidMinutes, restOnlyReferences } from "./generation-references";
import { workforceClock } from "../workforce/workforce-clock";
import { reducedClockMinutes } from "../reduced-clock";
import { validateJourney, workJourney } from "../validation/validation-time";
import { protectedRestFrom } from "../validation/validation";
export { matchesRestOnlyReferences } from "./generation-references";

const dateOnlyClockIssues = new Set(["CLOSED_DATE", "HOLIDAY_WORK", "CCT_SUNDAY_CERTIFICATE", "CCT_HOLIDAY_CERTIFICATE"]);

function importedClockConflict(person: EscalaEmployee, reason: string): never {
  throw new EscalaError(
    422,
    "ESCALA_IMPORTED_CLOCK_CONFLICT",
    `Confira o horário oficial de ${person.registration} · ${person.name}. ${reason} A grade salva foi preservada.`,
  );
}

function officialFpre136Clock(
  input: EscalaInput,
  person: EscalaEmployee,
  days: readonly string[],
  weekHours: readonly number[],
  shifts: Map<string, EscalaShift>,
  configured?: EscalaShift,
): EscalaShift {
  const source = configured ?? importedShiftReference(person);
  if (!source || !weekHours.length || weekHours.some(hours => paidMinutes(source) !== hours * 12)) {
    importedClockConflict(
      person,
      configured
        ? "O horário padrão escolhido na Base Global não completa a jornada do planejamento em cinco dias. Confira as marcações escolhidas."
        : "As marcações da base não completam a jornada do planejamento em cinco dias. Confira o horário de segunda a sexta e o sábado no FPRE136.",
    );
  }
  if (usesMixed42(input, { ...person, simulationDailyMinutes: undefined }) && weekHours.includes(42)) {
    importedClockConflict(person, "A regra de 8h e 9h deste setor exige duas jornadas diárias. Confira a regra com a administração.");
  }
  if (!fitsStoreClosing(source, storeClosingMinutes(input))) {
    importedClockConflict(person, `A saída passa do fechamento de ${storeClosingLabel(input)}.`);
  }
  for (const date of days) {
    if (input.policy.closedDates.includes(date) || person.fixedOffDays.includes(dayOfWeek(date))) continue;
    const journey = workJourney({ employeeId: person.id, date, kind: "WORK", shiftId: source.id }, source);
    const issue = validateJourney(input, journey).find(
      ({ code, severity }) => code === "MEAL_INTERVAL_EXCESSIVE" || (severity === "ERROR" && !dateOnlyClockIssues.has(code)),
    );
    if (issue) importedClockConflict(person, issue.message);
  }
  if (configured) return configured;
  const geometry = preparedShiftSignature(source);
  const registered = person.shiftIds.map(id => shifts.get(id)).find(shift => shift && preparedShiftSignature(shift) === geometry);
  const existing = shifts.get(source.id);
  if (!registered && existing && preparedShiftSignature(existing) !== geometry) {
    importedClockConflict(person, "O identificador do horário na grade tem marcações diferentes das importadas.");
  }
  const fixed = registered ?? existing ?? source;
  shifts.set(fixed.id, fixed);
  return fixed;
}

/** Prepare a preview, without approving documents, inventing attendance or overwriting branch decisions. */
export function prepareGeneration(
  rawInput: EscalaInput,
  {
    officialFpre136EmployeeIds,
    preserveImplicitLocks = false,
  }: {
    officialFpre136EmployeeIds?: readonly string[];
    preserveImplicitLocks?: boolean;
  } = {},
): { input: EscalaInput; preparation: EscalaGenerationPreparation } {
  const defaults: EscalaInput = {
    ...rawInput,
    restRulesVersion: 3,
    simulation: true,
    policy: { ...rawInput.policy, maxConsecutiveWorkDays: effectiveWorkDayLimit(rawInput.policy) },
  };
  const input = applyBranchRestCalendar(applyLocalHolidayCalendar(applyFixedWeekendProfile(defaults)));
  const importedPolicy = fpre136ClockPolicy(input, officialFpre136EmployeeIds);
  assertImportedClockSuggestionAllowed(input, importedPolicy.preserveAll);
  const entryOnly = usesEntryOnlyClockProfile(input);
  const workbookHistory = workbookHistoryDates(input);
  const optionalHistoryEnd = [...workbookOptionalHistoryDates(input)].at(-1);
  const restClockHistoryEnd = input.generationMode === "REST_ONLY" ? optionalHistoryEnd : undefined;
  // Narrower workbook selections still keep 13–31 as the transition planning period.
  const outsideWorkbookTransition = (person: EscalaEmployee) =>
    optionalHistoryEnd !== undefined && (person.activeFrom > input.endDate || Boolean(person.activeUntil && person.activeUntil <= optionalHistoryEnd));
  const dates = dateRange(input.startDate, input.endDate);
  const restClockDates = restClockHistoryEnd ? dates.filter(date => date > restClockHistoryEnd) : dates;
  const operational = operationalEscalaInput(input);
  for (const person of operational.employees) {
    const error = fixedRestConfigurationError(person);
    if (error) throw new EscalaError(422, "ESCALA_FIXED_REST_CONFIG", error);
  }
  const holidayLock = assertHolidayLocks(operational);
  if (holidayLock)
    throw new EscalaError(
      422,
      "ESCALA_HOLIDAY_LOCK_CONFLICT",
      `Há um dia bloqueado em ${holidayLock}, quando a loja fecha por feriado. Confira e desbloqueie esse dia antes de gerar; nenhum bloqueio ou afastamento foi alterado.`,
    );
  const closing = storeClosingMinutes(input);
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const absentDaysByEmployee = new Map<string, Set<string>>();
  // Closed holidays are not workdays: a person absent on every other day needs no compatible clock for the month.
  const closedHolidayDaysByEmployee = new Map<string, Set<string>>();
  const fullyAbsentEmployees = new Set<string>();
  const savedWorkClocks = new Map<string, Set<string>>();
  const savedOrdinaryClocks = new Map<string, Set<string>>();
  const lockedWorkByEmployee = new Map<string, EscalaInput["assignments"]>();
  const lockedClockIds = new Map<string, string[]>();
  const commitmentsByEmployee = new Map<string, string[]>();
  const protectedWorkClocks = new Map<string, Set<string>>();
  const importedWorkByEmployee = new Map<string, EscalaInput["assignments"]>();
  const importedProtectedDays = importedPolicy.matchingEmployeeIds.size
    ? protectedRestFrom(input, preserveImplicitLocks ? "OPERATOR" : "NONE").lockedDays
    : new Set<string>();
  const employeesWithEditableWork = new Set<string>();
  const originalPeople = new Map(input.employees.map(person => [person.id, person]));
  for (const day of input.assignments) {
    if (day.locked || day.kind === "ABSENCE" || day.kind === "HOLIDAY") {
      const ids = commitmentsByEmployee.get(day.employeeId) ?? [];
      if (day.shiftId) ids.push(day.shiftId);
      commitmentsByEmployee.set(day.employeeId, ids);
    }
    if (input.generationMode === "REST_ONLY" && day.kind === "ABSENCE") {
      const absentDays = absentDaysByEmployee.get(day.employeeId) ?? new Set<string>();
      absentDays.add(day.date);
      absentDaysByEmployee.set(day.employeeId, absentDays);
    }
    if (day.kind === "HOLIDAY") {
      const holidays = closedHolidayDaysByEmployee.get(day.employeeId) ?? new Set<string>();
      holidays.add(day.date);
      closedHolidayDaysByEmployee.set(day.employeeId, holidays);
    }
    if (day.kind !== "WORK" || !day.shiftId) continue;
    if (day.locked) {
      const ids = lockedClockIds.get(day.employeeId) ?? [];
      ids.push(day.shiftId);
      lockedClockIds.set(day.employeeId, ids);
    }
    const clocks = savedWorkClocks.get(day.employeeId) ?? new Set<string>();
    clocks.add(day.shiftId);
    savedWorkClocks.set(day.employeeId, clocks);
    if (importedPolicy.matchingEmployeeIds.has(day.employeeId) && !workbookHistory.has(day.date)) {
      const importedWork = importedWorkByEmployee.get(day.employeeId) ?? [];
      importedWork.push(day);
      importedWorkByEmployee.set(day.employeeId, importedWork);
    }
    if (day.locked !== false && !workbookHistory.has(day.date)) {
      const protectedClocks = protectedWorkClocks.get(day.employeeId) ?? new Set<string>();
      protectedClocks.add(day.shiftId);
      protectedWorkClocks.set(day.employeeId, protectedClocks);
    }
    if (day.locked && !workbookHistory.has(day.date)) {
      const lockedWork = lockedWorkByEmployee.get(day.employeeId) ?? [];
      lockedWork.push(day);
      lockedWorkByEmployee.set(day.employeeId, lockedWork);
    }
    if (!day.locked) {
      employeesWithEditableWork.add(day.employeeId);
      const person = originalPeople.get(day.employeeId);
      if (person && !manualShiftAt(person, day.date)) {
        const ordinary = savedOrdinaryClocks.get(day.employeeId) ?? new Set<string>();
        ordinary.add(day.shiftId);
        savedOrdinaryClocks.set(day.employeeId, ordinary);
      }
    }
  }
  const invalidAutomaticMeal = (shift: EscalaShift, date = input.startDate) => {
    if (!isAutomaticPreparedShift(shift)) return false;
    const paid = paidMinutes(shift),
      interval = mealMinutes(shift);
    return (
      Boolean(turnoMealIssue(paid, interval, input.simulation, input.policy.allowShortMealSimulation)) ||
      interval < minimumMealMinutes(input.policy, paid, input.simulation) ||
      interval > maximumMealMinutes(input.policy, date)
    );
  };
  const adjustedEmployeeIds: string[] = [];
  const excludedEmployeeIds: string[] = [];
  const adaptedOptions = new Map<string, Set<string>>();
  const refreshedWorkforceClocks = new Set<string>();
  const manualOnlyEmployees = new Set<string>();
  const monthlyChoices: MonthlyClockChoice[] = [];
  const rememberChoice = (choice: MonthlyClockChoice) => {
    for (const shift of choice.candidates) {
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
    monthlyChoices.push(choice);
  };
  const weeks = planningWeekDates(input);
  const missingClocks: RestOnlyClockContext[] = [];
  let adjustedEmployees = input.employees.map(original => {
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
          date =>
            !workbookHistory.has(date) && date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil) && !manualShiftAt(person, date),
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
      if (input.generationMode !== "HOURS_ONLY") return reduced;
      const shiftIds = [...new Set([...reduced.shiftIds, ...person.shiftIds])];
      if (shiftIds.length > 12)
        throw new EscalaError(422, "ESCALA_SHIFT_OPTIONS_LIMIT", "A referência reduzida e os horários da grade excedem 12 alternativas.");
      return { ...reduced, shiftIds, ...(person.manualShiftOverrides?.length ? { manualShiftBaseIds: shiftIds } : {}) };
    }
    // A saved December prefix uses its recorded clocks and requires no selectable clock for those weeks.
    const weekHours = weeks
      .filter(week => {
        const end = week[week.length - 1];
        return (!restClockHistoryEnd || end > restClockHistoryEnd) && person.activeFrom <= end && (!person.activeUntil || person.activeUntil >= week[0]);
      })
      .map(week => effectiveWeeklyHours({ weeklyHours: hours }, week[0], input));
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
    if (input.generationMode === "REST_ONLY" || fixedForty) {
      // Only select an existing reference. Rebalancing blocks, moving clocks, or
      // converting a 6×1 journey are hour changes and require the other mode.
      const accepted = (shift: EscalaShift) =>
        fitsStoreClosing(shift, closing) &&
        !invalidAutomaticMeal(shift) &&
        !exceedsShiftWorkBlock(shift) &&
        (!branchClock || keepsClockAfterFirstEntry(branchClock, shift));
      const baseUsable = allowed.filter(shift => accepted(shift) && (!fixedForty || targets.has(paidMinutes(shift))));
      // A dated manual choice that already has the required daily duration also serves the dates it does not cover
      // (weekends, holidays), so the base clock does not have to repeat it; otherwise the whole month would be blocked.
      const covering = !usesBaseReference
        ? []
        : [...new Set((person.manualShiftOverrides ?? []).map(choice => choice.shiftId))]
            .flatMap(id => shifts.get(id) ?? [])
            .filter(
              shift =>
                accepted(shift) &&
                targets.has(paidMinutes(shift)) &&
                !baseUsable.some(other => other.id === shift.id) &&
                !baseUsable.some(other => paidMinutes(other) === paidMinutes(shift)),
            );
      const usable = [...baseUsable, ...covering];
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
  });
  if (missingClocks.length) {
    const [first, ...rest] = missingClocks;
    throw new RestOnlyClockRequired({
      ...first,
      ...(rest.length
        ? {
            others: rest
              .slice(0, 60)
              .map(({ employeeId, registration, name, requiredMinutes, availableMinutes }) => ({
                employeeId,
                registration,
                name,
                requiredMinutes,
                availableMinutes,
              })),
          }
        : {}),
    });
  }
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
