import { addDays, dayOfWeek } from "../dates";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "../types";

type CutWeek = {
  /** Days of the civil week inside the period and the employment. */
  inside: readonly string[];
  /** The other days of that week, before or after the period, within the employment. */
  outside: readonly string[];
  byDate: ReadonlyMap<string, EscalaAssignment>;
  approvedHolidayRests: ReadonlySet<string>;
  closedHolidays: ReadonlySet<string>;
  holidayUsesSundayRest: (date: string) => boolean;
  isRegularRest: (date: string) => boolean;
  isLocked: (record: EscalaAssignment) => boolean;
  outsideWorkbook: (date: string) => boolean;
};

/** A week the period cuts still has two rests, counting those already known next to it; mirrors the processor. */
export function cutWeekRestProblem(input: EscalaInput, person: EscalaEmployee, week: CutWeek): string | null {
  const { byDate, approvedHolidayRests, holidayUsesSundayRest, outsideWorkbook } = week;
  const closed = new Set(input.policy.closedDates);
  const imposedByCalendar = (day: string) => closed.has(day) || (!input.scheduleWorkbookDates && person.fixedOffDays.includes(dayOfWeek(day)));
  const kind = (day: string) => byDate.get(day)?.kind;
  // Rests the registration or the saved grid imposes; the limit never removes them.
  const forced = week.inside.filter(day => {
    const entry = byDate.get(day);
    if (entry?.kind === "ABSENCE" || entry?.kind === "HOLIDAY") return false;
    if (outsideWorkbook(day)) return entry?.kind === "OFF";
    return imposedByCalendar(day) || (entry?.kind === "OFF" && week.isLocked(entry));
  });
  const chosen = week.inside.filter(day => kind(day) === "OFF" && !forced.includes(day)).length;
  const holidayRests = week.inside.filter(day => kind(day) === "HOLIDAY" && (holidayUsesSundayRest(day) || approvedHolidayRests.has(day)));
  // An approved holiday rest may sit beside the two, as in a complete week that crosses the period.
  const sundayHolidays = holidayRests.filter(day => !approvedHolidayRests.has(day)).length;
  const known = week.outside.filter(day => {
    const saved = kind(day);
    if (saved) return saved === "OFF" || (saved === "HOLIDAY" && holidayUsesSundayRest(day) && !approvedHolidayRests.has(day));
    // A fixed rest or closure after the period is already one of the two.
    return day > input.endDate && imposedByCalendar(day) && !week.closedHolidays.has(day);
  }).length;
  let lone = 0;
  if (person.offPattern === "CONSECUTIVE") {
    // A rest that cannot move may still need the partner that consecutive rests require.
    const rests = new Set([...forced, ...holidayRests]);
    const beside = (day: string) => rests.has(day) || ((day < input.startDate || day > input.endDate) && week.isRegularRest(day));
    lone = [...rests].filter(day => !beside(addDays(day, -1)) && !beside(addDays(day, 1))).length;
  }
  const allowed = Math.max(0, 2 - forced.length - sundayHolidays - known, lone);
  if (chosen <= allowed) return null;
  const elsewhere = forced.length + sundayHolidays + known;
  return `A semana tem só parte neste período e continua com 2 folgas: há ${chosen} ${chosen === 1 ? "folga escolhida" : "folgas escolhidas"} aqui${
    elsewhere ? ` além de ${elsewhere} já ${elsewhere === 1 ? "definida" : "definidas"}` : ""
  }. Cabem no máximo ${allowed}.`;
}
