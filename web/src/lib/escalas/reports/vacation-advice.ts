import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { addDays, dayOfWeek, isDate, operationalDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { applyBranchRestCalendar, usesFixedWeekendProfile } from "../rest/rest-configuration";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "../types";

export const vacationStartRestrictions = "As férias não podem começar no sábado, no domingo nem nos dois dias que antecedem uma folga semanal ou feriado.";

export type VacationAdviceDay = {
  date: string;
  status: "suggested" | "avoid" | "unknown";
  reasons: { type: "SATURDAY_START" | "SUNDAY_START" | "OFF" | "FIXED_REST" | "CLOSURE" | "HOLIDAY" | "ABSENCE" | "UNKNOWN"; date: string }[];
  rest?: "OFF" | "FIXED_REST" | "CARRIED_OPEN_HOLIDAY_REST" | "CARRIED_CLOSED_HOLIDAY_REST";
};

type AdviceCalendar = {
  dates: readonly string[];
  endDate: string;
  nextBoundary: string;
  holidays: ReadonlySet<string>;
  closures: ReadonlySet<string>;
  fixedWeekend: boolean;
};

/** Feriados e fechamentos até dois dias depois do fim, usados pela regra e pela aba da planilha. */
export function vacationCalendar(input: EscalaInput, dates: readonly string[], lastDate: string): AdviceCalendar {
  const nextBoundary = addDays(lastDate, 2);
  const calendarEnd = nextBoundary > input.endDate && isDate(nextBoundary) ? nextBoundary : input.endDate;
  const { policy } = applyBranchRestCalendar(applyLocalHolidayCalendar({ ...input, endDate: calendarEnd, demands: [] }));
  return {
    dates,
    endDate: input.endDate,
    nextBoundary,
    holidays: new Set(policy.holidayDates),
    closures: new Set(policy.closedDates),
    fixedWeekend: usesFixedWeekendProfile(input),
  };
}

export function buildTeamVacationAdvice(input: EscalaInput, employees: readonly EscalaEmployee[]) {
  if (!employees.length) return [];
  const dates = operationalDates(input);
  const lastDate = dates.at(-1);
  if (!lastDate) return employees.map(employee => ({ employee, days: [] as VacationAdviceDay[] }));

  const operational = new Set(dates);
  const assignments = new Map(employees.map(employee => [employee.id, new Map<string, EscalaAssignment>()]));
  for (const day of input.assignments) {
    const personAssignments = assignments.get(day.employeeId);
    if (personAssignments && operational.has(day.date)) personAssignments.set(day.date, day);
  }
  const calendar = vacationCalendar(input, dates, lastDate);
  return employees.map(employee => ({ employee, days: adviceForEmployee(calendar, employee, assignments.get(employee.id)) }));
}

export function buildVacationAdvice(input: EscalaInput, employee: EscalaEmployee): VacationAdviceDay[] {
  return buildTeamVacationAdvice(input, [employee])[0]?.days ?? [];
}

function adviceForEmployee(
  { dates, endDate, nextBoundary, holidays, closures, fixedWeekend }: AdviceCalendar,
  employee: EscalaEmployee,
  assignments: ReadonlyMap<string, EscalaAssignment> | undefined,
): VacationAdviceDay[] {
  const future = new Map<string, EscalaAssignment>();
  for (const day of employee.planningFuture ?? []) {
    if (day.employeeId === employee.id && day.date > endDate && day.date <= nextBoundary) future.set(day.date, day);
  }
  const fixedRestDays = new Set(fixedWeekend ? [5, 6] : employee.fixedOffDays);
  const participant = isEscalaPlanningParticipant(employee);
  const inEmployment = (date: string) => employee.activeFrom <= date && (!employee.activeUntil || date <= employee.activeUntil);

  return dates.map(date => {
    if (!participant || !inEmployment(date)) return { date, status: "unknown", reasons: [{ type: "UNKNOWN", date }] };

    let rest: VacationAdviceDay["rest"];
    const reasons: VacationAdviceDay["reasons"] = [];
    const weekday = dayOfWeek(date);
    if (weekday === 5) reasons.push({ type: "SATURDAY_START", date });
    if (weekday === 6) reasons.push({ type: "SUNDAY_START", date });
    for (let offset = 0; offset <= 2; offset++) {
      const checkedDate = addDays(date, offset);
      const assignment = inEmployment(checkedDate) ? (future.get(checkedDate) ?? assignments?.get(checkedDate)) : undefined;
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
    return {
      date,
      ...(rest ? { rest } : {}),
      status: conflicts.length ? "avoid" : reasons.length ? "unknown" : "suggested",
      reasons: conflicts.length ? conflicts : reasons,
    };
  });
}
