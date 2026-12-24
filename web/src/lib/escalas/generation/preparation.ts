import { civilNightWorkMinutes, preparedShiftSignature } from "../hours/shift-measures";
import { addDays } from "../dates";
import { proposeAutomaticCoverage } from "./automatic-coverage";
import { effectiveWeeklyHours, isMixed42LongShift, maximumMealMinutes, minimumMealMinutes, usesMixed42 } from "../validation/labor-rules";
import { fitProposalToClosing, fitsStoreClosing, storeClosingMinutes } from "../hours/store-hours";
import { applyRestEligibility, isAdministrativeEscalaSector, operationalEscalaInput } from "../roster/eligibility";
import { fpre136ClockPolicy } from "../imports/fpre136-clock-policy";
import { effectiveScheduleMode, hasFpre136FortyHourWeek, withFpre136FortyHourWeek } from "../imports/fpre136-schedule";
import { FIXED_WEEKEND_STANDARD_MARKS, usesEntryOnlyClockProfile, usesFixedWeekendStandardClock } from "../rest/rest-configuration";
import type { EscalaEmployee, EscalaInput, EscalaShift, WeeklyHours } from "../types";
import { selectMonthlyClockReferences, type MonthlyClockChoice } from "../monthly/monthly-clock-selection";
import { manualCatalogShift, materializeManualShiftOverrides } from "../shift-catalog/manual-override";
import { exceedsShiftWorkBlock, MAX_TURNO_WORK_BLOCK_MINUTES, turnoMealMinimum } from "../shift-catalog/domain";
import { workforceClock } from "../workforce/workforce-clock";
import { paidMinutes, reducedClockMinutes } from "../hours/reduced-clock";
import { EscalaError } from "../errors";

export { preparedShiftSignature };

/** Legacy references below the saved branch default may be individual contracts and are never raised. */
export function planningWeeklyHours(
  person: EscalaEmployee,
  savedDefault: WeeklyHours,
  requested: WeeklyHours,
): Pick<EscalaEmployee, "weeklyHours" | "weeklyHoursMode"> {
  if (person.weeklyHoursMode === "INDIVIDUAL") return { weeklyHours: person.weeklyHours, weeklyHoursMode: "INDIVIDUAL" };
  if (hasFpre136FortyHourWeek(person)) return { weeklyHours: 40, weeklyHoursMode: "BRANCH" };
  const branchReference =
    person.weeklyHoursMode === "BRANCH" ||
    (person.weeklyHoursMode !== "INDIVIDUAL" && person.sourceSchedule?.report === "FPRE136" && person.weeklyHours === savedDefault);
  const individualMode = person.weeklyHoursMode ?? (person.sourceSchedule?.report === "FPRE136" ? "INDIVIDUAL" : undefined);
  return branchReference
    ? { weeklyHours: requested, weeklyHoursMode: "BRANCH" }
    : { weeklyHours: Math.min(requested, person.weeklyHours) as WeeklyHours, ...(individualMode ? { weeklyHoursMode: individualMode } : {}) };
}

const minutes = paidMinutes;

function shiftId(shift: EscalaShift): string {
  let hash = 2166136261;
  for (const character of preparedShiftSignature(shift)) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return `prep-${(hash >>> 0).toString(16)}`;
}

export function fixedWeekendClockReference(input: EscalaInput, person: EscalaEmployee, configured?: EscalaShift): EscalaShift | undefined {
  if (!usesFixedWeekendStandardClock(input, person)) return undefined;
  if (configured?.id.startsWith("global-clock-")) return configured;
  return manualCatalogShift({
    shiftId: "branch-weekend-standard",
    catalogCode: null,
    markings: FIXED_WEEKEND_STANDARD_MARKS,
    effectiveFrom: input.startDate,
    effectiveUntil: input.endDate,
  });
}

/** REST_ONLY can reuse an existing clock derived from the standard without changing its marks. */
export function keepsClockAfterFirstEntry(reference: EscalaShift, shift: EscalaShift): boolean {
  return (
    preparedShiftSignature(reference) ===
    preparedShiftSignature({
      ...shift,
      segments: shift.segments.map((segment, index) => (index === 0 ? { ...segment, start: reference.segments[0].start } : segment)),
    })
  );
}

function defaultShift(): EscalaShift {
  return {
    id: "branch-default",
    name: "Padrão da filial",
    segments: [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 780, kind: "BREAK" },
      { start: 780, end: 1020, kind: "WORK" },
    ],
  };
}

