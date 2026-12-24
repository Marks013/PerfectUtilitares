import { visibleDates } from "../dates";
import { effectiveWeeklyMinutes, usesMixed42 } from "../validation/labor-rules";
import { planningWeeks } from "../calendar/planning-calendar";
import { preparedShiftSignature } from "../generation/preparation";
import { manualShiftAt } from "../shift-catalog/manual-override";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "../types";

const key = (day: EscalaAssignment) => `${day.employeeId}\0${day.date}`;
const manualShift = (person: EscalaEmployee, date: string) => person.manualShiftByDate?.[date] ?? manualShiftAt(person, date);

/** Keep a proven ordinary clock in this calculation only, not in the employee registry. */
export function inheritedMonthlyClocks(input: EscalaInput, source: EscalaInput = input, previousClocks?: ReadonlyMap<string, string>) {
  const unchanged = {
    forWorker: (person: EscalaEmployee) => person,
    accepts: (_rows: readonly EscalaAssignment[]) => true,
  };
  if (input.generationMode === "HOURS_ONLY" || (!previousClocks?.size && !source.assignments.some(day => day.monthlyCarry && day.kind === "WORK")))
    return unchanged;
  const visible = new Set(visibleDates(input));
  const originalClocks = new Map(source.shifts.map(shift => [shift.id, preparedShiftSignature(shift)]));
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const clocks = new Map(input.shifts.map(shift => [shift.id, preparedShiftSignature(shift)]));
  const people = new Map(input.employees.map(person => [person.id, person]));
  const trusted = new Map(input.assignments.filter(day => day.kind === "WORK" && day.locked).map(day => [key(day), day.shiftId]));
  const prepared = new Map(input.assignments.map(day => [key(day), day]));
  const evidence = new Map<string, Set<string | undefined>>();
  for (const day of source.assignments) {
    if (day.kind !== "WORK" || !day.monthlyCarry || !visible.has(day.date)) continue;
    const person = people.get(day.employeeId);
    if (!person || manualShift(person, day.date)) continue;
    const signature = day.shiftId && originalClocks.get(day.shiftId);
    const current = prepared.get(key(day));
    const proof = evidence.get(person.id) ?? new Set<string | undefined>();
    // A changed geometry is not evidence for the previous or the replacement clock.
    proof.add(
      signature && current?.kind === "WORK" && current.monthlyCarry && current.shiftId === day.shiftId && clocks.get(day.shiftId ?? "") === signature
        ? signature
        : undefined,
    );
    evidence.set(person.id, proof);
  }
  // Never replace a present (including conflicting) explicit carry with softer source evidence.
  for (const [id, geometry] of previousClocks ?? []) {
    if (!evidence.has(id)) evidence.set(id, new Set([geometry]));
  }

  const weeks = planningWeeks(input);
  const domains = new Map<string, { id: string; geometry: string }>();
  for (const [id, proof] of evidence) {
    const person = people.get(id);
    const [geometry] = proof;
    if (!person || person.planningEnabled === false || person.fixedImportedShiftId || usesMixed42(input, person) || proof.size !== 1 || !geometry) continue;
    const base = new Set(person.manualShiftBaseIds ?? person.shiftIds);
    const approved = person.shiftIds.find(shiftId => base.has(shiftId) && clocks.get(shiftId) === geometry);
    const shift = approved && shifts.get(approved);
    if (!approved || !shift) continue;
    const minutes = shift.segments.reduce((sum, segment) => sum + (segment.kind === "WORK" ? segment.end - segment.start : 0), 0);
    // The private domain also covers technical padding; don't rule out a necessary duration at a regime change.
    if (
      weeks.some(
        week =>
          week.endDate >= person.activeFrom &&
          (!person.activeUntil || person.activeUntil >= week.startDate) &&
          effectiveWeeklyMinutes(person, week.startDate, input) !== minutes * 5,
      )
    )
      continue;
    domains.set(id, { id: approved, geometry });
  }
  if (!domains.size) return unchanged;

  return {
    // The Python adapter already handles an explicit manual date or existing locked WORK as a local exception.
    forWorker: (person: EscalaEmployee) => {
      const domain = domains.get(person.id);
      return domain ? { ...person, fixedImportedShiftId: domain.id } : person;
    },
    accepts: (rows: readonly EscalaAssignment[]) =>
      rows.every(day => {
        const domain = domains.get(day.employeeId);
        if (!domain || day.kind !== "WORK" || !visible.has(day.date)) return true;
        const person = people.get(day.employeeId);
        const manual = person && manualShift(person, day.date);
        if (manual) return day.shiftId === manual;
        if (day.shiftId && trusted.get(key(day)) === day.shiftId) return true;
        return day.shiftId !== undefined && clocks.get(day.shiftId) === domain.geometry;
      }),
  };
}
