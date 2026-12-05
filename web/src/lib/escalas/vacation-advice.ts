import { applyLocalHolidayCalendar } from "./calendar";
import { addDays, dayOfWeek, isDate, operationalDates } from "./dates";
import { isEscalaPlanningParticipant } from "./eligibility";
import { applyBranchRestCalendar, usesFixedWeekendProfile } from "./rest-configuration";
import type { EscalaEmployee, EscalaInput } from "./types";

export type VacationAdviceDay = {
  date: string;
  status: "suggested" | "avoid" | "unknown";
  reasons: { type: "OFF" | "FIXED_REST" | "CLOSURE" | "HOLIDAY" | "ABSENCE" | "EMPLOYMENT_END" | "UNKNOWN"; date: string }[];
  endDate: string;
  visibleUntil?: string;
};

export function buildVacationAdvice(input: EscalaInput, employee: EscalaEmployee, durationDays: number): VacationAdviceDay[] {
  if (!Number.isSafeInteger(durationDays) || durationDays < 1) return [];
  const dates = operationalDates(input);
  const firstDate = dates[0];
  const lastDate = dates.at(-1);
  if (!firstDate || !lastDate) return [];
  try {
    if (!isDate(addDays(lastDate, durationDays - 1))) return [];
  } catch (error) {
    if (error instanceof RangeError) return [];
    throw error;
  }

  const operational = new Set(dates);
  const assignments = new Map(input.assignments.filter(day => day.employeeId === employee.id && operational.has(day.date))
    .map(day => [day.date, day.kind]));
  const nextBoundary = addDays(lastDate, 2);
  for (const day of employee.planningFuture ?? []) {
    if (day.employeeId === employee.id && day.date > input.endDate && day.date <= nextBoundary) assignments.set(day.date, day.kind);
  }
  const calendarEnd = nextBoundary > input.endDate && isDate(nextBoundary) ? nextBoundary : input.endDate;
  const { policy } = applyBranchRestCalendar(applyLocalHolidayCalendar({ ...input, endDate: calendarEnd, demands: [] }));
  const holidays = new Set(policy.holidayDates);
  const closures = new Set(policy.closedDates);
  const fixedRestDays = new Set(usesFixedWeekendProfile(input) ? [5, 6] : employee.fixedOffDays);
  const participant = isEscalaPlanningParticipant(employee);
  const inEmployment = (date: string) => employee.activeFrom <= date && (!employee.activeUntil || date <= employee.activeUntil);

  return dates.map(date => {
    const endDate = addDays(date, durationDays - 1);
    const period = { date, endDate, ...(endDate > lastDate ? { visibleUntil: lastDate } : {}) };
    if (!participant || !inEmployment(date)) return { ...period, status: "unknown", reasons: [{ type: "UNKNOWN", date }] };

    const reasons: VacationAdviceDay["reasons"] = [];
    for (let offset = 0; offset <= 2; offset++) {
      const checkedDate = addDays(date, offset);
      const kind = inEmployment(checkedDate) ? assignments.get(checkedDate) : undefined;
      if (holidays.has(checkedDate) || kind === "HOLIDAY") reasons.push({ type: "HOLIDAY", date: checkedDate });
      else if (kind === "OFF") reasons.push({ type: "OFF", date: checkedDate });
      else if (kind === "ABSENCE" && offset === 0) reasons.push({ type: "ABSENCE", date: checkedDate });
      else if (closures.has(checkedDate)) reasons.push({ type: "CLOSURE", date: checkedDate });
      else if (!kind) {
        const fixed = inEmployment(checkedDate) && isDate(checkedDate) && fixedRestDays.has(dayOfWeek(checkedDate));
        reasons.push({ type: fixed ? "FIXED_REST" : "UNKNOWN", date: checkedDate });
      }
    }
    const conflicts = reasons.filter(reason => reason.type !== "UNKNOWN");
    const details = conflicts.length ? conflicts : reasons;
    if (employee.activeUntil && endDate > employee.activeUntil) {
      details.push({ type: "EMPLOYMENT_END", date: employee.activeUntil });
    }
    return { ...period, status: conflicts.length ? "avoid" : details.length ? "unknown" : "suggested", reasons: details };
  });
}
