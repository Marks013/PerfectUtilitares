import { fixedBoundaryReservations } from "./boundary";
import { operationalEscalaInput } from "../roster/eligibility";
import { EscalaError } from "../errors";
import type { EscalaAssignment, EscalaInput } from "../types";

type PublishedDay = { date: string; registration: string; signature: string; scheduled: boolean; holidayRestApproved?: true };

export function publishedDayIndex(rawInput: EscalaInput, firstDate: string, lastDate: string) {
  const input = operationalEscalaInput(rawInput);
  const employees = new Map(input.employees.map(person => [person.id, person]));
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const records = new Map<string, PublishedDay>();
  const register = (assignment: EscalaAssignment, scheduled: boolean, reservation = false) => {
    const person = employees.get(assignment.employeeId);
    if (
      !person ||
      assignment.date < firstDate ||
      assignment.date > lastDate ||
      assignment.date < person.activeFrom ||
      (person.activeUntil && assignment.date > person.activeUntil)
    )
      return;
    const key = JSON.stringify([person.registration, assignment.date]);
    const segments =
      assignment.kind === "WORK" ? shifts.get(assignment.shiftId ?? "")?.segments.map(segment => [segment.start, segment.end, segment.kind]) : undefined;
    // IDs, display names and lock flags do not change the employee's actual scheduled periods.
    const signature = JSON.stringify([assignment.kind, ...(segments ? [segments] : [])]);
    if (records.has(key)) {
      if (reservation) return;
      throw new EscalaError(
        409,
        "ESCALA_PUBLISHED_OVERLAP",
        `A matrícula ${person.registration} tem mais de um vínculo ou registro em ${assignment.date.split("-").reverse().join("/")}. Confira a identificação dela antes de publicar.`,
      );
    }
    records.set(key, {
      date: assignment.date,
      registration: person.registration,
      signature,
      scheduled,
      ...(scheduled && assignment.holidayRestApproved ? { holidayRestApproved: true } : {}),
    });
  };
  input.assignments.forEach(assignment => {
    register(assignment, true);
  });
  input.employees.forEach(person => {
    person.history.forEach(assignment => {
      register(assignment, false);
    });
  });
  fixedBoundaryReservations(input).forEach(assignment => {
    register(assignment, true, true);
  });
  return records;
}