function originalShift(person: EscalaEmployee): EscalaShift | null {
  if (!person.sourceSchedule) return null;
  const periods: EscalaShift["segments"] = [];
  for (const match of person.sourceSchedule.weekday.matchAll(/(\d{2}):(\d{2})\s*-\s*(\d{2}):(\d{2})/g)) {
    let start = Number(match[1]) * 60 + Number(match[2]);
    let end = Number(match[3]) * 60 + Number(match[4]);
    if (start === 0 && end === 0) continue;
    const previous = periods.at(-1);
    if (previous && start < previous.end) {
      start += 1440;
      end += 1440;
    }
    if (end <= start) end += 1440;
    if (end > 2880 || (previous && start < previous.end)) return null;
    periods.push({ start, end, kind: "WORK" });
  }
  if (!periods.length) return null;
  const segments: EscalaShift["segments"] = [];
  for (const period of periods) {
    const previous = segments.at(-1);
    if (previous && previous.end < period.start) segments.push({ start: previous.end, end: period.start, kind: "BREAK" });
    segments.push(period);
  }
  return { id: "original", name: "Referência FPRE136", segments };
}

/** Import provenance, not an inferred contract or a new clock proposal. */
export function importedShiftReference(person: EscalaEmployee): EscalaShift | null {
  const source = originalShift(person);
  return source ? { ...source, id: shiftId(source), name: "Horário importado" } : null;
}

/** Preserve marks verbatim. A reduced clock does not opt a person out of rest planning. */
export function preserveReducedClock(
  person: EscalaEmployee,
  shifts: Map<string, EscalaShift>,
  savedId?: string,
  preferImport = false,
): EscalaEmployee | undefined {
  const duration = reducedClockMinutes(person, shifts);
  if (duration === undefined) return undefined;
  const base = (person.manualShiftBaseIds ?? person.shiftIds).flatMap(id => {
    const shift = shifts.get(id);
    return shift && minutes(shift) === duration ? [shift] : [];
  });
  const imported = importedShiftReference(person);
  const importedClock = imported && minutes(imported) === duration ? imported : undefined;
  const official = importedClock && (base.find(shift => preparedShiftSignature(shift) === preparedShiftSignature(importedClock)) ?? importedClock);
  const previous = savedId ? shifts.get(savedId) : undefined;
  const confirmed = workforceClock(person, shifts);
  const fixed =
    (confirmed && minutes(confirmed) === duration ? confirmed : undefined) ??
    (preferImport ? official : undefined) ??
    base.find(shift => shift.id === person.fixedImportedShiftId) ??
    (previous && minutes(previous) === duration ? previous : undefined) ??
    official ??
    base[0];
  if (fixed) {
    const existing = shifts.get(fixed.id);
    if (existing && preparedShiftSignature(existing) !== preparedShiftSignature(fixed)) {
      throw new EscalaError(422, "ESCALA_SHIFT_CONFLICT", "Dois horários têm o mesmo identificador e períodos diferentes. Confira os horários antes de gerar.");
    }
    if (!existing) shifts.set(fixed.id, fixed);
  }
  // Keep existing compatible choices editable. The fixed ID restricts new automatic WORK dates.
  const shiftIds = fixed ? [...new Set([fixed.id, ...base.map(shift => shift.id)])] : [];
  if (shiftIds.length > 12)
    throw new EscalaError(
      422,
      "ESCALA_SHIFT_OPTIONS_LIMIT",
      "O horário reduzido e as opções cadastradas excedem 12 alternativas. Confira os turnos permitidos antes de gerar.",
    );
  return {
    ...person,
    simulationDailyMinutes: duration,
    shiftIds,
    fixedImportedShiftId: fixed?.id,
    ...(person.manualShiftOverrides?.length ? { manualShiftBaseIds: shiftIds } : {}),
  };
}

/** Only untouched generated clocks may be reconstructed from import provenance. */
export function isAutomaticPreparedShift(shift: EscalaShift): boolean {
  return shift.id === shiftId(shift) || shift.id === shiftId(shift).replace("prep-", "flex-");
}

/** One automatic clock per paid duration, chosen by actual boundary displacement from its source. */
export function stableShiftReferences(source: EscalaShift, candidates: readonly EscalaShift[]): EscalaShift[] {
  const meals = source.segments.filter(segment => segment.kind === "BREAK");
  const score = (shift: EscalaShift) => {
    const arrival = Math.abs(shift.segments[0].start - source.segments[0].start);
    const departure = Math.abs((shift.segments.at(-1)?.end ?? 0) - (source.segments.at(-1)?.end ?? 0));
    const intervals = shift.segments.filter(segment => segment.kind === "BREAK");
    const meal = meals.reduce((sum, interval, index) => {
      const candidate = intervals[index];
      return sum + (candidate ? Math.abs(candidate.start - interval.start) + Math.abs(candidate.end - interval.end) : 0);
    }, 0);
    return [Math.max(0, civilNightWorkMinutes(shift) - civilNightWorkMinutes(source)), arrival + departure + meal, arrival, departure];
  };
  const compare = (left: EscalaShift, right: EscalaShift) => {
    const a = score(left),
      b = score(right);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return preparedShiftSignature(left).localeCompare(preparedShiftSignature(right));
  };
  const durations = new Map<number, EscalaShift>();
  for (const candidate of candidates) {
    const paid = minutes(candidate),
      previous = durations.get(paid);
    if (!previous || compare(candidate, previous) < 0) durations.set(paid, candidate);
  }
  return [...durations.values()];
}

