import { addDays, dayOfWeek } from "./dates";
import { closedHolidayDates } from "./calendar";
import { generationScenarioBasis } from "./hours-reference";
import { allowsSingleRestDecemberTransition, isLegacyWorkbookDate } from "./labor-rules";
import { regularRestQuality } from "./rest-spacing";
import { usesFixedWeekendProfile } from "./rest-configuration";
import type { TurnoClockMarks } from "./shift-catalog/contracts";
import { markingKey, markingsFromShift } from "./shift-catalog/domain";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "./types";

export function explicitWorkbookWork(row: { rests: ReadonlySet<string>; duties: ReadonlySet<string>; works: ReadonlySet<string>;
  clocks: ReadonlyMap<string, TurnoClockMarks> }, date: string, untimed: boolean, manual: TurnoClockMarks | undefined) {
  if (row.rests.has(date)) return false;
  if (row.duties.has(date)) return untimed;
  const marks = row.clocks.get(date);
  return row.works.has(date) && !!marks && (!manual || markingKey(marks) === markingKey(manual));
}

function observedFixedRest(existing: number[], observations: { date: string; status: "OFF" | "WORK" | "UNKNOWN" }[],
  partial: boolean, completeWeeks: readonly { dates: string[] }[], transitionWorkWeekdays?: ReadonlySet<number>) {
  const byDay = Array.from({ length: 7 }, (): typeof observations => []);
  for (const day of observations) byDay[dayOfWeek(day.date)]?.push(day);
  const status = new Map(observations.map(day => [day.date, day.status]));
  const comparable = completeWeeks.filter(week => week.dates.every(date => status.has(date) && status.get(date) !== "UNKNOWN"));
  // Weekends are eligible for a pair only with repeated, complete evidence.
  // Partial weeks can contradict the pair, but never establish it on their own.
  if (!existing.length && comparable.length >= 3) {
    const pair = comparable[0].dates.filter(date => status.get(date) === "OFF").map(dayOfWeek).sort((a, b) => a - b);
    if (pair.length === 2 && pair.every(day => !transitionWorkWeekdays?.has(day) && !byDay[day].some(item => item.status === "WORK"))
      && comparable.every(week => week.dates.every(date => status.get(date) === (pair.includes(dayOfWeek(date)) ? "OFF" : "WORK")))) return pair;
  }
  const candidates = byDay.flatMap((days, weekday) => weekday < 5 && !existing.includes(weekday)
    && !transitionWorkWeekdays?.has(weekday)
    && days.length >= (partial ? 2 : 3) && days.every(day => day.status === "OFF") ? [weekday] : []);
  // Infer a pair only from whole, explicitly marked weeks. Partial fragments
  // do not declare two fixed days or replace an existing FIXED/MIXED choice.
  if (!existing.length && candidates.length === 2) {
    if (comparable.length >= 2 && comparable.every(week => week.dates.every(date =>
      status.get(date) === (candidates.includes(dayOfWeek(date)) ? "OFF" : "WORK")))) return candidates;
  }
  // Generic F marks in incomplete weeks may still describe rotating rests.
  if (candidates.length !== 1) return existing;
  const replacing = existing.filter(day => byDay[day].length >= 2 && byDay[day].every(item => item.status === "WORK"));
  if (replacing.length > 1 || existing.length && !replacing.length) return existing;
  return [...existing.filter(day => !replacing.includes(day)), candidates[0]].sort((a, b) => a - b);
}

export function inferWorkbookFixedRest(input: EscalaInput, existing: number[], dates: string[], partial: boolean,
  weeks: readonly { dates: string[] }[], observe: (date: string) => "OFF" | "WORK" | "UNKNOWN" | undefined) {
  if (usesFixedWeekendProfile(input)) return existing;
  const observations: Parameters<typeof observedFixedRest>[1] = [];
  const transitionWorkWeekdays = new Set<number>();
  for (const date of dates) {
    const status = observe(date);
    if (!status) continue;
    if (allowsSingleRestDecemberTransition(input, date)) {
      // A transition rest is not proof of recurrence, but work vetoes a new contradictory preference.
      if (status === "WORK") transitionWorkWeekdays.add(dayOfWeek(date));
    } else observations.push({ date, status });
  }
  return observedFixedRest(existing, observations, partial, weeks, transitionWorkWeekdays);
}

export function clockRangeCanContinue(from: string, to: string, isNeutral: (date: string) => boolean,
  manualAt: (date: string) => { shiftId: string } | undefined, shiftId: string) {
  // A continuous clock reference need not be fragmented by known non-working days.
  const original = manualAt(from);
  for (let date = addDays(from, 1); date < to; date = addDays(date, 1)) {
    const existing = manualAt(date);
    if (!isNeutral(date) || existing && existing !== original && existing.shiftId !== shiftId) return false;
  }
  return true;
}

