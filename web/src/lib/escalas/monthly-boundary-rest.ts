import { addDays, dateRange, dayOfWeek } from "./dates";
import { applyLocalHolidayCalendar, closedHolidayDates, isPlanningClosedHoliday, operationalClosedHolidayDates } from "./calendar";
import { isEscalaPlanningParticipant, isRestPlanningExcludedRole } from "./eligibility";
import { isMonthlyPlanningPeriod, planningWeekEnd, planningWeekStart } from "./planning-calendar";
import { applyBranchRestCalendar, usesFixedWeekendProfile } from "./rest-configuration";
import { usesSoftMonthlyCarry } from "./monthly-carry-guard";
import type { EscalaAssignment, EscalaInput } from "./types";

const worked = (kind: EscalaAssignment["kind"] | undefined) => kind === "WORK" || kind === "DUTY";

/** Find Saturday rests required by already confirmed work, without changing any records. */
export function requiredMonthlyBoundaryRests(input: EscalaInput): EscalaAssignment[] {
  if (!isMonthlyPlanningPeriod(input) || (input.restRulesVersion ?? 0) < 2
    || input.generationMode === "HOURS_ONLY" || usesFixedWeekendProfile(input)) return [];

  const { startDate, endDate } = input;
  const effective = applyBranchRestCalendar(applyLocalHolidayCalendar(input));
  const { policy } = effective;
  const convention = { planningWeekStartsOn: input.planningWeekStartsOn };
  const closed = new Set(policy.closedDates);
  const holidays = new Set([...policy.holidayDates, ...(policy.paidHolidayDates ?? [])]);
  const officialClosed = closedHolidayDates(effective), operationalClosed = operationalClosedHolidayDates(effective);
  const softCarry = usesSoftMonthlyCarry(input);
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
        || (existing && existing.kind !== "OFF" && !(worked(existing.kind) && existing.locked === false && (!existing.monthlyCarry || softCarry)))
        || person.fixedOffDays.includes(5)
        || (person.activeFrom && person.activeFrom > saturday) || (person.activeUntil && person.activeUntil < saturday)
        || transfers.some(link => link.employeeId === person.id && link.startDate <= week[6] && link.endDate >= week[0])) return [];
      const neighbors = [...person.planningHistory ?? [], ...person.planningFuture ?? []];
      if ([current(friday), ...neighbors, ...person.history].some(day =>
        day?.date === friday && day.kind === "WORK" && nightClocks.has(day.shiftId ?? ""))) return [];
      const published = new Map(neighbors.map(day => [day.date, day.kind]));
      const attendance = new Map(person.history.map(day => [day.date, day.kind]));
      if (attendance.has(saturday) && attendance.get(saturday) !== "OFF") return [];
      // Actual attendance must not contradict the published work evidence.
      const confirmed = previousDays.filter(date => worked(published.get(date)) && (!attendance.has(date) || worked(attendance.get(date))));
      const rest = [{ employeeId: person.id, date: saturday, kind: "OFF" as const, locked: false }];
      if (dayOfWeek(week[6]) === 5 && confirmed.length === 5) {
        const sixth = week.find(date => date !== saturday && !confirmed.includes(date));
        if (!sixth || (attendance.has(sixth) && attendance.get(sixth) !== "OFF")) return [];
        if (!within(sixth)) return published.get(sixth) === "OFF" ? rest : [];
        if (closed.has(sixth) && holidays.has(sixth)) return [];
        const mark = current(sixth);
        return !mark || mark.kind === "OFF" || worked(mark.kind) && mark.locked === false && (!mark.monthlyCarry || softCarry) ? rest : [];
      }
      if (person.activeFrom > week[0] || (person.activeUntil && person.activeUntil < week[6])) return [];

      // All six other days must be settled. A closed weekday holiday removes
      // a workday, not an ordinary rest; if any editable day remains, do not
      // override the normal Saturday restriction.
      let work = 0, restCount = 0, closedHoliday = 0;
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
        else if (kind === "OFF") restCount++;
        else if (kind === "HOLIDAY") {
          // Match the weekly validator: only an official closed Sunday counts as rest.
          if (dayOfWeek(date) === 6 && (officialClosed.has(date)
            || !within(date) && !operationalClosed.has(date) && isPlanningClosedHoliday(date))) restCount++;
          else closedHoliday++;
        }
        else return [];
      }
      return restCount === 1 && work === 5 - closedHoliday ? rest : [];
    });
  });
}

/** Show the required rest at creation, without making it a permanent manual lock. */
export function withRequiredMonthlyBoundaryRest(input: EscalaInput): EscalaInput {
  const key = (day: EscalaAssignment) => `${day.employeeId}:${day.date}`;
  const present = new Map(input.assignments.map(day => [key(day), day]));
  const rests = new Map(requiredMonthlyBoundaryRests(input).filter(day => present.get(key(day))?.kind !== "OFF").map(day => [key(day), day]));
  if (!rests.size) return input;
  return { ...input, assignments: [...input.assignments.map(day => rests.get(key(day)) ?? day),
    ...[...rests].filter(([id]) => !present.has(id)).map(([, day]) => day)] };
}
