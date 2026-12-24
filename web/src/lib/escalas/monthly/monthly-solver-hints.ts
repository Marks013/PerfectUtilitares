import { dayOfWeek, operationalDates, visibleDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { isLegacyWorkbookDate } from "../validation/labor-rules";
import { precedesMonthlyPeriod, scheduledMonth } from "./monthly-creation";
import { isDecember2026Cutover, planningWeeks, planningWeekStartsOn } from "../calendar/planning-calendar";
import { preparedShiftSignature } from "../generation/preparation";
import { manualShiftAt } from "../shift-catalog/manual-override";
import { outboundTrainingDates } from "../training/training-coverage";
import type { EscalaEmployee, EscalaInput } from "../types";

export type MonthlySolverHints = {
  clocks: ReadonlyMap<string, string>;
  restDays: ReadonlyMap<string, number[]>;
};

function byRegistration(people: EscalaEmployee[]) {
  const index = new Map<string, EscalaEmployee | null>();
  for (const person of people) {
    const registration = person.registration.trim();
    if (registration) index.set(registration, index.has(registration) ? null : person);
  }
  return index;
}

function editedPeople(input: EscalaInput) {
  const days = new Set(visibleDates(input));
  return new Set(
    input.assignments
      .filter(day => days.has(day.date) && !day.monthlyCarry && (day.kind === "WORK" || day.kind === "OFF" || day.kind === "DUTY"))
      .map(day => day.employeeId),
  );
}

/** Existing ordinary days are an explicit choice for the target month. */
export function canUseMonthlySolverHints(input: EscalaInput) {
  if (input.generationMode === "HOURS_ONLY" || isDecember2026Cutover(input) || !scheduledMonth(input)) return false;
  const edited = editedPeople(input);
  return input.employees.some(person => isEscalaPlanningParticipant(person) && !edited.has(person.id));
}

/** Carry independent evidence, not individual dated assignments or protected history. */
export function monthlySolverHints(target: EscalaInput, source: EscalaInput): MonthlySolverHints {
  const clocks = new Map<string, string>(),
    restDays = new Map<string, number[]>();
  if (
    target.generationMode === "HOURS_ONLY" ||
    isDecember2026Cutover(target) ||
    source.needsRegeneration ||
    source.branchCode !== target.branchCode ||
    !precedesMonthlyPeriod(source, target) ||
    planningWeekStartsOn(source) !== planningWeekStartsOn(target)
  )
    return { clocks, restDays };
  const previous = byRegistration(source.employees),
    wanted = byRegistration(target.employees);
  const training = outboundTrainingDates(source);
  const edited = editedPeople(target);
  const visible = new Set(
    isDecember2026Cutover(source) && source.scheduleWorkbookDates ? operationalDates(source).filter(date => !isLegacyWorkbookDate(date)) : visibleDates(source),
  );
  const excluded = new Set([...source.policy.closedDates, ...source.policy.holidayDates, ...(source.policy.paidHolidayDates ?? [])]);
  const evidenceDates = new Map<string, { week: string; weekday: number; fullWeek: boolean }>();
  for (const week of planningWeeks(source)) {
    const fullWeek = week.dates.length === 7 && visible.has(week.startDate) && visible.has(week.endDate);
    for (const date of week.dates) {
      if (visible.has(date) && !excluded.has(date)) evidenceDates.set(date, { week: week.startDate, weekday: dayOfWeek(date), fullWeek });
    }
  }
  const geometry = new Map(source.shifts.map(shift => [shift.id, preparedShiftSignature(shift)]));
  const priorClocks = new Map<string, Set<string | undefined>>(),
    workedWeeks = new Map<string, Set<string>>();
  const weekdays = new Map<string, Array<{ observed: number; rest: number }>>();
  const matches = new Map<string, { prior: EscalaEmployee; person: EscalaEmployee }>();
  for (const [registration, person] of wanted) {
    const prior = previous.get(registration);
    if (
      person &&
      prior &&
      !edited.has(person.id) &&
      isEscalaPlanningParticipant(person) &&
      isEscalaPlanningParticipant(prior) &&
      prior.sector === person.sector &&
      prior.role === person.role &&
      prior.weeklyHours === person.weeklyHours &&
      prior.weeklyHoursMode === person.weeklyHoursMode &&
      JSON.stringify(prior.sourceSchedule ?? null) === JSON.stringify(person.sourceSchedule ?? null)
    ) {
      matches.set(prior.id, { prior, person });
    }
  }
  for (const day of source.assignments) {
    const match = matches.get(day.employeeId);
    const date = evidenceDates.get(day.date);
    if (!match || !date || training.get(day.employeeId)?.has(day.date) || (day.locked && !day.monthlyCarry) || day.kind === "ABSENCE" || day.kind === "HOLIDAY")
      continue;
    const { prior, person } = match;
    if (
      day.date < prior.activeFrom ||
      (prior.activeUntil && day.date > prior.activeUntil) ||
      manualShiftAt(prior, day.date) ||
      prior.manualShiftByDate?.[day.date]
    )
      continue;
    if (day.kind === "WORK" && target.generationMode !== "REST_ONLY") {
      const signatures = priorClocks.get(person.id) ?? new Set<string | undefined>();
      signatures.add(day.shiftId ? geometry.get(day.shiftId) : undefined);
      priorClocks.set(person.id, signatures);
      const weeks = workedWeeks.get(person.id) ?? new Set<string>();
      weeks.add(date.week);
      workedWeeks.set(person.id, weeks);
    }
    if (!date.fullWeek || prior.offMode === "FIXED" || person.offMode === "FIXED" || person.preferredOffDays.length) continue;
    const counts = weekdays.get(person.id) ?? Array.from({ length: 7 }, () => ({ observed: 0, rest: 0 }));
    const weekday = counts[date.weekday];
    weekday.observed++;
    if (day.kind === "OFF") weekday.rest++;
    weekdays.set(person.id, counts);
  }
  for (const [id, signatures] of priorClocks) {
    const [signature] = signatures;
    if (signature && signatures.size === 1 && (workedWeeks.get(id)?.size ?? 0) >= 2) clocks.set(id, signature);
  }
  for (const { person } of matches.values()) {
    const days = (weekdays.get(person.id) ?? [])
      .map(({ observed, rest }, weekday) => ({ observed, rest, weekday }))
      .filter(({ observed, rest, weekday }) => weekday !== 5 && !person.fixedOffDays.includes(weekday) && rest >= 2 && rest * 3 >= observed * 2)
      .sort((a, b) => b.rest / b.observed - a.rest / a.observed || b.rest - a.rest || a.weekday - b.weekday)
      .slice(0, 2)
      .map(item => item.weekday);
    if (days.length) restDays.set(person.id, days);
  }
  return { clocks, restDays };
}
