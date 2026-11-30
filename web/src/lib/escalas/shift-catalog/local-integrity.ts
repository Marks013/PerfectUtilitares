import { EscalaError } from "../errors";
import type { EscalaInput, EscalaShift } from "../types";
import { markingKey, markingsFromShift, MAX_TURNO_WORK_BLOCK_MINUTES, turnoMealIssue } from "./domain";

type LocalShiftInventory = Pick<EscalaInput, "shifts" | "employees" | "assignments">;

function signature(shift: EscalaShift) {
  const marks = markingsFromShift(shift);
  if (marks.ok) return markingKey(marks.markings);
  return JSON.stringify(shift.segments.map(({ start, end, kind }) => [start, end, kind]));
}

export function exceedsLocalShiftWorkBlock(shift: Pick<EscalaShift, "segments">) {
  const paid = shift.segments.filter(segment => segment.kind !== "BREAK");
  let minutes = 0;
  let end: number | undefined;
  for (const segment of paid) {
    if (end !== undefined && segment.start > end) minutes = 0;
    minutes += segment.end - segment.start;
    if (minutes > MAX_TURNO_WORK_BLOCK_MINUTES) return true;
    end = segment.end;
  }
  return false;
}

export function localShiftMealIssue(shift: Pick<EscalaShift, "segments">) {
  const paid = shift.segments.filter(segment => segment.kind !== "BREAK");
  const longestGap = paid.reduce((max, segment, i) => i ? Math.max(max, segment.start - paid[i - 1].end) : max, 0);
  return turnoMealIssue(paid.reduce((total, segment) => total + segment.end - segment.start, 0), longestGap);
}

export function isLocalShiftReferenced(input: LocalShiftInventory, id: string) {
  return input.assignments.some(day => day.shiftId === id) || input.employees.some(person =>
    person.shiftIds.includes(id)
    || person.originalShiftIds?.includes(id)
    || person.fixedImportedShiftId === id
    || person.manualShiftBaseIds?.includes(id)
    || person.manualShiftOverrides?.some(choice => choice.shiftId === id)
    || Object.values(person.manualShiftByDate ?? {}).includes(id)
    || [person.history, person.planningHistory, person.planningFuture].some(days => days?.some(day => day.shiftId === id)),
  );
}

export function assertLocalShiftCatalogIntegrity(previous: LocalShiftInventory | undefined, next: LocalShiftInventory) {
  const before = new Map(previous?.shifts.map(shift => [shift.id, signature(shift)]));
  const nextIds = new Set(next.shifts.map(shift => shift.id));
  const removed = previous?.shifts.find(shift => !nextIds.has(shift.id) && isLocalShiftReferenced(next, shift.id));
  if (removed) throw new EscalaError(409, "TURNO_IN_USE", "Este turno ainda está vinculado à equipe, às atribuições ou ao histórico deste planejamento.");

  const groups = new Map<string, EscalaShift[]>();
  for (const shift of next.shifts) {
    const key = signature(shift);
    const group = groups.get(key);
    if (group) group.push(shift); else groups.set(key, [shift]);
  }
  for (const [key, group] of groups) {
    if (group.length > 1 && group.some(shift => before.get(shift.id) !== key)) {
      throw new EscalaError(409, "TURNO_DUPLICATE", "Já existe um turno com o mesmo horário neste planejamento. Use o turno existente.");
    }
    for (const shift of group) {
      if (before.get(shift.id) === key) continue;
      if (exceedsLocalShiftWorkBlock(shift)) {
        throw new EscalaError(422, "TURNO_WORK_BLOCK_LIMIT", "Cada período de trabalho de um novo horário pode ter no máximo 04:30.");
      }
      const mealIssue = localShiftMealIssue(shift);
      if (mealIssue) throw new EscalaError(422, "TURNO_MEAL_MINIMUM", mealIssue);
    }
  }
}
