import { z } from "zod";
import { holidayLabel } from "../calendar/calendar";
import { isDate, operationalDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import type { EscalaWorkspace } from "../types";

const identity = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[\p{L}\p{N}_.:-]+$/u);
const date = z.string().refine(isDate);
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const version = z.number().int().min(1).max(2_000_000_000);
export const holidayWorkSelection = z.strictObject({ id: identity, revision: version });
export const holidayWorkCommand = holidayWorkSelection.extend({
  employeeId: identity,
  date,
  expectedVersion: version.nullable(),
  value: z
    .discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("MARKED") }),
      z.strictObject({ mode: z.literal("TOTAL"), total: time }),
      z.strictObject({ mode: z.literal("PUNCHES"), punches: z.tuple([time, time, time, time]) }),
    ])
    .nullable(),
});
export type HolidayWorkCommand = z.infer<typeof holidayWorkCommand>;
export type HolidayWorkCategory = "ENC" | "EMPLOYEE";
export type HolidayWorkEntry = {
  date: string;
  employeeId: string;
  category: HolidayWorkCategory;
  workedMinutes: number | null;
  punches: string[] | null;
  version: number;
};
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
export const holidayWorkKey = (employeeId: string, day: string) => JSON.stringify([employeeId, day]);

export function holidayWorkDuration(value: NonNullable<HolidayWorkCommand["value"]>): { workedMinutes: number | null; punches: string[] } | null {
  if (value.mode === "MARKED") return { workedMinutes: null, punches: [] };
  if (value.mode === "TOTAL") {
    const total = minutes(value.total);
    return total > 0 ? { workedMinutes: total, punches: [] } : null;
  }
  const [start, pause, resume, end] = value.punches.map(minutes);
  return start < pause && pause < resume && resume < end ? { workedMinutes: pause - start + end - resume, punches: value.punches } : null;
}

/** A separate record for an active person on a closed holiday, without changing their schedule. */
export function eligibleHolidayWork({ input, workforce }: Pick<EscalaWorkspace, "input" | "workforce">) {
  const holidays = new Set(input.policy.holidayDates);
  const closed = new Set(input.policy.closedDates);
  const absences = new Set([
    ...input.assignments
      .filter(mark => mark.kind === "ABSENCE" || mark.kind === "WORK" || mark.kind === "DUTY" || mark.holidayRestApproved)
      .map(mark => holidayWorkKey(mark.employeeId, mark.date)),
    ...(workforce?.legacyAbsenceDays ?? []).map(([employeeId, day]) => holidayWorkKey(employeeId, day)),
  ]);
  const hidden = new Set(workforce?.openEndedAbsenceEmployeeIds);
  const transfers = (input.trainingTransfers ?? []).filter(item => item.direction === "OUTBOUND");
  const people = input.employees.filter(person => isEscalaPlanningParticipant(person) && !hidden.has(person.id));
  return operationalDates(input).flatMap(day => {
    if (!holidays.has(day) || !closed.has(day)) return [];
    const employees = people
      .filter(
        person =>
          person.activeFrom <= day &&
          (!person.activeUntil || person.activeUntil >= day) &&
          !absences.has(holidayWorkKey(person.id, day)) &&
          !transfers.some(item => item.employeeId === person.id && item.startDate <= day && item.endDate >= day),
      )
      .map(person => ({
        id: person.id,
        name: person.name,
        category: (effectiveScheduleMode(person) === "UNTIMED" ? "ENC" : "EMPLOYEE") as HolidayWorkCategory,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, "pt-BR") || a.id.localeCompare(b.id));
    return [{ date: day, label: holidayLabel(input, day) ?? "Feriado fechado", employees }];
  });
}
