import { addDays, dateRange, dayOfWeek } from "./dates";
import { isEscalaPlanningParticipant, isRestPlanningExcludedRole } from "./eligibility";
import { isMonthlyPlanningPeriod, planningWeekEnd, planningWeekStart } from "./planning-calendar";
import { applyBranchRestCalendar, usesFixedWeekendProfile } from "./rest-configuration";
import type { EscalaAssignment, EscalaInput } from "./types";

/** Find Saturday rests required by already confirmed work, without changing any records. */
export function requiredMonthlyBoundaryRests(input: EscalaInput): EscalaAssignment[] {
  if (!isMonthlyPlanningPeriod(input) || (input.restRulesVersion ?? 0) < 2
    || input.generationMode === "HOURS_ONLY" || usesFixedWeekendProfile(input)) return [];

  const { startDate, policy } = input;
  const convention = { planningWeekStartsOn: input.planningWeekStartsOn };
  const saturday = planningWeekEnd(startDate, convention);
  if (dayOfWeek(saturday) !== 5 || saturday > input.endDate || saturday < policy.validFrom || saturday > policy.validUntil) return [];
  if (input.scheduleWorkbookDates && !input.scheduleWorkbookDates.includes(saturday)) return [];
  const head = planningWeekStart(startDate, convention);
  if (head >= startDate) return [];
  const previousDays = dateRange(head, saturday).filter(date => date < startDate);
  // Only a fully known five-day run leaves no capacity, without needing to guess
  // marks or relax the general restriction on automatically choosing Saturdays.
  if (previousDays.length < 5) return [];
  const closed = new Set(applyBranchRestCalendar(input).policy.closedDates);
  if (closed.has(saturday) || policy.holidayDates.includes(saturday)
    || policy.paidHolidayDates?.includes(saturday)) return [];
  const existing = new Map(input.assignments.filter(day => day.date === saturday).map(day => [day.employeeId, day.kind]));
  const nightClocks = new Set(input.shifts.filter(shift => shift.segments.some(segment => segment.kind !== "BREAK" && segment.end > 1440)).map(shift => shift.id));
  const friday = addDays(saturday, -1);
  const currentOvernight = new Set(input.assignments.filter(day => day.date === friday && day.kind === "WORK" && nightClocks.has(day.shiftId ?? "")).map(day => day.employeeId));
  return input.employees.flatMap(person => {
    if (!isEscalaPlanningParticipant(person) || isRestPlanningExcludedRole(person.role)
      || (existing.has(person.id) && existing.get(person.id) !== "OFF") || person.fixedOffDays.includes(5)
      || (person.activeFrom && person.activeFrom > saturday) || (person.activeUntil && person.activeUntil < saturday)
      || currentOvernight.has(person.id)
      || input.trainingTransfers?.some(link => link.employeeId === person.id && link.startDate <= saturday && link.endDate >= saturday)) return [];
    if ([...person.planningHistory ?? [], ...person.history].some(day =>
      day.date === friday && day.kind === "WORK" && nightClocks.has(day.shiftId ?? ""))) return [];
    const published = new Map(person.planningHistory?.map(day => [day.date, day.kind]));
    const attendance = new Map(person.history.map(day => [day.date, day.kind]));
    const work = (kind: string | undefined) => kind === "WORK" || kind === "DUTY";
    // Actual attendance must not contradict the published work evidence.
    const confirmed = previousDays.filter(date => work(published.get(date)) && (!attendance.has(date) || work(attendance.get(date))));
    return confirmed.length === 5 ? [{ employeeId: person.id, date: saturday, kind: "OFF" as const, locked: false }] : [];
  });
}

/** Show the required rest at creation, without making it a permanent manual lock. */
export function withRequiredMonthlyBoundaryRest(input: EscalaInput): EscalaInput {
  const existingRests = new Set(input.assignments.filter(day => day.kind === "OFF").map(day => `${day.employeeId}:${day.date}`));
  const rests = requiredMonthlyBoundaryRests(input).filter(day => !existingRests.has(`${day.employeeId}:${day.date}`));
  return rests.length ? { ...input, assignments: [...input.assignments, ...rests] } : input;
}
