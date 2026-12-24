import { addDays, dayOfWeek } from "../dates";
import { generationScenarioBasis } from "../hours/hours-reference";
import { allowsSingleRestDecemberTransition, isLegacyWorkbookDate } from "../validation/labor-rules";
import { withoutOrphanMovementPriorities } from "../roster/movement";
import { usesFixedWeekendProfile } from "../rest/rest-configuration";
import { withWorkbookIdentity, type WorkbookIdentityTarget } from "./schedule-workbook-identity";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { markingKey, markingsFromShift } from "../shift-catalog/domain";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "../types";

/** Choices made before the import: where a changed clock starts and whether the saved clocks are cleared first. */
export type WorkbookClockOptions = { clockChangeFrom?: string; removeSavedClocks?: boolean };

/** Remove the dated clock choices that touch the imported days, keeping what lies outside them and on the `keep` days. */
function withoutSavedClocks(person: EscalaEmployee, importedDates: readonly string[], keep: readonly string[] = []): EscalaEmployee {
  const first = importedDates[0],
    last = importedDates.at(-1);
  if (!first || !last) return person;
  const kept = (person.manualShiftOverrides ?? []).flatMap(choice => {
    if (choice.effectiveUntil < first || choice.effectiveFrom > last) return [choice];
    const parts: NonNullable<EscalaEmployee["manualShiftOverrides"]> = [];
    if (choice.effectiveFrom < first) {
      const { continues: _continues, ...bounded } = choice;
      parts.push({ ...bounded, effectiveUntil: addDays(first, -1) });
    }
    const { continues: _kept, ...single } = choice;
    for (const date of keep) {
      if (date < choice.effectiveFrom || date > choice.effectiveUntil) continue;
      const previous = parts.at(-1);
      if (previous && addDays(previous.effectiveUntil, 1) === date) previous.effectiveUntil = date;
      else parts.push({ ...single, effectiveFrom: date, effectiveUntil: date });
    }
    if (choice.effectiveUntil > last) parts.push({ ...choice, effectiveFrom: addDays(last, 1) });
    return parts;
  });
  const byDate = Object.entries(person.manualShiftByDate ?? {}).filter(([date]) => date < first || date > last || keep.includes(date));
  if (
    kept.length === (person.manualShiftOverrides ?? []).length &&
    byDate.length === Object.keys(person.manualShiftByDate ?? {}).length &&
    kept.every((choice, index) => choice === person.manualShiftOverrides?.[index])
  )
    return person;
  // Without any saved choice left, the base reference is only metadata of those choices: the schema rejects it alone.
  return {
    ...person,
    manualShiftOverrides: kept.length ? kept : undefined,
    manualShiftByDate: byDate.length ? Object.fromEntries(byDate) : undefined,
    ...(kept.length ? {} : { manualShiftBaseIds: undefined }),
  };
}

type ResetRow = { dates: readonly string[]; rests: ReadonlySet<string>; held: ReadonlySet<string> };

/**
 * "Remover os horários já salvos": remove as escolhas dos dias da planilha e devolve em `restated` os dias de
 * trabalho que ainda apontam para um turno removido e não têm horário próprio no arquivo, para serem regravados.
 * Dia bloqueado, de realocação ou marcado no arquivo como protegido mantém a escolha salva.
 */
export function resetSavedClocks(
  person: EscalaEmployee,
  row: ResetRow,
  saved: (date: string) => EscalaAssignment | undefined,
  fixed: (date: string) => boolean,
  wantsClock: (date: string) => boolean,
) {
  const base = person.manualShiftBaseIds ?? person.shiftIds;
  const affected = row.dates.filter(date => {
    const day = saved(date);
    return (
      day?.kind === "WORK" &&
      !base.includes(day.shiftId ?? "") &&
      person.manualShiftOverrides?.some(choice => choice.shiftId === day.shiftId && date >= choice.effectiveFrom && date <= choice.effectiveUntil)
    );
  });
  const keep = affected.filter(date => fixed(date) || row.held.has(date));
  const restated = affected.filter(date => !keep.includes(date) && !row.rests.has(date) && !wantsClock(date));
  return { person: withoutSavedClocks(person, row.dates, keep), restated, baseShiftId: base[0] };
}

/** The row clock closest to a day the sheet left without one; a Saturday clock does not leak into the week. */
export function nearestRowClock(date: string, clockDates: readonly string[], clocks: ReadonlyMap<string, TurnoClockMarks>) {
  const alike = clockDates.filter(day => (dayOfWeek(day) === 5) === (dayOfWeek(date) === 5));
  const source = alike.length ? alike : clockDates;
  const nearest = source.filter(day => day < date).at(-1) ?? source[0];
  return nearest ? clocks.get(nearest) : undefined;
}

export function explicitWorkbookWork(
  row: { rests: ReadonlySet<string>; duties: ReadonlySet<string>; works: ReadonlySet<string>; clocks: ReadonlyMap<string, TurnoClockMarks> },
  date: string,
  untimed: boolean,
) {
  if (row.rests.has(date)) return false;
  if (row.duties.has(date)) return untimed;
  const marks = row.clocks.get(date);
  return row.works.has(date) && !!marks;
}

