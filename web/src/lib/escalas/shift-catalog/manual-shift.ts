import { EscalaError } from "../errors";
import type { EscalaEmployee, EscalaManualShiftOverride, EscalaShift } from "../types";
import { clockMinutes } from "./domain";

export function manualShiftSelectionAt(person: EscalaEmployee, date: string): EscalaManualShiftOverride | undefined {
  return person.manualShiftOverrides?.find(choice => date >= choice.effectiveFrom && date <= choice.effectiveUntil);
}

export function manualCatalogShift(selection: EscalaManualShiftOverride): EscalaShift {
  const values = selection.markings.map(clockMinutes);
  const [start, firstEnd, secondStart, end] = values;
  if (
    values.some(value => value === null) ||
    start === null ||
    firstEnd === null ||
    secondStart === null ||
    end === null ||
    firstEnd <= start ||
    !((secondStart === 0 && end === 0) || (secondStart >= firstEnd && end > secondStart))
  ) {
    throw new EscalaError(
      422,
      "MANUAL_SHIFT_MARKINGS",
      "As quatro marcações do turno manual precisam formar períodos completos, ordenados e sem sobreposição.",
    );
  }
  const segments: EscalaShift["segments"] = [{ start, end: firstEnd, kind: "WORK" }];
  if (secondStart !== 0 || end !== 0) {
    if (secondStart > firstEnd) segments.push({ start: firstEnd, end: secondStart, kind: "BREAK" });
    segments.push({ start: secondStart, end, kind: "WORK" });
  }
  const paid = segments.reduce((sum, segment) => sum + (segment.kind === "WORK" ? segment.end - segment.start : 0), 0);
  if (paid <= 0 || paid > 600 || (segments.at(-1) as (typeof segments)[number]).end - start > 1080) {
    throw new EscalaError(422, "MANUAL_SHIFT_MARKINGS", "O turno manual excede os limites estruturais de duração ou amplitude.");
  }
  return { id: selection.shiftId, name: selection.markings.join(" "), segments };
}

export function manualShiftAt(person: EscalaEmployee, date: string): string | undefined {
  return manualShiftSelectionAt(person, date)?.shiftId;
}
