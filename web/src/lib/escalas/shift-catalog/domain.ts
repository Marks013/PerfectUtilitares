import type { EscalaShift } from "../types";
import { shortMealExemptInSimulation } from "../labor-rules";
import reference from "../../../../ops/escalas/policy-reference.json" with { type: "json" };
import type { TurnoClockMarks, TurnoCatalogEntryDto } from "./contracts";

type TurnoUnrepresentableReason =
  | "ZERO_MARKINGS"
  | "PARTIAL"
  | "OVERNIGHT"
  | "PAID_BREAK"
  | "TOO_MANY_PERIODS";

export type ShiftMarkingResult =
  | { ok: true; markings: TurnoClockMarks }
  | { ok: false; reason: TurnoUnrepresentableReason };

export const PAYROLL_REFERENCE_MAX_CODE = 1499;
/** Highest code an administrator can type; automatic numbering continues after it. */
export const TURNO_EDITABLE_CATALOG_MAX_CODE = 9999;
export const isValidatorIntegrationCode = (code: number): boolean =>
  Number.isInteger(code) && code > 0 && code <= PAYROLL_REFERENCE_MAX_CODE;

export function clockMinutes(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

export function minutesClock(value: number): string | null {
  if (!Number.isInteger(value) || value < 0 || value >= 1440) return null;
  return `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
}

export function markingKey(markings: TurnoClockMarks): string {
  return markings.join("|");
}

export function readTurnoClockMarks(value: string): TurnoClockMarks | null {
  const marks = value.trim().split(/\s+/);
  if (marks.length !== 4) return null;
  const [firstIn, firstOut, secondIn, secondOut] = marks.map(clockMinutes);
  if (firstIn === null || firstOut === null || secondIn === null || secondOut === null
    || firstOut <= firstIn || ((secondIn !== 0 || secondOut !== 0) && (secondIn < firstOut || secondOut <= secondIn))) return null;
  return [marks[0], marks[1], marks[2], marks[3]];
}

export const MAX_TURNO_WORK_BLOCK_MINUTES = reference.workBlockMaximumMinutes;
export const TURNO_WORK_BLOCK_LIMIT_CLOCK = minutesClock(MAX_TURNO_WORK_BLOCK_MINUTES);

export function exceedsShiftWorkBlock(shift: Pick<EscalaShift, "segments">): boolean {
  let start: number | undefined;
  let end: number | undefined;
  for (const segment of shift.segments) {
    if (segment.kind === "BREAK") continue;
    if (start === undefined || (end !== undefined && segment.start > end)) start = segment.start;
    end = segment.end;
    if (end - start > MAX_TURNO_WORK_BLOCK_MINUTES) return true;
  }
  return false;
}

export function turnoMealMinimum(paid: number, simulation = false, allowShortMealSimulation = false): number {
  return paid <= 240 || shortMealExemptInSimulation(paid, simulation, allowShortMealSimulation) ? 0 : paid <= 360 ? 15 : 60;
}

export function turnoMealIssue(paid: number, interval: number, simulation = false, allowShortMealSimulation = false): string | undefined {
  const minimum = turnoMealMinimum(paid, simulation, allowShortMealSimulation);
  // Jornada > Validar defines a 15-minute interval for the 05:50 pattern.
  // When the draft exemption removes the minimum, 05:50 stays valid without a break but never above 00:15.
  if (paid === 350 && (interval > 15 || interval < minimum)) {
    return minimum ? "Para 05:50 de trabalho, informe um intervalo não remunerado de 00:15."
      : "Para 05:50 de trabalho, use no máximo 00:15 de intervalo não remunerado.";
  }
  if (interval < minimum) return `Para ${minutesClock(paid)} de trabalho, informe pelo menos ${minutesClock(minimum)} de intervalo não remunerado.`;
}

/**
 * Draft context for a planning clock. Omitted by the global catalog and the Base Global default
 * schedule, which stay strict; a planning (import, swap, editor) passes its simulation permission.
 */
export type TurnoMealContext = { simulation?: boolean; allowShortMealSimulation?: boolean };

export function turnoClockMealIssue(markings: TurnoClockMarks, context: TurnoMealContext = {}): string | undefined {
  const [before, after] = turnoClockWorkMinutes(markings);
  const [, firstOut, secondIn] = markings.map(value => clockMinutes(value) as number);
  return turnoMealIssue(before + after, after ? secondIn - firstOut : 0, Boolean(context.simulation), Boolean(context.allowShortMealSimulation));
}

export function planningMealContext(input: { simulation?: boolean; policy: { allowShortMealSimulation?: boolean } }): TurnoMealContext {
  return { simulation: Boolean(input.simulation), allowShortMealSimulation: Boolean(input.policy.allowShortMealSimulation) };
}

export function hasTurnoMinimumMealInterval(markings: TurnoClockMarks): boolean {
  return !turnoClockMealIssue(markings);
}

export function turnoClockWorkMinutes(markings: TurnoClockMarks): readonly [number, number] {
  const [firstIn, firstOut, secondIn, secondOut] = markings.map(value => clockMinutes(value) as number);
  return [firstOut - firstIn, secondOut - secondIn];
}

export function fitsTurnoWorkBlockLimit(markings: TurnoClockMarks): boolean {
  const [before, after] = turnoClockWorkMinutes(markings);
  // Without an actual break, two adjacent periods are one continuous block.
  return Math.max(before, after, after && markings[1] === markings[2] ? before + after : 0) <= MAX_TURNO_WORK_BLOCK_MINUTES;
}

function isZeroMarking(markings: TurnoClockMarks): boolean {
  return markings.every(mark => mark === "00:00");
}

export function markingsFromShift(shift: Pick<EscalaShift, "segments">): ShiftMarkingResult {
  const segments = shift.segments;
  if (segments.some(segment => segment.kind === "PAID_BREAK")) return { ok: false, reason: "PAID_BREAK" };
  const work = segments.filter(segment => segment.kind === "WORK").sort((a, b) => a.start - b.start);
  if (work.some(segment => segment.start >= 1440 || segment.end >= 1440)) return { ok: false, reason: "OVERNIGHT" };
  if (work.length > 2) return { ok: false, reason: "TOO_MANY_PERIODS" };
  if (work.length === 1 && work[0].start === 0 && work[0].end === 0) return { ok: false, reason: "ZERO_MARKINGS" };
  if (work.length === 0 || segments.some(segment => !Number.isInteger(segment.start) || !Number.isInteger(segment.end)
    || segment.start < 0 || segment.end <= segment.start)) return { ok: false, reason: "PARTIAL" };
  const breaks = segments.filter(segment => segment.kind === "BREAK");
  if ((work.length === 1 && breaks.length > 0)
    || breaks.some(segment => segment.start < work[0].end || segment.end > (work[1]?.start ?? work[0].end))) {
    return { ok: false, reason: "PARTIAL" };
  }

  const values = work.flatMap(segment => [minutesClock(segment.start), minutesClock(segment.end)]);
  if (values.some(value => value === null)) return { ok: false, reason: "OVERNIGHT" };
  if (work.length === 2 && work[0].end > work[1].start) return { ok: false, reason: "PARTIAL" };

  const markings: TurnoClockMarks = work.length === 1
    ? [(values[0] as string), (values[1] as string), "00:00", "00:00"]
    : [(values[0] as string), (values[1] as string), (values[2] as string), (values[3] as string)];
  if (isZeroMarking(markings)) return { ok: false, reason: "ZERO_MARKINGS" };
  return { ok: true, markings };
}

function compareMarkings(left: TurnoClockMarks, right: TurnoClockMarks): number {
  for (let index = 0; index < 4; index += 1) {
    const diff = (clockMinutes(left[index]) as number) - (clockMinutes(right[index]) as number);
    if (diff) return diff;
  }
  return 0;
}

function uniqueSorted(markingsList: readonly TurnoClockMarks[]): TurnoClockMarks[] {
  const unique = new Map<string, TurnoClockMarks>();
  for (const markings of markingsList) {
    if (markings.every(mark => clockMinutes(mark) !== null) && !isZeroMarking(markings)) unique.set(markingKey(markings), markings);
  }
  return [...unique.values()].sort(compareMarkings);
}

export function allocateInitialCatalog(markingsList: readonly TurnoClockMarks[]): TurnoCatalogEntryDto[] {
  return uniqueSorted(markingsList).map((markings, index) => ({
    code: 1500 + index,
    markings,
    name: markings.join(" "),
  }));
}

export function appendCatalogEntries(
  existing: readonly TurnoCatalogEntryDto[],
  markingsList: readonly TurnoClockMarks[],
  requestedNextCode = Math.max(1499, ...existing.map(entry => entry.code)) + 1,
): TurnoCatalogEntryDto[] {
  const known = new Set(existing.map(entry => markingKey(entry.markings)));
  const missing = uniqueSorted(markingsList).filter(markings => !known.has(markingKey(markings)));
  const nextCode = Math.max(requestedNextCode, Math.max(1499, ...existing.map(entry => entry.code)) + 1);
  return [
    ...existing,
    ...missing.map((markings, index) => ({ code: nextCode + index, markings, name: markings.join(" ") })),
  ];
}