/** Compatibility entry point: capacity optimization does not authorize clock or meal rotation. */
export function automaticShiftAlternatives(
  _person: EscalaEmployee,
  reference: EscalaShift,
  _limitWorkBlocks: boolean,
  closing = 1320,
  maximumMeal = Infinity,
): EscalaShift[] {
  return fitsStoreClosing(reference, closing) &&
    !exceedsShiftWorkBlock(reference) &&
    !reference.segments.some(segment => segment.kind === "BREAK" && segment.end - segment.start > maximumMeal)
    ? [reference]
    : [];
}

/** Rebuild identified automatic proposals when a meal is outside the configured bounds. */
export function refreshProposedWorkBlocks(
  person: EscalaEmployee,
  proposal: EscalaShift,
  enabled: boolean,
  closing = 1320,
  minimumMeal = 0,
  maximumMeal = Infinity,
): EscalaShift {
  if (!isAutomaticPreparedShift(proposal)) return proposal;
  const first = proposal.segments[0].start,
    last = proposal.segments.at(-1)?.end ?? first;
  const meal = Math.max(
    0,
    ...proposal.segments.filter(segment => segment.kind === "BREAK" && segment.start > first && segment.end < last).map(segment => segment.end - segment.start),
  );
  if (meal < minimumMeal || meal > maximumMeal) {
    // Repair the saved proposal, not the immutable imported source. Paid minutes stay exact.
    const candidates = adjustedShifts(proposal, minutes(proposal), "BOTH", true, closing, minimumMeal, maximumMeal);
    return (
      candidates.find(candidate => {
        const intervals = candidate.segments.filter(segment => segment.kind === "BREAK").map(segment => segment.end - segment.start);
        return Math.max(0, ...intervals) >= minimumMeal && intervals.every(length => length <= maximumMeal);
      }) ?? proposal
    );
  }
  if (proposal.id.startsWith("flex-") && proposal.id === shiftId(proposal).replace("prep-", "flex-")) {
    // Optional meal alternatives remain stable; only enforce a newly enabled block limit.
    return enabled && requiresWorkBlockBalance(proposal)
      ? (adjustedShifts(proposal, minutes(proposal), "PRESERVE_START", true, closing, minimumMeal, maximumMeal)[0] ?? proposal)
      : proposal;
  }
  if (!proposal.id.startsWith("prep-") || proposal.id !== shiftId(proposal)) return proposal;
  if (!enabled || !requiresWorkBlockBalance(proposal)) return proposal;
  const source = originalShift(person);
  if (!source) return proposal;
  const referenceMeal = Math.max(0, ...proposal.segments.filter(segment => segment.kind === "BREAK").map(segment => segment.end - segment.start));
  const candidates = (["PRESERVE_START", "PRESERVE_END"] as const).flatMap(strategy =>
    adjustedShifts(source, minutes(proposal), strategy, true, closing, Math.max(referenceMeal, minimumMeal), maximumMeal),
  );
  // Closing can give both anchors equal endpoints but different meals. Preserve an unchanged complete geometry first.
  if (candidates.some(candidate => preparedShiftSignature(candidate) === preparedShiftSignature(proposal))) return proposal;
  // A changed block preference may require another geometry with the same saved arrival and departure.
  return (
    candidates.find(
      candidate => candidate.segments[0].start === proposal.segments[0].start && candidate.segments.at(-1)?.end === proposal.segments.at(-1)?.end,
    ) ?? proposal
  );
}

/** Planning preference for automatic split shifts, unrelated to the short-journey pause rule. */
export function requiresWorkBlockBalance(shift: EscalaShift): boolean {
  const [first, meal, last] = shift.segments;
  return (
    shift.segments.length === 3 &&
    first.kind === "WORK" &&
    meal.kind === "BREAK" &&
    last.kind === "WORK" &&
    first.end === meal.start &&
    meal.end === last.start &&
    exceedsShiftWorkBlock(shift)
  );
}

