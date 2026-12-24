import { EscalaError } from "../errors";
import type { RestOnlyClockContext } from "../rest/rest-only-clock-error";
import { applyBranchRestCalendar, applyFixedWeekendProfile, usesEntryOnlyClockProfile } from "../rest/rest-configuration";
import { fixedRestConfigurationError } from "../rest/fixed-rest";
import { applyLocalHolidayCalendar, assertHolidayLocks } from "../calendar/calendar";
import { operationalEscalaInput } from "../roster/eligibility";
import { fpre136ClockPolicy } from "../imports/fpre136-clock-policy";
import { assertImportedClockSuggestionAllowed } from "./generation-readiness";
import { dateRange, planningWeekDates, workbookHistoryDates, workbookOptionalHistoryDates } from "../dates";
import { effectiveWorkDayLimit, maximumMealMinutes, minimumMealMinutes } from "../validation/labor-rules";
import { isAutomaticPreparedShift, preparedShiftSignature } from "./preparation";
import { storeClosingMinutes } from "../hours/store-hours";
import type { EscalaEmployee, EscalaInput, EscalaShift } from "../types";
import type { MonthlyClockChoice } from "../monthly/monthly-clock-selection";

import { manualShiftAt } from "../shift-catalog/manual-override";
import { turnoMealIssue } from "../shift-catalog/domain";
import { mealMinutes, paidMinutes } from "./generation-references";
import { protectedRestFrom } from "../validation/validation";

/** Índices e acumuladores de uma única preparação; as etapas por pessoa registram o resultado aqui. */
export function createGenerationContext(rawInput: EscalaInput, officialFpre136EmployeeIds: readonly string[] | undefined, preserveImplicitLocks: boolean) {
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
  return {
    input,
    rawInput,
    officialFpre136EmployeeIds,
    preserveImplicitLocks,
    importedPolicy,
    entryOnly,
    workbookHistory,
    optionalHistoryEnd,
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
    commitmentsByEmployee,
    protectedWorkClocks,
    importedWorkByEmployee,
    importedProtectedDays,
    employeesWithEditableWork,
    invalidAutomaticMeal,
    adjustedEmployeeIds,
    excludedEmployeeIds,
    adaptedOptions,
    refreshedWorkforceClocks,
    manualOnlyEmployees,
    monthlyChoices,
    rememberChoice,
    weeks,
    missingClocks,
  };
}

export type GenerationContext = ReturnType<typeof createGenerationContext>;