export function retainRestOnClosedHoliday({
  calendar, person, fullWeeks, importedDates, requestedRests, closedHolidays, fixed, plannedKind, savedDay,
}: {
  calendar: EscalaInput; person: EscalaEmployee; fullWeeks: { dates: string[] }[]; importedDates: string[];
  requestedRests: ReadonlySet<string>; closedHolidays: ReadonlySet<string>; fixed: number[];
  plannedKind: (date: string) => EscalaAssignment["kind"] | undefined;
  savedDay: (date: string) => EscalaAssignment | undefined;
}) {
  const retained = new Map<string, string>();
  if (usesFixedWeekendProfile(calendar)
    || !importedDates.some(date => requestedRests.has(date) && closedHolidays.has(date))) return retained;
  const imported = new Set(importedDates);
  const officialClosures = closedHolidayDates(calendar);
  // A closed holiday cannot replace a regular rest. Retain a unique saved rest
  // the sheet would displace, but never introduce a new run of three rests.
  for (const week of fullWeeks) {
    if (week.dates.some(date => !imported.has(date) || date < person.activeFrom || person.activeUntil && date > person.activeUntil)) continue;
    const daily = week.dates.map(date => ({ date, kind: plannedKind(date) }));
    const holidays = daily.filter(day => day.kind === "HOLIDAY");
    const holiday = holidays[0]?.date;
    if (!holiday || holidays.length !== 1 || dayOfWeek(holiday) === 6 && officialClosures.has(holiday)
      || !requestedRests.has(holiday) || !closedHolidays.has(holiday)) continue;
    if (daily.filter(day => day.kind === "OFF").length !== 1) continue;
    const work = daily.filter(day => day.kind === "WORK" || day.kind === "DUTY");
    if (work.length !== 5) continue;
    const displaced = work.filter(day => savedDay(day.date)?.kind === "OFF");
    if (displaced.length !== 1) continue;
    const rest = displaced[0].date;
    if (!fixed.length && (calendar.restRulesVersion ?? 0) >= 1) {
      const dates = [-2, -1, 0, 1, 2].map(offset => addDays(rest, offset));
      const records = dates.flatMap(date => {
        const prior = savedDay(date), kind = date === rest ? "OFF" : plannedKind(date);
        return kind ? [prior?.kind === kind ? prior : { employeeId: person.id, date, kind, locked: false }] : [];
      });
      const quality = regularRestQuality(calendar, person, records);
      if ([...quality.longWindows, ...quality.boundaryTriples].some(date => date <= rest && date >= dates[0])) continue;
    }
    retained.set(rest, holiday);
  }
  return retained;
}

export function clearImportedLegacyPrefix(saved: Map<string, EscalaAssignment>, importedPeople: ReadonlySet<string>,
  isProtected: (day: EscalaAssignment) => boolean | undefined) {
  const counts: { cleared: number; protected: number; untouched?: number } = { cleared: 0, protected: 0 };
  for (const [key, day] of saved) {
    if (!isLegacyWorkbookDate(day.date)) continue;
    if (!importedPeople.has(day.employeeId)) counts.untouched = (counts.untouched ?? 0) + 1;
    else if (day.kind === "ABSENCE" || day.kind === "HOLIDAY" || isProtected(day)) counts.protected++;
    else {
      saved.delete(key);
      counts.cleared++;
    }
  }
  return counts;
}

export function changesProtectedSchedule(kind: EscalaAssignment["kind"] | undefined, shift: EscalaShift | undefined,
  rest: boolean, duty: boolean, work: boolean | undefined, marks: TurnoClockMarks | undefined) {
  if (rest) return kind !== "OFF";
  if (duty) return kind !== "DUTY";
  if (!work) return false;
  if (kind !== "WORK") return true;
  const oldClock = shift ? markingsFromShift(shift) : undefined;
  return marks !== undefined && (!oldClock?.ok || markingKey(oldClock.markings) !== markingKey(marks));
}

export function bindWorkbookCatalog(input: EscalaInput, codes: ReadonlyMap<string, number>, before: EscalaInput): EscalaInput {
  const previous = new Map(before.employees.map(person => [person.id, person.manualShiftOverrides]));
  const employees = input.employees.map(person => ({ ...person, manualShiftOverrides: person.manualShiftOverrides?.map(choice => {
    const key = markingKey(choice.markings), code = codes.get(key);
    if (code === undefined || choice.catalogCode !== null) return choice;
    // Keep old choices and any residual fragments unchanged, even when the catalog
    // now has a code for their geometry due to another person's import.
    if (previous.get(person.id)?.some(prior => prior.shiftId === choice.shiftId && markingKey(prior.markings) === key
      && prior.effectiveFrom <= choice.effectiveFrom && prior.effectiveUntil >= choice.effectiveUntil)) return choice;
    return { ...choice, catalogCode: code };
  }) }));
  const next = { ...input, employees };
  return { ...next, generationBasis: generationScenarioBasis(next) };
}
