import { operationalClosedHolidayDates } from "../calendar/calendar";
import { operationalDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { EscalaError } from "../errors";
import type { EscalaAssignment, EscalaInput } from "../types";

export type ClosedHolidayRestCommand = { employeeId: string; date: string; approved: boolean };

export function canApproveClosedHolidayRest(input: EscalaInput, employeeId: string, date: string): boolean {
  const person = input.employees.find(item => item.id === employeeId);
  return (
    input.generationMode !== "HOURS_ONLY" &&
    operationalDates(input).includes(date) &&
    operationalClosedHolidayDates(input).has(date) &&
    Boolean(person && isEscalaPlanningParticipant(person) && person.activeFrom <= date && (!person.activeUntil || date <= person.activeUntil)) &&
    !(input.trainingTransfers ?? []).some(item => item.employeeId === employeeId && item.startDate <= date && date <= item.endDate) &&
    input.assignments.some(day => day.employeeId === employeeId && day.date === date && day.kind === "HOLIDAY")
  );
}

export function editClosedHolidayRest(input: EscalaInput, { employeeId, date, approved }: ClosedHolidayRestCommand): EscalaInput {
  const saved = input.assignments.find(day => day.employeeId === employeeId && day.date === date);
  if (approved ? !canApproveClosedHolidayRest(input, employeeId, date) : !saved?.holidayRestApproved)
    throw new EscalaError(
      422,
      "ESCALA_HOLIDAY_REST_INELIGIBLE",
      "Escolha o feriado fechado já preenchido na grade de uma pessoa ativa e sem afastamento ou realocação nesse dia.",
    );
  return {
    ...input,
    assignments: input.assignments.map(day => {
      if (day.employeeId !== employeeId || day.date !== date || Boolean(day.holidayRestApproved) === approved) return day;
      const { holidayRestApproved: _previous, ...rest } = day;
      return approved ? { ...rest, holidayRestApproved: true } : rest;
    }),
  };
}

export function preservesClosedHolidayRestApprovals(
  before: readonly EscalaAssignment[],
  after: readonly EscalaAssignment[],
  allowPublishedCopies = false,
): boolean {
  const keys = (assignments: readonly EscalaAssignment[]) =>
    assignments.filter(day => day.holidayRestApproved).map(day => JSON.stringify([day.employeeId, day.date]));
  const previous = keys(before),
    next = new Set(keys(after));
  return (allowPublishedCopies || previous.length === next.size) && previous.every(key => next.has(key));
}
