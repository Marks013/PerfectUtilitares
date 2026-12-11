import { addDays, dateRange, dayOfWeek } from "./dates";
import { applyLocalHolidayCalendar } from "./calendar";
import { isEscalaPlanningParticipant, isRestPlanningExcludedRole } from "./eligibility";
import { isMonthlyPlanningPeriod, planningWeekEnd, planningWeekStart } from "./planning-calendar";
import { applyBranchRestCalendar, usesFixedWeekendProfile } from "./rest-configuration";
import type { EscalaAssignment, EscalaInput } from "./types";

const worked = (kind: EscalaAssignment["kind"] | undefined) => kind === "WORK" || kind === "DUTY";

/** Find Saturday rests required by already confirmed work, without changing any records. */
export function requiredMonthlyBoundaryRests(input: EscalaInput): EscalaAssignment[] {
  if (!isMonthlyPlanningPeriod(input) || (input.restRulesVersion ?? 0) < 2
    || input.generationMode === "HOURS_ONLY" || usesFixedWeekendProfile(input)) return [];

  const { startDate, endDate } = input;
  const { policy } = applyBranchRestCalendar(applyLocalHolidayCalendar(input));
  const convention = { planningWeekStartsOn: input.planningWeekStartsOn };
  const closed = new Set(policy.closedDates);
  const holidays = new Set([...policy.holidayDates, ...(policy.paidHolidayDates ?? [])]);
  const within = (day: string) => day >= startDate && day <= endDate;
  const boundaryWeeks = [...new Set([startDate, endDate].map(date => planningWeekStart(date, convention)))]
    .map(head => dateRange(head, planningWeekEnd(head, convention)))
    .filter(week => week.some(date => !within(date)));
  const boundaryDates = new Set(boundaryWeeks.flat());
  const assignments = new Map(input.assignments.filter(day => boundaryDates.has(day.date))
    .map(day => [`${day.employeeId}:${day.date}`, day]));
  const nightClocks = new Set(input.shifts.filter(shift => shift.segments.some(segment => segment.kind !== "BREAK" && segment.end > 1440)).map(shift => shift.id));
  const transfers = input.trainingTransfers ?? [];
  return boundaryWeeks.flatMap(week => {
    const saturday = week.find(date => dayOfWeek(date) === 5);
    if (!saturday || !within(saturday) || saturday < policy.validFrom || saturday > policy.validUntil
      || closed.has(saturday) || holidays.has(saturday)
      || (input.scheduleWorkbookDates && !input.scheduleWorkbookDates.includes(saturday))) return [];
    const friday = addDays(saturday, -1);
    const previousDays = week.filter(date => date < startDate);
    return input.employees.flatMap(person => {
      const current = (date: string) => assignments.get(`${person.id}:${date}`);
      const existing = current(saturday);
      if (!isEscalaPlanningParticipant(person) || isRestPlanningExcludedRole(person.role)
        || (existing && existing.kind !== "OFF") || person.fixedOffDays.includes(5)
        || (person.activeFrom && person.activeFrom > saturday) || (person.activeUntil && person.activeUntil < saturday)
        || transfers.some(link => link.employeeId === person.id && link.startDate <= week[6] && link.endDate >= week[0])) return [];
      const neighbors = [...person.planningHistory ?? [], ...person.planningFuture ?? []];
      if ([current(friday), ...neighbors, ...person.history].some(day =>
        day?.date === friday && day.kind === "WORK" && nightClocks.has(day.shiftId ?? ""))) return [];
      const published = new Map(neighbors.map(day => [day.date, day.kind]));
      const attendance = new Map(person.history.map(day => [day.date, day.kind]));
      // Actual attendance must not contradict the published work evidence.
      const confirmed = previousDays.filter(date => worked(published.get(date)) && (!attendance.has(date) || worked(attendance.get(date))));
      const rest = [{ employeeId: person.id, date: saturday, kind: "OFF" as const, locked: false }];
      if (dayOfWeek(week[6]) === 5 && confirmed.length === 5) return rest;
      if (person.activeFrom > week[0] || (person.activeUntil && person.activeUntil < week[6])) return [];

      // All six other days must be settled. A closed weekday holiday removes
      // a workday, not an ordinary rest; if any editable day remains, do not
      // override the normal Saturday restriction.
      let work = 0, ordinaryRest = 0, closedHoliday = 0;
      for (const date of week) {
        if (date === saturday) continue;
        const saved = current(date);
        const isClosedHoliday = closed.has(date) && holidays.has(date);
        const kind = !within(date) ? published.get(date)
          : isClosedHoliday ? (!saved || saved.kind === "HOLIDAY" ? "HOLIDAY" : undefined)
            : saved?.locked === true && saved.kind !== "HOLIDAY" ? saved.kind : undefined;
        const actual = attendance.get(date);
        if (actual && actual !== kind && !(worked(actual) && worked(kind))) return [];
        if (worked(kind)) work++;
        else if (kind === "OFF") ordinaryRest++;
        else if (kind === "HOLIDAY" && dayOfWeek(date) !== 6) closedHoliday++;
        else return [];
      }
      return ordinaryRest === 1 && work === 5 - closedHoliday ? rest : [];
    });
  });
}

/** Show the required rest at creation, without making it a permanent manual lock. */
export function withRequiredMonthlyBoundaryRest(input: EscalaInput): EscalaInput {
  const existingRests = new Set(input.assignments.filter(day => day.kind === "OFF").map(day => `${day.employeeId}:${day.date}`));
  const rests = requiredMonthlyBoundaryRests(input).filter(day => !existingRests.has(`${day.employeeId}:${day.date}`));
  return rests.length ? { ...input, assignments: [...input.assignments, ...rests] } : input;
}
