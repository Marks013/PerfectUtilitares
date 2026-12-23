import type { EscalaInput } from "../types";

export type Assignment = EscalaInput["assignments"][number];
export const assignmentKey = (day: Pick<Assignment, "employeeId" | "date">) => `${day.employeeId}\0${day.date}`;

export function workerAssignments(days: Assignment[], approvals?: ReadonlySet<string>): Assignment[] {
  return days.map(
    ({
      absenceSource: _absenceSource,
      absenceReason: _absenceReason,
      monthlyCarry: _monthlyCarry,
      carriedHolidayRest: _holidayRest,
      holidayRestApproved,
      ...day
    }) => (holidayRestApproved && day.kind === "HOLIDAY" && approvals?.has(day.date) ? { ...day, holidayRestApproved } : day),
  );
}