const MEAL_CLOCK_STEP = 5;
const floorMealClock = (minutes: number) => Math.floor(minutes / MEAL_CLOCK_STEP) * MEAL_CLOCK_STEP;
const ceilMealClock = (minutes: number) => Math.ceil(minutes / MEAL_CLOCK_STEP) * MEAL_CLOCK_STEP;
const nearestMealClock = (minutes: number) => Math.round(minutes / MEAL_CLOCK_STEP) * MEAL_CLOCK_STEP;

/** Round lunch markings on a new proposal, not the work duration or an existing clock. */
function fitAutomaticMealClock(
  shift: EscalaShift,
  anchor: "arrival" | "departure",
  earliest: number,
  latest: number,
  minimumMeal: number,
  maximumMeal: number,
): boolean {
  // Match the planning meal definition: the longest unpaid interval between work.
  const parts = shift.segments;
  let mealIndex = -1;
  for (let i = 1; i < parts.length - 1; i++) {
    if (parts[i].kind === "BREAK" && (mealIndex < 0 || parts[i].end - parts[i].start > parts[mealIndex].end - parts[mealIndex].start)) mealIndex = i;
  }
  if (mealIndex < 0) return true;
  const [first, meal, last] = parts.slice(mealIndex - 1, mealIndex + 2);
  if (meal.start % MEAL_CLOCK_STEP === 0 && meal.end % MEAL_CLOCK_STEP === 0) return true;
  if (first.kind !== "WORK" || last.kind !== "WORK" || first.end !== meal.start || meal.end !== last.start) return false;
  const target = first.end - first.start + last.end - last.start;
  earliest += first.start - parts[0].start;
  latest -= (parts.at(-1)?.end ?? last.end) - last.end;
  const oldMeal = meal.end - meal.start;
  const minLength = ceilMealClock(Math.max(1, minimumMeal));
  const maxLength = floorMealClock(Math.min(maximumMeal, latest - earliest - target));
  if (minLength > maxLength) return false;
  const lengths = [...new Set([floorMealClock(oldMeal), ceilMealClock(oldMeal)].map(length => Math.max(minLength, Math.min(maxLength, length))))];
  const options = lengths.flatMap(length => {
    const desiredStart = anchor === "arrival" ? first.start : last.end - target - length;
    const start = Math.max(earliest, Math.min(desiredStart, latest - target - length));
    const lower = ceilMealClock(start + Math.max(1, target - MAX_TURNO_WORK_BLOCK_MINUTES));
    const upper = floorMealClock(start + Math.min(MAX_TURNO_WORK_BLOCK_MINUTES, target - 1));
    if (lower > upper) return [];
    const mealStart = Math.max(lower, Math.min(upper, nearestMealClock((meal.start + meal.end - length) / 2)));
    return [{ start, end: start + target + length, mealStart, mealEnd: mealStart + length }];
  });
  const selected = options.sort((a, b) => {
    const anchorDistance = (option: typeof a) => (anchor === "arrival" ? Math.abs(option.start - first.start) : Math.abs(option.end - last.end));
    const mealDistance = (option: typeof a) => Math.abs(option.mealStart - meal.start) + Math.abs(option.mealEnd - meal.end);
    return anchorDistance(a) - anchorDistance(b) || mealDistance(a) - mealDistance(b) || a.mealStart - b.mealStart;
  })[0];
  if (!selected) return false;
  const before = selected.start - first.start,
    after = selected.end - last.end;
  for (const part of parts.slice(0, mealIndex - 1)) {
    part.start += before;
    part.end += before;
  }
  for (const part of parts.slice(mealIndex + 2)) {
    part.start += after;
    part.end += after;
  }
  first.start = selected.start;
  first.end = meal.start = selected.mealStart;
  meal.end = last.start = selected.mealEnd;
  last.end = selected.end;
  return true;
}

