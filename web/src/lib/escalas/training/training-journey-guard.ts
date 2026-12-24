import { addDays } from "../dates";
import type { EscalaInput, EscalaIssue } from "../types";

/** Dates outside the training dates remain under the source branch. */
export function trainingJourneyIssues(input: EscalaInput, neighboring: readonly EscalaInput[] = []): EscalaIssue[] {
  const locations = new Map<string, string>();
  for (const link of input.trainingTransfers ?? [])
    if (link.direction === "OUTBOUND") {
      for (const day of link.days) locations.set(JSON.stringify([link.employeeId, day.date]), link.peerBranchCode);
    }
  const registrations = new Map(input.employees.map(person => [person.registration, person.id]));
  for (const peer of neighboring)
    if (peer.branchCode === input.branchCode) {
      for (const link of peer.trainingTransfers ?? [])
        if (link.direction === "OUTBOUND") {
          const employeeId = registrations.get(link.registration);
          if (!employeeId) continue;
          for (const day of link.days) locations.set(JSON.stringify([employeeId, day.date]), link.peerBranchCode);
        }
    }
  if (!locations.size) return [];
  const nights = new Set(input.shifts.filter(shift => shift.segments.some(segment => segment.kind !== "BREAK" && segment.end > 1440)).map(shift => shift.id));
  if (!nights.size) return [];
  const records = new Map(
    input.employees.flatMap(person => [...(person.planningHistory ?? []), ...person.history]).map(day => [JSON.stringify([day.employeeId, day.date]), day]),
  );
  for (const day of input.assignments) records.set(JSON.stringify([day.employeeId, day.date]), day);
  return [...records].flatMap(([key, day]) => {
    if (day.kind !== "WORK" || !nights.has(day.shiftId ?? "")) return [];
    const next = addDays(day.date, 1);
    const here = locations.get(key),
      there = locations.get(JSON.stringify([day.employeeId, next]));
    if (here === there && (here === undefined || (next <= input.endDate && day.date >= input.startDate))) return [];
    if (next < input.startDate || day.date > input.endDate) return [];
    return [
      {
        code: "TRAINING_BRANCH_OVERNIGHT",
        severity: "ERROR",
        employeeId: day.employeeId,
        date: next,
        message: "O turno atravessa a troca de filial do treinamento. Confira o horário que começa no dia anterior.",
      },
    ];
  });
}
