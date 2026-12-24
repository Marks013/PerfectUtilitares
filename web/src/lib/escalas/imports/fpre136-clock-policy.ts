import { planningWeekDates } from "../dates";
import { isEscalaPlanningParticipant, isRestPlanningExcludedRole, shortFpre136Minutes } from "../roster/eligibility";
import { effectiveScheduleMode, fpre136WeekdayMinutes, fpre136WeeklyMinutes, hasFpre136FortyHourWeek } from "./fpre136-schedule";
import { effectiveWeeklyHours } from "../validation/labor-rules";
import { hasPreparedReducedClock, paidMinutes, reducedClockMinutes } from "../hours/reduced-clock";
import type { EscalaInput } from "../types";
import { workforceClock } from "../workforce/workforce-clock";

type Fpre136ClockPolicy = {
  matchingEmployeeIds: ReadonlySet<string>;
  preserveAll: boolean;
};

type ClockPolicyInput = Pick<EscalaInput, "employees" | "defaultWeeklyHours"> &
  Partial<Pick<EscalaInput, "startDate" | "endDate" | "planningWeekStartsOn" | "shifts">>;

export function fpre136ClockPolicy(input: ClockPolicyInput, officialFpre136EmployeeIds?: readonly string[]): Fpre136ClockPolicy {
  const matchingEmployeeIds = new Set<string>();
  if (!officialFpre136EmployeeIds?.length || input.defaultWeeklyHours !== 42) return { matchingEmployeeIds, preserveAll: false };
  const officialIds = new Set(officialFpre136EmployeeIds);
  const selectedMinutes = input.defaultWeeklyHours * 60;
  const shifts = new Map(input.shifts?.map(shift => [shift.id, shift]));
  const weeksBelowSelectedLoad =
    input.startDate && input.endDate
      ? planningWeekDates({ ...input, startDate: input.startDate, endDate: input.endDate }).filter(
          week => effectiveWeeklyHours({ weeklyHours: input.defaultWeeklyHours }, week[0], input) < input.defaultWeeklyHours,
        )
      : [];
  let considered = 0;
  for (const person of input.employees) {
    if (!isEscalaPlanningParticipant(person) || isRestPlanningExcludedRole(person.role)) continue;
    if ((input.endDate && person.activeFrom > input.endDate) || (input.startDate && person.activeUntil && person.activeUntil < input.startDate)) continue;
    const mode = effectiveScheduleMode(person);
    const configured = workforceClock(person, shifts);
    if (
      mode === "UNTIMED" ||
      person.journey ||
      hasFpre136FortyHourWeek(person) ||
      shortFpre136Minutes(person) !== undefined ||
      (!person.sourceSchedule && hasPreparedReducedClock(person)) ||
      (configured && reducedClockMinutes(person, shifts) !== undefined)
    )
      continue;
    considered++;
    if (
      mode === "MISSING" ||
      !officialIds.has(person.id) ||
      person.sourceSchedule?.report !== "FPRE136" ||
      (person.weeklyHoursMode !== "BRANCH" && person.weeklyHours !== input.defaultWeeklyHours)
    )
      continue;
    if (weeksBelowSelectedLoad.some(week => person.activeFrom <= week[week.length - 1] && (!person.activeUntil || person.activeUntil >= week[0]))) continue;
    if (fpre136WeeklyMinutes(person.sourceSchedule) !== selectedMinutes) continue;
    // An equal six-day load can still need a different clock for five workdays.
    const fitsFiveWorkdays =
      fpre136WeekdayMinutes(person.sourceSchedule.weekday) === selectedMinutes / 5 || (configured && paidMinutes(configured) === selectedMinutes / 5);
    if (fitsFiveWorkdays) matchingEmployeeIds.add(person.id);
  }
  return { matchingEmployeeIds, preserveAll: matchingEmployeeIds.size > 0 && matchingEmployeeIds.size === considered };
}