/** Candidate proposals only: bound unpaid meals without changing paid minutes or imported evidence. */
function adjustedShifts(
  source: EscalaShift,
  target: number,
  strategy: "BOTH" | "PRESERVE_START" | "PRESERVE_END",
  simulation = false,
  closing = 1320,
  minimumMeal?: number,
  maximumMeal = Infinity,
  deferSelection = false,
  existing?: ReadonlyMap<string, EscalaShift>,
): EscalaShift[] {
  const delta = target - minutes(source);
  const positions = source.segments.flatMap((segment, index) => (segment.kind === "WORK" ? [index] : []));
  if (!positions.length || (!simulation && source.segments.some(segment => segment.kind !== "BREAK" && segment.start < 300))) return [];
  const results: EscalaShift[] = [];
  minimumMeal = Math.max(target > 360 ? 60 : 0, minimumMeal ?? turnoMealMinimum(target, simulation));
  if (target === 350) maximumMeal = Math.min(15, maximumMeal);
  if (minimumMeal > maximumMeal) return results;
  for (const anchor of ["arrival", "departure"] as const) {
    if ((strategy === "PRESERVE_START" && anchor !== "arrival") || (strategy === "PRESERVE_END" && anchor !== "departure")) continue;
    const copy = structuredClone(source);
    if (anchor === "arrival") copy.segments[positions[positions.length - 1]].end += delta;
    else copy.segments[positions[0]].start -= delta;
    if (source.segments.length === 1 && positions.length === 1 && minimumMeal > 0) {
      const start = anchor === "arrival" ? source.segments[0].start : source.segments[0].end - target - minimumMeal;
      const firstMinutes = Math.floor(target / 2);
      copy.segments = [
        { start, end: start + firstMinutes, kind: "WORK" },
        { start: start + firstMinutes, end: start + firstMinutes + minimumMeal, kind: "BREAK" },
        { start: start + firstMinutes + minimumMeal, end: start + target + minimumMeal, kind: "WORK" },
      ];
    }
    // Move only the proposed side of each unpaid interval; paid blocks retain their duration.
    for (let index = 1; index < copy.segments.length - 1; index++) {
      const interval = copy.segments[index];
      if (interval.kind !== "BREAK") continue;
      const length = interval.end - interval.start;
      const offset = Math.min(maximumMeal, Math.max(minimumMeal, length)) - length;
      if (anchor === "arrival") {
        interval.end += offset;
        for (const block of copy.segments.slice(index + 1)) {
          block.start += offset;
          block.end += offset;
        }
      } else {
        interval.start -= offset;
        for (const block of copy.segments.slice(0, index)) {
          block.start -= offset;
          block.end -= offset;
        }
      }
    }
    if (requiresWorkBlockBalance(copy)) {
      if (target > 2 * MAX_TURNO_WORK_BLOCK_MINUTES) continue;
      const [first, meal, last] = copy.segments;
      const length = first.end - first.start;
      const bounded = Math.min(MAX_TURNO_WORK_BLOCK_MINUTES, Math.max(target - MAX_TURNO_WORK_BLOCK_MINUTES, length));
      const offset = bounded - length;
      // Move the meal, never shorten it or change the proposed arrival/departure.
      first.end += offset;
      meal.start += offset;
      meal.end += offset;
      last.start += offset;
    }
    if (minutes(copy) !== target || exceedsShiftWorkBlock(copy)) continue;
    const shiftedForClosing = !fitsStoreClosing(copy, closing);
    fitProposalToClosing(copy, closing);
    if (
      copy.segments.some(
        (segment, index) =>
          segment.end <= segment.start ||
          segment.start < (simulation ? 0 : 300) ||
          segment.end > (simulation ? 2880 : 1320) ||
          (index > 0 && segment.start < copy.segments[index - 1].end),
      )
    )
      continue;
    const previous = existing?.get(preparedShiftSignature(copy));
    if (previous) {
      if (!results.some(item => item.id === previous.id)) results.push(previous);
      continue;
    }
    if (!fitAutomaticMealClock(copy, anchor, simulation ? 0 : 300, Math.min(closing, simulation ? 2880 : 1320), minimumMeal, maximumMeal)) continue;
    copy.id = shiftId(copy);
    copy.name = `Proposta ${Math.floor(target / 60)}h${String(target % 60).padStart(2, "0")} · ${shiftedForClosing ? "ajustada ao fechamento" : anchor === "arrival" ? "entrada mantida" : "saída mantida"}`;
    if (!results.some(item => preparedShiftSignature(item) === preparedShiftSignature(copy))) results.push(copy);
  }
  return deferSelection ? results : stableShiftReferences(source, results);
}

/** Distinguish the temporary 9h option from a manually registered shift. */
export function isGeneratedMixed42Shift(id: string): boolean {
  return id.startsWith("mixed42-");
}

