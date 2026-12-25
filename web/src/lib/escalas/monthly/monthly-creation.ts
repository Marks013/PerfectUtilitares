import { clockSuggestionDisabled } from "../hours/clock-suggestion";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { addDays, monthBounds, visibleDates } from "../dates";
import { isDecember2026Cutover, isPayrollPeriod } from "../calendar/planning-calendar";
import type { EscalaInput } from "../types";
import { legalWeeklyHours, TRANSITION_40_DATE } from "../validation/labor-rules";

type MonthlyPeriod = Pick<EscalaInput, "startDate" | "endDate" | "visibleMonth" | "periodMode" | "planningWeekStartsOn">;

/** A payroll cycle belongs to its closing month. Legacy padded months keep their visible month. */
export function scheduledMonth(input: MonthlyPeriod): string | undefined {
  if (isPayrollPeriod(input)) return input.endDate.slice(0, 7);
  if (input.visibleMonth) return input.visibleMonth;
  const dates = visibleDates(input);
  const month = dates[0]?.slice(0, 7);
  if (!month) return undefined;
  const bounds = monthBounds(month);
  return dates[0] === bounds.startDate && dates.at(-1) === bounds.endDate ? month : undefined;
}

export function precedingMonth(month: string): string {
  return addDays(`${month}-01`, -1).slice(0, 7);
}

export function precedesMonthlyPeriod(source: MonthlyPeriod, target: MonthlyPeriod): boolean {
  const month = scheduledMonth(target);
  if (!month || scheduledMonth(source) !== precedingMonth(month) || source.periodMode !== target.periodMode) return false;
  const last = visibleDates(source).at(-1);
  return Boolean(last && addDays(last, 1) === visibleDates(target)[0]);
}

/** Copy recurring configuration; no dated commitments, attendance or holiday permissions. */
export function carryMonthlyConfiguration(target: EscalaInput, source: EscalaInput): EscalaInput {
  const sameCalendar = source.periodMode === target.periodMode;
  const referencePolicy = sameCalendar ? source.policy : { ...target.policy, planningProfile: source.policy.planningProfile };
  const {
    calendarProvenance: _previousCalendar,
    paidHolidayDates: _previousPaidDates,
    allowSingleRestDec2026Transition: _previousTransition,
    ...policy
  } = referencePolicy;
  const reviewCoversPeriod = policy.validFrom <= target.startDate && policy.validUntil >= target.endDate;
  // Do mês que começa já nas 40h em diante, a jornada da filial acompanha a lei.
  const defaultWeeklyHours = target.startDate >= TRANSITION_40_DATE ? legalWeeklyHours(target.startDate) : source.defaultWeeklyHours;
  // A 42h journey keeps its clocks: the new month suggests rests only and inherits the previous clocks.
  // The month that reaches 40h suggests clocks again, even when the 42h source was rest only.
  const restOnly = clockSuggestionDisabled({ defaultWeeklyHours, endDate: target.endDate });
  const leaves42 = clockSuggestionDisabled(source) && target.endDate >= TRANSITION_40_DATE;
  return applyLocalHolidayCalendar({
    ...target,
    branchName: source.branchName,
    defaultWeeklyHours,
    timeZone: source.timeZone,
    restRulesVersion: source.restRulesVersion,
    generationMode: restOnly ? "REST_ONLY" : leaves42 ? "DAYS_AND_HOURS" : source.generationMode,
    simulation: sameCalendar ? source.simulation : target.simulation,
    storeClosingMinutes: source.storeClosingMinutes,
    mixed42Sectors: sameCalendar ? source.mixed42Sectors : target.mixed42Sectors,
    demands: [],
    needsRegeneration: true,
    policy: {
      ...policy,
      ...(isDecember2026Cutover(target) && target.policy.allowSingleRestDec2026Transition === true ? { allowSingleRestDec2026Transition: true } : {}),
      reviewed: reviewCoversPeriod && policy.reviewed,
      reviewedBy: reviewCoversPeriod ? policy.reviewedBy : "",
      validFrom: reviewCoversPeriod ? policy.validFrom : target.startDate,
      validUntil: reviewCoversPeriod ? policy.validUntil : target.endDate,
      limitContinuousWorkBlocks: policy.limitContinuousWorkBlocks ?? true,
      holidayDates: [],
      closedDates: [],
      authorizedHolidayDates: [],
      coverageReview: "SUGGESTED",
    },
  });
}
