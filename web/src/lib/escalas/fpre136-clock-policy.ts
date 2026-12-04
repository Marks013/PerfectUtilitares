import { isEscalaPlanningParticipant, isRestPlanningExcludedRole, shortFpre136Minutes } from "./eligibility";
import { effectiveScheduleMode, fpre136WeeklyMinutes } from "./fpre136-schedule";
import { hasPreparedReducedClock } from "./reduced-clock";
import type { EscalaInput } from "./types";

type Fpre136ClockPolicy = {
  matchingEmployeeIds: ReadonlySet<string>;
  preserveAll: boolean;
};

type ClockPolicyInput = Pick<EscalaInput, "employees" | "defaultWeeklyHours"> & Partial<Pick<EscalaInput, "startDate" | "endDate">>;

export function fpre136ClockPolicy(input: ClockPolicyInput, officialFpre136EmployeeIds?: readonly string[]): Fpre136ClockPolicy {
  const matchingEmployeeIds = new Set<string>();
  if (!officialFpre136EmployeeIds?.length || input.defaultWeeklyHours !== 42) return { matchingEmployeeIds, preserveAll: false };
  const officialIds = new Set(officialFpre136EmployeeIds);
  const selectedMinutes = input.defaultWeeklyHours * 60;
  let considered = 0;
  for (const person of input.employees) {
    if (!isEscalaPlanningParticipant(person) || isRestPlanningExcludedRole(person.role)) continue;
    if ((input.endDate && person.activeFrom > input.endDate)
      || (input.startDate && person.activeUntil && person.activeUntil < input.startDate)) continue;
    const mode = effectiveScheduleMode(person);
    if (mode === "UNTIMED" || shortFpre136Minutes(person) !== undefined || (!person.sourceSchedule && hasPreparedReducedClock(person))) continue;
    considered++;
    if (mode === "MISSING" || !officialIds.has(person.id) || person.sourceSchedule?.report !== "FPRE136"
      || (person.weeklyHoursMode !== "BRANCH" && person.weeklyHours !== input.defaultWeeklyHours)) continue;
    if (fpre136WeeklyMinutes(person.sourceSchedule) === selectedMinutes) matchingEmployeeIds.add(person.id);
  }
  return { matchingEmployeeIds, preserveAll: matchingEmployeeIds.size > 0 && matchingEmployeeIds.size === considered };
}