/** This branch profile can fit a paid target only by moving the very first clock. */
function adjustFirstEntry(
  source: EscalaShift,
  target: number,
  input: EscalaInput,
  closing: number,
  existing: ReadonlyMap<string, EscalaShift>,
  mixedLong = false,
): EscalaShift[] {
  const [first, ...remaining] = source.segments;
  if (first?.kind !== "WORK") return [];
  const start = first.start + minutes(source) - target;
  if (start < 0 || start >= first.end || start >= 1440 || (source.segments.at(-1)?.end ?? 0) - start > 1080) return [];
  const candidate: EscalaShift = { ...source, segments: [{ ...first, start }, ...remaining] };
  if (!fitsStoreClosing(candidate, closing) || exceedsShiftWorkBlock(candidate) || civilNightWorkMinutes(candidate) > civilNightWorkMinutes(source)) return [];
  const meal = Math.max(0, ...remaining.filter(segment => segment.kind === "BREAK").map(segment => segment.end - segment.start));
  const minimum = Math.max(
    turnoMealMinimum(target, input.simulation, input.policy.allowShortMealSimulation),
    minimumMealMinutes(input.policy, target, input.simulation),
  );
  const maximum = maximumMealMinutes(input.policy, input.startDate);
  if (
    meal < minimum ||
    (mixedLong ? !isMixed42LongShift(candidate) : target > input.policy.dailyLimitMinutes || meal > (target === 350 ? Math.min(15, maximum) : maximum))
  )
    return [];
  const previous = existing.get(preparedShiftSignature(candidate));
  if (previous && (!mixedLong || isGeneratedMixed42Shift(previous.id))) return [previous];
  const id = shiftId(candidate);
  return [
    {
      ...candidate,
      id: mixedLong ? id.replace("prep-", "mixed42-") : id,
      name: mixedLong ? "Proposta 9h · somente primeira entrada" : "Proposta · somente primeira entrada",
    },
  ];
}

/** Fit the fixed 3h interval without inventing a night schedule. */
function longMixedShifts(
  source: EscalaShift,
  strategy: "BOTH" | "PRESERVE_START" | "PRESERVE_END",
  closing: number,
  existing: ReadonlyMap<string, EscalaShift>,
): EscalaShift[] {
  const paid = source.segments.filter(segment => segment.kind !== "BREAK");
  if (!paid.length) return [];
  const starts = new Set([
    ...(strategy !== "PRESERVE_END" ? [paid[0].start] : []),
    ...(strategy !== "PRESERVE_START" ? [paid[paid.length - 1].end - 720] : []),
  ]);
  const latest = Math.min(closing, 1320) - 720;
  const at = (start: number): EscalaShift => ({
    id: "",
    name: "Proposta 9h · intervalo de 3h",
    segments: [
      { start, end: start + 270, kind: "WORK" },
      { start: start + 270, end: start + 450, kind: "BREAK" },
      { start: start + 450, end: start + 720, kind: "WORK" },
    ],
  });
  const candidates = [...starts].flatMap(start => {
    const previous = existing.get(preparedShiftSignature(at(Math.min(start, latest))));
    if (previous && isGeneratedMixed42Shift(previous.id) && previous.segments[0].start >= 300) return [previous];
    const rounded = Math.min(nearestMealClock(start), floorMealClock(latest));
    if (rounded < 300) return [];
    const shift = at(rounded);
    return [{ ...shift, id: shiftId(shift).replace("prep-", "mixed42-") }];
  });
  return [...new Map(candidates.map(shift => [shift.id, shift])).values()];
}

