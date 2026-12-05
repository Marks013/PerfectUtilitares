import { applyLocalHolidayCalendar } from "./calendar";
import { addDays, dayOfWeek, isDate, operationalDates } from "./dates";
import { isEscalaPlanningParticipant } from "./eligibility";
import { applyBranchRestCalendar, usesFixedWeekendProfile } from "./rest-configuration";
import type { EscalaEmployee, EscalaInput } from "./types";

export type VacationAdviceDay = {
  date: string;
  status: "suggested" | "avoid" | "unknown";
  reasons: { type: "OFF" | "FIXED_REST" | "CLOSURE" | "HOLIDAY" | "ABSENCE" | "EMPLOYMENT_END" | "CALENDAR_LIMIT" | "UNKNOWN"; date: string }[];
  rest?: "OFF" | "FIXED_REST" | "CARRIED_OPEN_HOLIDAY_REST" | "CARRIED_CLOSED_HOLIDAY_REST";
  endDate?: string;
  visibleUntil?: string;
};

export function buildVacationAdvice(input: EscalaInput, employee: EscalaEmployee, durationDays: number): VacationAdviceDay[] {
  if (!Number.isSafeInteger(durationDays) || durationDays < 1) return [];
  const dates = operationalDates(input);
  const firstDate = dates[0];
  const lastDate = dates.at(-1);
  if (!firstDate || !lastDate) return [];
  try {
    addDays(lastDate, durationDays - 1);
  } catch (error) {
    if (error instanceof RangeError) return [];
    throw error;
  }

  const operational = new Set(dates);
  const assignments = new Map(input.assignments.filter(day => day.employeeId === employee.id && operational.has(day.date))
    .map(day => [day.date, day]));
  const nextBoundary = addDays(lastDate, 2);
  for (const day of employee.planningFuture ?? []) {
    if (day.employeeId === employee.id && day.date > input.endDate && day.date <= nextBoundary) assignments.set(day.date, day);
  }
  const calendarEnd = nextBoundary > input.endDate && isDate(nextBoundary) ? nextBoundary : input.endDate;
  const { policy } = applyBranchRestCalendar(applyLocalHolidayCalendar({ ...input, endDate: calendarEnd, demands: [] }));
  const holidays = new Set(policy.holidayDates);
  const closures = new Set(policy.closedDates);
  const fixedRestDays = new Set(usesFixedWeekendProfile(input) ? [5, 6] : employee.fixedOffDays);
  const participant = isEscalaPlanningParticipant(employee);
  const inEmployment = (date: string) => employee.activeFrom <= date && (!employee.activeUntil || date <= employee.activeUntil);

  return dates.map(date => {
    const finish = addDays(date, durationDays - 1);
    const endDate = isDate(finish) ? finish : undefined;
    const period = { date, endDate, ...(endDate && endDate > lastDate ? { visibleUntil: lastDate } : {}) };
    const calendarLimit = endDate ? [] : [{ type: "CALENDAR_LIMIT" as const, date }];
    if (!participant || !inEmployment(date)) return { ...period, status: "unknown", reasons: [{ type: "UNKNOWN", date }, ...calendarLimit] };

    let rest: VacationAdviceDay["rest"];
    const reasons: VacationAdviceDay["reasons"] = [];
    for (let offset = 0; offset <= 2; offset++) {
      const checkedDate = addDays(date, offset);
      const assignment = inEmployment(checkedDate) ? assignments.get(checkedDate) : undefined;
      const kind = assignment?.kind;
      if (offset === 0 && assignment) {
        if (kind === "OFF") rest = assignment.carriedHolidayRest ? "CARRIED_OPEN_HOLIDAY_REST" : "OFF";
        if (kind === "HOLIDAY" && assignment.carriedHolidayRest) rest = "CARRIED_CLOSED_HOLIDAY_REST";
      }
      if (holidays.has(checkedDate) || kind === "HOLIDAY") reasons.push({ type: "HOLIDAY", date: checkedDate });
      else if (kind === "OFF") reasons.push({ type: "OFF", date: checkedDate });
      else if (kind === "ABSENCE" && offset === 0) reasons.push({ type: "ABSENCE", date: checkedDate });
      else if (closures.has(checkedDate)) reasons.push({ type: "CLOSURE", date: checkedDate });
      else if (!kind) {
        const fixed = inEmployment(checkedDate) && isDate(checkedDate) && fixedRestDays.has(dayOfWeek(checkedDate));
        if (fixed && offset === 0) rest = "FIXED_REST";
        reasons.push({ type: fixed ? "FIXED_REST" : "UNKNOWN", date: checkedDate });
      }
    }
    const conflicts = reasons.filter(reason => reason.type !== "UNKNOWN");
    const details = [...(conflicts.length ? conflicts : reasons), ...calendarLimit];
    if (employee.activeUntil && endDate && endDate > employee.activeUntil) {
      details.push({ type: "EMPLOYMENT_END", date: employee.activeUntil });
    }
    return { ...period, ...(rest ? { rest } : {}), status: conflicts.length ? "avoid" : details.length ? "unknown" : "suggested", reasons: details };
  });
}
