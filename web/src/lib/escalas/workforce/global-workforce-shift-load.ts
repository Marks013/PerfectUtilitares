import { fpre136WeekdayMinutes } from "../imports/fpre136-schedule";
import { dailyMinuteCeiling, legalWeeklyHours } from "../validation/labor-rules";
import { paidMinutes } from "../hours/reduced-clock";
import { journeyDailyMinutes } from "../hours/journey";
import { escalaDuration } from "../dates";
import type { EscalaEmployee, EscalaShift } from "../types";

type ClockSource = Partial<Pick<EscalaEmployee, "sourceSchedule" | "shiftIds" | "originalShiftIds" | "fixedImportedShiftId" | "weeklyHours" | "journey">>;

export function workforceShiftLoadCheck(employee: ClockSource, shifts: readonly EscalaShift[], date: string) {
  const ids = employee.fixedImportedShiftId ? [employee.fixedImportedShiftId] : (employee.originalShiftIds ?? employee.shiftIds ?? []);
  const existing = shifts.filter(shift => ids.includes(shift.id)).map(paidMinutes);
  const source = employee.sourceSchedule?.weekday;
  const knownDaily = (source ? fpre136WeekdayMinutes(source) : null) ?? (existing.length ? Math.max(...existing) : null);
  const dailyLimit = Math.min(knownDaily ?? Infinity, dailyMinuteCeiling(date), Math.min(employee.weeklyHours ?? Infinity, legalWeeklyHours(date)) * 12);
  const chosen = employee.journey && journeyDailyMinutes[employee.journey];
  return (duration: number) => {
    if (chosen)
      return duration === chosen
        ? null
        : {
            code: "ESCALA_WORKFORCE_JOURNEY_SHIFT",
            message: `O horário precisa somar ${escalaDuration(chosen)} por dia, a jornada escolhida no cadastro.`,
          };
    if (knownDaily !== null && knownDaily <= 360 && duration !== knownDaily)
      return {
        code: "ESCALA_WORKFORCE_REDUCED_SHIFT",
        message: "O novo horário precisa manter a duração da jornada reduzida já cadastrada.",
      };
    return duration > dailyLimit
      ? {
          code: "ESCALA_WORKFORCE_SHIFT_LOAD",
          message: "O novo horário não pode ampliar a jornada diária ou semanal do cadastro.",
        }
      : null;
  };
}
