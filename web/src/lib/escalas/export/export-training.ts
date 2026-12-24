import type { EscalaEmployee, EscalaInput, EscalaTrainingTransfer } from "../types";

export type WorkbookIdentity = Pick<EscalaEmployee, "id" | "sector" | "registration" | "name" | "role">;
export type TrainingDay = EscalaTrainingTransfer["days"][number];
export const trainingDayCode: Record<TrainingDay["kind"], string> = { WORK: "T", DUTY: "ENC", OFF: "F", HOLIDAY: "FE" };

export function workbookTraining(input: EscalaInput, dates: readonly string[]) {
  const visible = new Set(dates);
  const incoming = new Map<string, { employee: WorkbookIdentity; days: Map<string, TrainingDay> }>();
  const outgoing = new Map<string, Set<string>>();
  const employees = new Map(input.employees.map(employee => [employee.registration, employee]));
  for (const link of input.trainingTransfers ?? []) {
    const days = link.days.filter(day => day.date >= link.startDate && day.date <= link.endDate && visible.has(day.date));
    if (!days.length) continue;
    if (link.direction === "OUTBOUND") {
      const current = outgoing.get(link.registration) ?? new Set();
      for (const day of days) current.add(day.date);
      outgoing.set(link.registration, current);
      continue;
    }
    const current = incoming.get(link.registration) ?? {
      employee: employees.get(link.registration) ?? {
        id: link.employeeId,
        sector: "Treinamento",
        registration: link.registration,
        name: link.employeeName,
        role: "—",
      },
      days: new Map<string, TrainingDay>(),
    };
    for (const day of days) current.days.set(day.date, day);
    incoming.set(link.registration, current);
  }
  return { incoming, outgoing };
}

const trainingClockLabel = (day: TrainingDay) => (day.kind === "WORK" ? day.clockLabel?.replaceAll("–", "-") : undefined);

export function workbookTrainingClocks(days: Iterable<TrainingDay>): string {
  const clocks = [...days]
    .sort((left, right) => left.date.localeCompare(right.date))
    .map(trainingClockLabel)
    .filter(Boolean);
  return [...new Set(clocks)].join("\n");
}
