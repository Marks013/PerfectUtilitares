import { closedHolidayDates } from "../calendar/calendar";
import { planningWeekEnd, planningWeekStart } from "../calendar/planning-calendar";
import { addDays, dateRange, dayOfWeek } from "../dates";
import { decemberHolidayRestDates } from "../holidays/holiday-rest";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaIssue } from "../types";
import { SUPERMARKET_CCT } from "./labor-rules";

type BoundaryContext = {
  /** Cobrança criada depois: fica fora da leitura de escalas já publicadas. */
  checkOpeningPair: boolean;
  byDate: ReadonlyMap<string, EscalaAssignment>;
  approvedHolidayRests: ReadonlySet<string>;
  isRegularRest: (date: string) => boolean;
  outsideWorkbook: (date: string) => boolean;
  issue: (code: string, message: string, date?: string, severity?: EscalaIssue["severity"]) => void;
};

/** The whole civil week, never clipped to the period. */
const civilWeek = ({ planningWeekStartsOn }: EscalaInput) => ({ planningWeekStartsOn });

/** Ordinary rests the generation never chooses; mirrors the processor. */
export function restRefused(input: EscalaInput, person: EscalaEmployee, day: string): boolean {
  const weekday = dayOfWeek(day);
  const openHoliday =
    weekday !== 6 && input.policy.holidayDates.includes(day) && (!input.policy.holidayRestAllowed || input.policy.normativeProfile === SUPERMARKET_CCT);
  if (openHoliday) return true;
  if (input.policy.closedDates.includes(day) || person.fixedOffDays.includes(weekday)) return false;
  if ((input.restRulesVersion ?? 1) >= 2 && weekday === 5) return true;
  const pairsWithClosure = weekday === 5 && person.offPattern === "CONSECUTIVE" && closedHolidayDates(input).has(addDays(day, 1));
  return decemberHolidayRestDates(input).has(day) && !pairsWithClosure;
}

/** `day` may take a weekly rest: nothing later in that week already imposes the other one. */
function weekCanHoldPair(input: EscalaInput, person: EscalaEmployee, day: string, context: BoundaryContext): boolean {
  if (person.offMode === "FIXED" && !person.fixedOffDays.includes(dayOfWeek(day))) return false;
  const holidays = closedHolidayDates(input);
  const closed = new Set(input.policy.closedDates);
  return dateRange(addDays(day, 1), planningWeekEnd(day, civilWeek(input))).every(later => {
    const weekday = dayOfWeek(later),
      saved = context.byDate.get(later);
    return !(
      person.fixedOffDays.includes(weekday) ||
      context.approvedHolidayRests.has(later) ||
      (closed.has(later) && (!holidays.has(later) || weekday === 6)) ||
      (saved?.kind === "OFF" && saved.locked)
    );
  });
}

/** A published rest left alone on the eve of a week cut by the period start is paired on its first day. */
function publishedRestAwaitsPair(input: EscalaInput, person: EscalaEmployee, context: BoundaryContext): boolean {
  const first = input.startDate,
    opening = planningWeekStart(first, civilWeek(input));
  if (opening === first || input.generationMode === "HOURS_ONLY") return false;
  const kind = context.byDate.get(first)?.kind;
  if ((kind !== "WORK" && kind !== "DUTY") || context.outsideWorkbook(first)) return false;
  const previous = addDays(first, -1),
    before = addDays(first, -2);
  if (!context.isRegularRest(previous) || !context.byDate.has(before) || context.isRegularRest(before)) return false;
  if (dateRange(opening, previous).filter(context.isRegularRest).length !== 1) return false;
  return !restRefused(input, person, first) && weekCanHoldPair(input, person, first, context);
}

/** Mandatory consecutive rests that cross either edge of the period. */
export function checkConsecutiveBoundary(input: EscalaInput, person: EscalaEmployee, context: BoundaryContext): void {
  const { byDate, isRegularRest, issue } = context;
  if (context.checkOpeningPair && publishedRestAwaitsPair(input, person, context))
    issue("CONSECUTIVE_OFF", "A folga publicada no último dia do período anterior precisa do par no primeiro dia deste período.", input.startDate);
  for (const future of person.planningFuture ?? []) {
    if (!isRegularRest(future.date) || future.date !== addDays(input.endDate, 1)) continue;
    const after = addDays(future.date, 1);
    if (isRegularRest(input.endDate) || isRegularRest(after)) continue;
    if (!byDate.has(input.endDate) || !byDate.has(after))
      issue(
        "CONSECUTIVE_PENDING",
        "A primeira folga publicada no próximo período depende de outro descanso adjacente ainda não informado.",
        future.date,
        "PENDING",
      );
    else issue("CONSECUTIVE_OFF", "A alteração rompe o par de folgas consecutivas já publicado na fronteira do próximo período.", future.date);
  }
}
