import { holidayCalendarFor } from "./calendar";
import { addDays, isDate, operationalDates } from "./dates";
import { isEscalaPlanningParticipant } from "./eligibility";
import type { EscalaEmployee, EscalaInput } from "./types";

export type VacationAdviceDay = {
  date: string;
  status: "suggested" | "avoid" | "unknown";
  reasons: { type: "OFF" | "HOLIDAY" | "ABSENCE" | "UNKNOWN"; date: string }[];
  endDate: string;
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
  const holidays = new Set([...input.policy.holidayDates, ...(input.policy.paidHolidayDates ?? [])]);
  if (input.policy.calendarMode === "LOCAL") {
    const endDate = isDate(nextBoundary) ? nextBoundary : "2099-12-31";
    for (const holiday of holidayCalendarFor({ branchCode: input.branchCode, startDate: firstDate, endDate }).holidays) {
      holidays.add(holiday.date);
    }
  }
  const participant = isEscalaPlanningParticipant(employee);
  const inEmployment = (date: string) => employee.activeFrom <= date && (!employee.activeUntil || date <= employee.activeUntil);

  return dates.map(date => {
    const endDate = addDays(date, durationDays - 1);
    if (!participant || !inEmployment(date)) return { date, status: "unknown", reasons: [{ type: "UNKNOWN", date }], endDate };

    const reasons: VacationAdviceDay["reasons"] = [];
    for (let offset = 0; offset <= 2; offset++) {
      const checkedDate = addDays(date, offset);
      const kind = inEmployment(checkedDate) ? assignments.get(checkedDate) : undefined;
      if (holidays.has(checkedDate) || kind === "HOLIDAY") reasons.push({ type: "HOLIDAY", date: checkedDate });
      else if (kind === "OFF") reasons.push({ type: "OFF", date: checkedDate });
      else if (kind === "ABSENCE" && offset === 0) reasons.push({ type: "ABSENCE", date: checkedDate });
      else if (!kind) reasons.push({ type: "UNKNOWN", date: checkedDate });
    }
    const confirmed = reasons.filter(reason => reason.type !== "UNKNOWN");
    if (confirmed.length) return { date, status: "avoid", reasons: confirmed, endDate };
    return { date, status: reasons.length ? "unknown" : "suggested", reasons, endDate };
  });
}
