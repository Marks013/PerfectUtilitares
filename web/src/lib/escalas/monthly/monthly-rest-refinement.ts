import { addDays, dayOfWeek, visibleDates, weekStart, workbookHistoryDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { currentLeadership } from "../roster/leadership";
import { manualShiftAt } from "../shift-catalog/manual-override";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaValidation } from "../types";
import { validateEscalaProposal } from "../validation/validation";
import type { RestProtection } from "../validation/rest-protection";

function sundaySpread({ summaries }: EscalaValidation): number {
  return summaries.length === 2 ? Math.abs(summaries[0].sundaysWorked - summaries[1].sundaysWorked) : Infinity;
}

/** Apply soft preferences only through equivalent daily staffing and clock coverage. */
export function refineInheritedMonthlyRest(
  input: EscalaInput,
  preferences: ReadonlyMap<string, readonly number[]>,
  pinned: (day: EscalaAssignment) => boolean,
  restProtection?: RestProtection,
): EscalaInput {
  if (!preferences.size || input.generationMode === "HOURS_ONLY") return input;
  const deadline = performance.now() + 150;
  const holidays = new Set([
    ...input.policy.closedDates,
    ...input.policy.authorizedHolidayDates,
    ...input.policy.holidayDates,
    ...(input.policy.paidHolidayDates ?? []),
    ...(input.policy.calendarProvenance?.dates ?? []),
  ]);
  const workbookHistory = workbookHistoryDates(input);
  const weeks = new Map<string, { date: string; weekday: number; before: string; after: string }[]>();
  for (const date of visibleDates(input)) {
    const weekday = dayOfWeek(date);
    if (weekday === 5 || holidays.has(date) || workbookHistory.has(date)) continue;
    const week = weekStart(date, input);
    const days = weeks.get(week) ?? [];
    days.push({ date, weekday, before: addDays(date, -1), after: addDays(date, 1) });
    weeks.set(week, days);
  }
  const clocks = new Set(input.shifts.filter(shift => shift.segments.every(segment => segment.start >= 0 && segment.end <= 1440)).map(shift => shift.id));
  const people = input.employees.filter(
    person =>
      isEscalaPlanningParticipant(person) &&
      person.offMode !== "FIXED" &&
      person.offPattern === "ANY" &&
      person.scheduleMode !== "UNTIMED" &&
      person.scheduleMode !== "MISSING",
  );
  const groups = new Map<string, EscalaEmployee[]>();
  const group = (person: EscalaEmployee) => {
    const leadership = currentLeadership(person);
    return JSON.stringify([person.sector, person.role, leadership?.role, [...(leadership?.sectors ?? [])].sort()]);
  };
  const context = new Map(
    people.map(person => [
      person.id,
      new Map([...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? [])].map(day => [day.date, day.kind])),
    ]),
  );
  const positions = new Map<string, Map<string, number>>();
  for (const person of people) {
    const key = group(person);
    const peers = groups.get(key) ?? [];
    peers.push(person);
    groups.set(key, peers);
    positions.set(person.id, new Map());
  }
  for (const [index, day] of input.assignments.entries()) positions.get(day.employeeId)?.set(day.date, index);

  let current = input,
    candidates = 0,
    validations = 0;
  function editable(person: EscalaEmployee, day: EscalaAssignment, weekday: number) {
    return (
      !day.locked &&
      !day.monthlyCarry &&
      !day.carriedHolidayRest &&
      !day.absenceSource &&
      !pinned(day) &&
      !person.fixedOffDays.includes(weekday) &&
      !person.manualShiftByDate?.[day.date] &&
      !manualShiftAt(person, day.date)
    );
  }
  function kindAt(person: EscalaEmployee, date: string) {
    const index = positions.get(person.id)?.get(date);
    return index === undefined ? context.get(person.id)?.get(date) : current.assignments[index].kind;
  }
  const allowedClock = (person: EscalaEmployee, clock: string) =>
    person.shiftIds.includes(clock) &&
    (!person.manualShiftBaseIds || person.manualShiftBaseIds.includes(clock)) &&
    (!person.fixedImportedShiftId || person.fixedImportedShiftId === clock);
  const off = ({ shiftId: _shiftId, ...day }: EscalaAssignment): EscalaAssignment => ({ ...day, kind: "OFF" });

  for (const person of people) {
    const wanted = preferences.get(person.id);
    if (!wanted?.length) continue;
    const own = positions.get(person.id);
    if (!own) continue;
    for (const days of weeks.values())
      for (const first of days)
        for (const second of days) {
          if (performance.now() >= deadline || candidates >= 2400 || validations >= 4) return current;
          if (
            !wanted.includes(first.weekday) ||
            wanted.includes(second.weekday) ||
            (person.preferredOffDays.includes(second.weekday) && !person.preferredOffDays.includes(first.weekday))
          )
            continue;
          const ownWork = own.get(first.date),
            ownOff = own.get(second.date);
          if (ownWork === undefined || ownOff === undefined) continue;
          const work = current.assignments[ownWork],
            rest = current.assignments[ownOff],
            clock = work.shiftId;
          if (
            work.kind !== "WORK" ||
            rest.kind !== "OFF" ||
            !clock ||
            !clocks.has(clock) ||
            !allowedClock(person, clock) ||
            !editable(person, work, first.weekday) ||
            !editable(person, rest, second.weekday)
          )
            continue;
          // Never create a new adjacent OFF pair, including at the planning boundary.
          if ([first.before, first.after].some(date => date !== second.date && kindAt(person, date) === "OFF")) continue;
          for (const peer of groups.get(group(person)) ?? []) {
            if (performance.now() >= deadline || ++candidates > 2400 || validations >= 4) return current;
            if (
              person.id === peer.id ||
              !allowedClock(peer, clock) ||
              (peer.preferredOffDays.includes(first.weekday) && !peer.preferredOffDays.includes(second.weekday))
            )
              continue;
            const peerWanted = preferences.get(peer.id);
            if (peerWanted?.includes(first.weekday) && !peerWanted.includes(second.weekday)) continue;
            const other = positions.get(peer.id);
            if (!other) continue;
            const peerOff = other.get(first.date),
              peerWork = other.get(second.date);
            if (peerOff === undefined || peerWork === undefined) continue;
            const otherRest = current.assignments[peerOff],
              otherWork = current.assignments[peerWork];
            if (
              otherRest.kind !== "OFF" ||
              otherWork.kind !== "WORK" ||
              otherWork.shiftId !== clock ||
              !editable(peer, otherRest, first.weekday) ||
              !editable(peer, otherWork, second.weekday) ||
              [second.before, second.after].some(date => date !== first.date && kindAt(peer, date) === "OFF")
            )
              continue;
            const replacements = new Map<number, EscalaAssignment>([
              [ownWork, off(work)],
              [ownOff, { ...rest, kind: "WORK", shiftId: clock }],
              [peerOff, { ...otherRest, kind: "WORK", shiftId: clock }],
              [peerWork, off(otherWork)],
            ]);
            const pair = [...own.values(), ...other.values()];
            const scope = { ...current, employees: [person, peer], demands: [] };
            validations++;
            // Same-day coverage is identical by construction. The caller checks the complete roster once.
            const proposed = validateEscalaProposal(
              { ...scope, assignments: pair.map(index => replacements.get(index) ?? current.assignments[index]) },
              restProtection,
            );
            if (!proposed.valid) continue;
            if (first.weekday === 6 || second.weekday === 6) {
              if (validations >= 4 || performance.now() >= deadline) return current;
              validations++;
              const previous = validateEscalaProposal({ ...scope, assignments: pair.map(index => current.assignments[index]) }, restProtection);
              // Preserve balance using the same civil-day counting as validation, including any overnight work.
              const previousSpread = sundaySpread(previous);
              if (!previous.valid || !Number.isFinite(previousSpread) || sundaySpread(proposed) > previousSpread) continue;
            }
            if (performance.now() >= deadline) return current;
            const assignments = current.assignments.slice();
            for (const [index, day] of replacements) assignments[index] = day;
            current = { ...current, assignments };
            break;
          }
        }
  }
  return current;
}