function observedFixedRest(
  existing: number[],
  observations: { date: string; status: "OFF" | "WORK" | "UNKNOWN" }[],
  partial: boolean,
  completeWeeks: readonly { dates: string[] }[],
  transitionWorkWeekdays?: ReadonlySet<number>,
) {
  const byDay = Array.from({ length: 7 }, (): typeof observations => []);
  for (const day of observations) byDay[dayOfWeek(day.date)]?.push(day);
  const status = new Map(observations.map(day => [day.date, day.status]));
  const comparable = completeWeeks.filter(week => week.dates.every(date => status.has(date) && status.get(date) !== "UNKNOWN"));
  // Weekends are eligible for a pair only with repeated, complete evidence.
  // Partial weeks can contradict the pair, but never establish it on their own.
  if (!existing.length && comparable.length >= 3) {
    const pair = comparable[0].dates
      .filter(date => status.get(date) === "OFF")
      .map(dayOfWeek)
      .sort((a, b) => a - b);
    if (
      pair.length === 2 &&
      pair.every(day => !transitionWorkWeekdays?.has(day) && !byDay[day].some(item => item.status === "WORK")) &&
      comparable.every(week => week.dates.every(date => status.get(date) === (pair.includes(dayOfWeek(date)) ? "OFF" : "WORK")))
    )
      return pair;
  }
  const candidates = byDay.flatMap((days, weekday) =>
    weekday < 5 &&
    !existing.includes(weekday) &&
    !transitionWorkWeekdays?.has(weekday) &&
    days.length >= (partial ? 2 : 3) &&
    days.every(day => day.status === "OFF")
      ? [weekday]
      : [],
  );
  // Infer a pair only from whole, explicitly marked weeks. Partial fragments
  // do not declare two fixed days or replace an existing FIXED/MIXED choice.
  if (!existing.length && candidates.length === 2) {
    if (
      comparable.length >= 2 &&
      comparable.every(week => week.dates.every(date => status.get(date) === (candidates.includes(dayOfWeek(date)) ? "OFF" : "WORK")))
    )
      return candidates;
  }
  // Generic F marks in incomplete weeks may still describe rotating rests.
  if (candidates.length !== 1) return existing;
  const replacing = existing.filter(day => byDay[day].length >= 2 && byDay[day].every(item => item.status === "WORK"));
  if (replacing.length > 1 || (existing.length && !replacing.length)) return existing;
  return [...existing.filter(day => !replacing.includes(day)), candidates[0]].sort((a, b) => a - b);
}

export function inferWorkbookFixedRest(
  input: EscalaInput,
  existing: number[],
  dates: string[],
  partial: boolean,
  weeks: readonly { dates: string[] }[],
  observe: (date: string) => "OFF" | "WORK" | "UNKNOWN" | undefined,
) {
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

export function clockRangeCanContinue(
  from: string,
  to: string,
  isNeutral: (date: string) => boolean,
  manualAt: (date: string) => { shiftId: string } | undefined,
  shiftId: string,
) {
  // A continuous clock reference need not be fragmented by known non-working days.
  const original = manualAt(from);
  for (let date = addDays(from, 1); date < to; date = addDays(date, 1)) {
    const existing = manualAt(date);
    if (!isNeutral(date) || (existing && existing !== original && existing.shiftId !== shiftId)) return false;
  }
  return true;
}

export function clearImportedLegacyPrefix(
  saved: Map<string, EscalaAssignment>,
  importedPeople: ReadonlySet<string>,
  isProtected: (day: EscalaAssignment) => boolean | undefined,
) {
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

export function changesProtectedSchedule(
  kind: EscalaAssignment["kind"] | undefined,
  shift: EscalaShift | undefined,
  rest: boolean,
  duty: boolean,
  work: boolean | undefined,
  marks: TurnoClockMarks | undefined,
) {
  if (rest) return kind !== "OFF";
  if (duty) return kind !== "DUTY";
  if (!work) return false;
  if (kind !== "WORK") return true;
  const oldClock = shift ? markingsFromShift(shift) : undefined;
  return marks !== undefined && (!oldClock?.ok || markingKey(oldClock.markings) !== markingKey(marks));
}

/**
 * Cargo e setor confirmados entram depois da conferência da planilha. A referência do cenário é refeita para que a grade
 * importada não apareça como desatualizada, e prioridades de um setor que ficou sem ninguém saem junto.
 */
export function withConfirmedWorkbookIdentity(input: EscalaInput, targets: readonly WorkbookIdentityTarget[]): EscalaInput {
  if (!targets.length) return input;
  const identified = withWorkbookIdentity(input, targets);
  const next = { ...identified, ...(input.movementPriorities ? { movementPriorities: withoutOrphanMovementPriorities(identified) } : {}) };
  return input.needsRegeneration ? next : { ...next, generationBasis: generationScenarioBasis(next) };
}

export function bindWorkbookCatalog(input: EscalaInput, codes: ReadonlyMap<string, number>, before: EscalaInput): EscalaInput {
  const previous = new Map(before.employees.map(person => [person.id, person.manualShiftOverrides]));
  const employees = input.employees.map(person => ({
    ...person,
    manualShiftOverrides: person.manualShiftOverrides?.map(choice => {
      const key = markingKey(choice.markings),
        code = codes.get(key);
      if (code === undefined || choice.catalogCode !== null) return choice;
      // Keep old choices and any residual fragments unchanged, even when the catalog
      // now has a code for their geometry due to another person's import.
      if (
        previous
          .get(person.id)
          ?.some(
            prior =>
              prior.shiftId === choice.shiftId &&
              markingKey(prior.markings) === key &&
              prior.effectiveFrom <= choice.effectiveFrom &&
              prior.effectiveUntil >= choice.effectiveUntil,
          )
      )
        return choice;
      return { ...choice, catalogCode: code };
    }),
  }));
  const next = { ...input, employees };
  return { ...next, generationBasis: generationScenarioBasis(next) };
}
