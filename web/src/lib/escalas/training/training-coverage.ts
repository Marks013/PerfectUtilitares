import type { EscalaInput } from "../types";

/** A relocated day is labor history, not evidence for recurring settings in the home branch. */
export function outboundTrainingDates(input: Pick<EscalaInput, "trainingTransfers">) {
  const byEmployee = new Map<string, Set<string>>();
  for (const link of input.trainingTransfers ?? []) {
    if (link.direction !== "OUTBOUND") continue;
    const dates = byEmployee.get(link.employeeId) ?? new Set<string>();
    for (const day of link.days) dates.add(day.date);
    byEmployee.set(link.employeeId, dates);
  }
  return byEmployee;
}

/** Existing work in the source roster counts toward labor rules, not sector service. */
export function trainingCoverageExclusions(input: Pick<EscalaInput, "trainingTransfers">): { employeeId: string; date: string }[] {
  const records = new Map<string, { employeeId: string; date: string }>();
  for (const transfer of input.trainingTransfers ?? []) {
    if (transfer.direction !== "OUTBOUND") continue;
    for (const day of transfer.days) {
      if (day.kind !== "WORK" && day.kind !== "DUTY") continue;
      records.set(`${transfer.employeeId}\0${day.date}`, { employeeId: transfer.employeeId, date: day.date });
    }
  }
  return [...records.values()];
}

/** A shift's anchor, not its later civil-day slices, controls its service eligibility. */
export function trainingCoverageLookup(input: Pick<EscalaInput, "trainingTransfers">) {
  const keys = new Set(trainingCoverageExclusions(input).map(({ employeeId, date }) => `${employeeId}\0${date}`));
  return (employeeId: string, date: string) => keys.has(`${employeeId}\0${date}`);
}