/** One explicit branch action, without claiming imported schedules or contracts were confirmed. */
export function prepareRoster(
  input: EscalaInput,
  hours: WeeklyHours,
  missingSchedule: "EXCLUDE" | "BRANCH_DEFAULT" = "EXCLUDE",
  strategy: "BOTH" | "PRESERVE_START" | "PRESERVE_END" = "BOTH",
  deferMonthlySelection = false,
  officialFpre136EmployeeIds?: readonly string[],
): EscalaInput {
  const administrativeIds = new Set(input.employees.filter(person => isAdministrativeEscalaSector(person.sector)).map(person => person.id));
  if (input.assignments.some(assignment => assignment.locked && !administrativeIds.has(assignment.employeeId)))
    throw new Error("A proposta tem dias bloqueados. Preserve a revisão ou peça a um aprovador para desbloquear antes de reaplicar a configuração em lote.");
  const closing = storeClosingMinutes(input);
  const entryOnly = usesEntryOnlyClockProfile(input);
  const { matchingEmployeeIds } = fpre136ClockPolicy(input, hours === input.defaultWeeklyHours ? officialFpre136EmployeeIds : undefined);
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const register = (shift: EscalaShift) => {
    const existing = shifts.get(shift.id);
    if (existing && preparedShiftSignature(existing) !== preparedShiftSignature(shift))
      throw new Error("Conflito entre identificadores de horários; nenhuma proposta foi alterada.");
    shifts.set(shift.id, shift);
  };
  const monthlyChoices: MonthlyClockChoice[] = [];
  let employees = input.employees.map((original): EscalaEmployee => {
    if (administrativeIds.has(original.id)) return original;
    const scheduleMode = effectiveScheduleMode(original);
    const person = scheduleMode === original.scheduleMode ? original : { ...original, scheduleMode };
    const eligible = applyRestEligibility(person);
    if (eligible.planningEnabled === false) return eligible;
    if (matchingEmployeeIds.has(person.id)) return { ...eligible, ...planningWeeklyHours(person, input.defaultWeeklyHours, hours) };
    if (hasFpre136FortyHourWeek(person)) return withFpre136FortyHourWeek(eligible);
    const reduced = preserveReducedClock(eligible, shifts);
    if (reduced) return reduced;
    if (person.scheduleMode === "UNTIMED" || person.scheduleMode === "MISSING")
      return { ...person, planningEnabled: true, planningExclusionReason: undefined, shiftIds: [] };
    const configured = workforceClock(person, shifts);
    const source = configured ?? originalShift(person);
    const branchClock = fixedWeekendClockReference(input, person, configured);
    const originalShiftIds = !person.sourceSchedule ? (person.manualShiftBaseIds ?? person.originalShiftIds) : undefined;
    const base = branchClock
      ? [branchClock]
      : person.sourceSchedule
        ? source
          ? [source]
          : []
        : (originalShiftIds ?? person.shiftIds)
            .filter(id => !isGeneratedMixed42Shift(id))
            .map(id => shifts.get(id))
            .filter((shift): shift is EscalaShift => Boolean(shift));
    const needsDefault = !base.length;
    if (needsDefault && (entryOnly || missingSchedule === "EXCLUDE"))
      return { ...person, planningEnabled: false, planningExclusionReason: "Horário não definido no FPRE136" };
    const sources = needsDefault ? [defaultShift()] : base;
    const existing = new Map(
      [...(branchClock ? shifts.keys() : []), ...(entryOnly ? (person.originalShiftIds ?? []) : []), ...person.shiftIds].flatMap(id => {
        const shift = shifts.get(id);
        return shift ? [[preparedShiftSignature(shift), shift] as const] : [];
      }),
    );
    const reference = planningWeeklyHours(person, input.defaultWeeklyHours, hours);
    const { weeklyHours } = reference;
    const targets = new Set<number>();
    const mixed = usesMixed42({ ...input, defaultWeeklyHours: hours }, { ...person, ...reference, simulationDailyMinutes: undefined });
    let needsLong = false;
    for (let start = input.startDate; start <= input.endDate; start = addDays(start, 7)) {
      const effective = effectiveWeeklyHours({ weeklyHours }, start, input);
      if (mixed && effective === 42) {
        needsLong = true;
        targets.add(480);
      } else targets.add(effective * 12);
    }
    // An exact saved manual option needs no reconstruction or new identifier.
    const ordinary = sources.flatMap(source =>
      [...targets].flatMap(target => {
        if (entryOnly) return adjustFirstEntry(source, target, input, closing, existing);
        const meal = Math.max(0, ...source.segments.filter(segment => segment.kind === "BREAK").map(segment => segment.end - segment.start));
        if (
          !needsLong &&
          person.sourceSchedule &&
          minutes(source) === target &&
          fitsStoreClosing(source, closing) &&
          !exceedsShiftWorkBlock(source) &&
          meal >= minimumMealMinutes(input.policy, target, input.simulation) &&
          meal <= maximumMealMinutes(input.policy, input.startDate)
        ) {
          return [[...shifts.values()].find(known => preparedShiftSignature(known) === preparedShiftSignature(source)) ?? { ...source, id: shiftId(source) }];
        }
        return !needsLong &&
          originalShiftIds?.includes(source.id) &&
          minutes(source) === target &&
          fitsStoreClosing(source, closing) &&
          !exceedsShiftWorkBlock(source)
          ? [source]
          : adjustedShifts(
              source,
              target,
              strategy,
              input.simulation,
              closing,
              minimumMealMinutes(input.policy, target, input.simulation),
              maximumMealMinutes(input.policy, input.startDate),
              true,
              existing,
            );
      }),
    );
    // Old drafts lacking provenance cannot recover discarded manual references.
    const retainedOriginalIds =
      configured || (branchClock && person.sourceSchedule && person.originalShiftIds)
        ? person.originalShiftIds
        : (entryOnly && !person.sourceSchedule) || person.manualShiftOverrides?.length
          ? (person.originalShiftIds ?? [...person.shiftIds])
          : needsLong && !person.sourceSchedule
            ? (originalShiftIds ?? (!person.shiftIds.some(isGeneratedMixed42Shift) ? [...person.shiftIds] : undefined))
            : undefined;
    const long = needsLong
      ? sources.flatMap(source =>
          entryOnly ? adjustFirstEntry(source, 540, input, closing, existing, true) : longMixedShifts(source, strategy, closing, existing),
        )
      : [];
    const completeOrdinary = !entryOnly || [...targets].every(target => ordinary.some(shift => minutes(shift) === target));
    let candidates = !completeOrdinary ? [] : needsLong ? (long.length && ordinary.length ? [...long, ...ordinary] : []) : ordinary;
    if (!candidates.length && !needsLong && !entryOnly && missingSchedule === "BRANCH_DEFAULT")
      candidates = [...targets].flatMap(target =>
        adjustedShifts(
          defaultShift(),
          target,
          strategy,
          input.simulation,
          closing,
          minimumMealMinutes(input.policy, target, input.simulation),
          maximumMealMinutes(input.policy, input.startDate),
          true,
        ),
      );
    if (person.sourceSchedule || sources.every(isAutomaticPreparedShift)) {
      // An unchanged saved monthly geometry remains stable even when its WORK cells are absent.
      const saved = candidates.find(shift => shift.id === person.fixedImportedShiftId);
      if (saved) candidates = entryOnly ? candidates.filter(shift => shift.id === saved.id || minutes(shift) !== minutes(saved)) : [saved];
      const baseline = stableShiftReferences(sources[0], candidates);
      monthlyChoices.push({ employeeId: person.id, baseline, candidates });
      candidates.forEach(register);
      if (!deferMonthlySelection) candidates = baseline;
    } else candidates.forEach(register);
    const longIds = [...new Set(candidates.filter(shift => isGeneratedMixed42Shift(shift.id)).map(shift => shift.id))];
    const ordinaryIds = [...new Set(candidates.filter(shift => !isGeneratedMixed42Shift(shift.id)).map(shift => shift.id))];
    // Reserve room for both durations even with many manual references.
    const shiftIds = candidates.length && needsLong ? [...longIds.slice(0, 6), ...ordinaryIds.slice(0, 6)] : ordinaryIds.slice(0, 12);
    return {
      ...person,
      ...reference,
      simulationDailyMinutes: undefined,
      shiftIds,
      originalShiftIds: retainedOriginalIds,
      fixedImportedShiftId: person.sourceSchedule && shiftIds.length === 1 ? shiftIds[0] : undefined,
      ...(person.manualShiftOverrides?.length ? { manualShiftBaseIds: [...shiftIds] } : {}),
      planningEnabled: shiftIds.length > 0,
      planningExclusionReason: shiftIds.length
        ? undefined
        : entryOnly
          ? "Não é possível atingir a jornada alterando apenas a primeira entrada e preservando intervalo, saída e limites vigentes."
          : "Horário noturno ou sem adaptação diurna compatível",
    };
  });
  if (!deferMonthlySelection) {
    const selected = selectMonthlyClockReferences(operationalEscalaInput({ ...input, employees }), monthlyChoices).references;
    employees = employees.map(person => {
      const references = selected.get(person.id);
      if (!references) return person;
      const shiftIds = references.map(shift => shift.id);
      return {
        ...person,
        shiftIds,
        fixedImportedShiftId: person.sourceSchedule && shiftIds.length === 1 ? shiftIds[0] : undefined,
        ...(person.manualShiftOverrides?.length ? { manualShiftBaseIds: [...shiftIds] } : {}),
      };
    });
  }
  // Reference text remains on each imported employee; only keep referenced shift definitions.
  const reducedIds = new Set(
    employees
      .filter(person => person.planningEnabled !== false && (hasFpre136FortyHourWeek(person) || reducedClockMinutes(person, shifts) !== undefined))
      .map(person => person.id),
  );
  const assignments = input.assignments.filter(
    day =>
      reducedIds.has(day.employeeId) ||
      administrativeIds.has(day.employeeId) ||
      matchingEmployeeIds.has(day.employeeId) ||
      day.kind === "OFF" ||
      day.kind === "ABSENCE" ||
      day.kind === "HOLIDAY",
  );
  const used = new Set([
    ...employees.flatMap(person => [...person.shiftIds, ...(person.originalShiftIds ?? [])]),
    ...assignments.flatMap(day => (day.shiftId ? [day.shiftId] : [])),
    ...employees.flatMap(person =>
      [...person.history, ...(person.planningHistory ?? []), ...(person.planningFuture ?? [])].flatMap(item => (item.shiftId ? [item.shiftId] : [])),
    ),
  ]);
  const retained = [...shifts.values()].filter(shift => used.has(shift.id));
  if (retained.length > 120) throw new Error("A configuração gerou mais de 120 horários. Reduza as opções de horários da filial antes de aplicar.");
  return materializeManualShiftOverrides({
    ...input,
    defaultWeeklyHours: hours,
    employees,
    shifts: retained,
    assignments,
    policy: { ...input.policy, ...(input.policy.coverageReview ? { coverageReview: "SUGGESTED" as const } : {}) },
  });
}

/** Backward-compatible entry point; automatic estimates never become confirmed minima. */
export function proposeCoverage(input: EscalaInput): EscalaInput {
  return proposeAutomaticCoverage(input);
}
