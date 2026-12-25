import { isPlanningClosedHoliday } from "../calendar/calendar";
import { addDays, dayOfWeek } from "../dates";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "../types";
import { restRefused } from "./consecutive-boundary";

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

/**
 * A week the period cuts still has two rests, counting those already known next to it, and takes here
 * the rests the unplanned days after it cannot hold. Mirrors the processor.
 */
export function cutWeekRestProblem(input: EscalaInput, person: EscalaEmployee, week: CutWeek): string | null {
  const { byDate, approvedHolidayRests, holidayUsesSundayRest, outsideWorkbook } = week;
  const closed = new Set(input.policy.closedDates);
  const imposedByCalendar = (day: string) => closed.has(day) || (!input.scheduleWorkbookDates && person.fixedOffDays.includes(dayOfWeek(day)));
  const kind = (day: string) => byDate.get(day)?.kind;
  // A closed holiday after the period is neither one of the two rests nor room for one.
  const unplanned = week.outside.filter(day => day > input.endDate && !byDate.has(day) && !week.closedHolidays.has(day) && !isPlanningClosedHoliday(day));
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
  const saved = week.outside.filter(day => {
    const entry = kind(day);
    return entry === "OFF" || (entry === "HOLIDAY" && holidayUsesSundayRest(day) && !approvedHolidayRests.has(day));
  }).length;
  // A fixed rest or closure after the period is already one of the two.
  const known = saved + unplanned.filter(imposedByCalendar).length;
  let lone = 0;
  if (person.offPattern === "CONSECUTIVE") {
    // A rest that cannot move may still need the partner that consecutive rests require.
    const rests = new Set([...forced, ...holidayRests]);
    const beside = (day: string) => rests.has(day) || ((day < input.startDate || day > input.endDate) && week.isRegularRest(day));
    lone = [...rests].filter(day => !beside(addDays(day, -1)) && !beside(addDays(day, 1))).length;
  }
  const allowed = Math.max(0, 2 - forced.length - sundayHolidays - known, lone);
  if (chosen <= allowed) return missingRestProblem(input, person, week, forced, chosen, unplanned, imposedByCalendar);
  const elsewhere = forced.length + sundayHolidays + known;
  return `A semana tem só parte neste período e continua com 2 folgas: há ${chosen} ${chosen === 1 ? "folga escolhida" : "folgas escolhidas"} aqui${
    elsewhere ? ` além de ${elsewhere} já ${elsewhere === 1 ? "definida" : "definidas"}` : ""
  }. Cabem no máximo ${allowed}.`;
}

function missingRestProblem(
  input: EscalaInput,
  person: EscalaEmployee,
  week: CutWeek,
  forced: readonly string[],
  chosen: number,
  unplanned: readonly string[],
  imposedByCalendar: (day: string) => boolean,
): string | null {
  const { byDate } = week;
  const kind = (day: string) => byDate.get(day)?.kind;
  // A rest can only be called missing in a week employed in full, with every earlier day on record.
  if (week.inside.length + week.outside.length < 7 || week.outside.some(day => day < input.startDate && !byDate.has(day))) return null;
  // An absence already replaces a rest, and fixed rests are all a FIXED registration allows.
  if (person.offMode === "FIXED" || [...week.inside, ...week.outside].some(day => kind(day) === "ABSENCE")) return null;
  const holidayRest = (day: string) => kind(day) === "HOLIDAY" && (week.holidayUsesSundayRest(day) || week.approvedHolidayRests.has(day));
  const known = week.outside.filter(day => kind(day) === "OFF" || holidayRest(day)).length + unplanned.filter(imposedByCalendar).length;
  const room = unplanned.filter(day => !imposedByCalendar(day) && !restRefused(input, person, day)).length;
  const open = week.inside.filter(day => {
    const entry = byDate.get(day);
    if (forced.includes(day) || entry?.kind === "HOLIDAY" || week.outsideWorkbook(day) || restRefused(input, person, day)) return false;
    return !((entry?.kind === "WORK" || entry?.kind === "DUTY") && week.isLocked(entry));
  }).length;
  const due = Math.min(2 - forced.length - week.inside.filter(holidayRest).length - known - room, open);
  if (chosen >= due) return null;
  return `A semana tem só parte neste período e os dias seguintes não comportam a folga que falta: marque ao menos ${due} ${due === 1 ? "folga" : "folgas"} aqui.`;
}
