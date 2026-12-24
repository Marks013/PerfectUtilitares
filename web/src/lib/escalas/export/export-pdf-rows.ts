import type { PdfRosterGroup } from "./export-pdf-layout";
import { sortRestEntries, sortScheduleEntries } from "../presentation/order";
import { type buildEscalaPresentation, escalaDuration } from "../presentation/presentation";
import { compareDisplayRank, type hourEntries, type ReportPerson } from "./export-hour-rows";
import { type workbookTraining, workbookTrainingClocks, type TrainingDay, type WorkbookIdentity } from "./export-training";

export type PdfModel = ReturnType<typeof buildEscalaPresentation>;
export type PdfTraining = ReturnType<typeof workbookTraining>;
export type PdfRosterRow = PdfRosterGroup & {
  employee: WorkbookIdentity;
  person?: ReportPerson;
  days?: ReadonlyMap<string, TrainingDay>;
};
export type PdfHourRow = Pick<ReturnType<typeof hourEntries>[number], "schedule" | "code" | "interval" | "daily" | "application" | "dateLabel"> &
  PdfRosterGroup & {
    employee: WorkbookIdentity;
  };
export const pdfTrainingRole = (role: string) => (role && role !== "—" ? `${role} · Treinamento` : "Treinamento");

/** Hide relocated dates in the PDF only; do not recompute coverage or alter stored assignments. */
export function projectPdfLocal(person: ReportPerson, training: PdfTraining) {
  const { registration } = person.employee;
  const away = training.outgoing.get(registration);
  const arrival = training.incoming.get(registration)?.days;
  if (!away?.size && !arrival?.size) return person;
  const omit = (date: string) => away?.has(date) || arrival?.has(date);
  const cells = person.cells.map(cell =>
    omit(cell.date)
      ? {
          ...cell,
          code: "FV",
          restCode: "FV",
          description: "Fora do vínculo",
          shiftId: undefined,
          schedule: "Fora do vínculo",
          interval: "Não se aplica",
          daily: "Não apurada",
        }
      : cell,
  );
  if (cells.length && cells.every(cell => cell.code === "FV" || ("outside" in cell && cell.outside)) && !arrival?.size) return;
  const proposedVariants = person.proposedVariants.flatMap(variant => {
    const dates = variant.dates.filter(date => !omit(date));
    return variant.dates.length && !dates.length ? [] : [{ ...variant, dates }];
  });
  const proposedSchedule =
    person.proposedVariants.length && !proposedVariants.length
      ? cells.some(cell => cell.code === "ENC")
        ? "Sem horário fixo"
        : "Sem trabalho com horário neste período"
      : person.proposedSchedule;
  return { ...person, cells, proposedVariants, proposedSchedule };
}

export function pdfRoster(people: ReportPerson[], training?: PdfTraining, rank?: ReadonlyMap<string, number>): PdfRosterRow[] {
  const local = new Set(people.map(({ employee }) => employee.registration));
  const rows: PdfRosterRow[] = people.map(person => ({
    employee: person.employee,
    person,
    baseReferenceOnly: person.baseReferenceOnly && !training?.incoming.has(person.employee.registration),
    days: training?.incoming.get(person.employee.registration)?.days,
  }));
  for (const { employee, days } of training?.incoming.values() ?? []) {
    if (!local.has(employee.registration)) rows.push({ employee, days, baseReferenceOnly: false });
  }
  return !training?.incoming.size ? rows : rank ? rows.sort((left, right) => compareDisplayRank(rank, left, right)) : sortRestEntries(rows);
}

export function pdfTrainingHours(local: PdfHourRow[], incoming: PdfTraining["incoming"], rank?: ReadonlyMap<string, number>) {
  if (!incoming.size) return local;
  const byRegistration = new Map<string, PdfHourRow[]>();
  const rows = local.filter(row => {
    const { registration } = row.employee;
    if (!incoming.has(registration)) return true;
    const current = byRegistration.get(registration) ?? [];
    if (!row.baseReferenceOnly && row.schedule !== "Fora do vínculo" && row.schedule !== "Sem trabalho com horário neste período") current.push(row);
    byRegistration.set(registration, current);
    return false;
  });
  const join = (values: string[]) => [...new Set(values.filter(Boolean))].join("\n");
  for (const { employee, days } of incoming.values()) {
    const native = byRegistration.get(employee.registration) ?? [];
    const clocks = workbookTrainingClocks(days.values()).split("\n").filter(Boolean);
    const untimed = [...days.values()].some(day => day.kind === "DUTY");
    const schedule = join([...native.map(row => row.schedule), ...clocks]) || (untimed ? "ENC — Sem horário fixo" : "Sem trabalho com horário neste período");
    const durations = [...days.values()].flatMap(day => (day.paidMinutes === undefined ? [] : [escalaDuration(day.paidMinutes)]));
    rows.push({
      employee: { ...employee, role: pdfTrainingRole(employee.role) },
      baseReferenceOnly: false,
      code: join([...native.map(row => row.code), clocks.length ? "T" : untimed ? "ENC" : "—"]),
      schedule,
      interval: join(native.map(row => row.interval)) || "—",
      daily: join([...native.map(row => row.daily).filter(value => value !== "Não apurada"), ...durations]) || "—",
      dateLabel: join(native.map(row => (row.dateLabel.startsWith("Última ") ? row.dateLabel : ""))),
      application: join(native.map(row => row.application)),
    });
  }
  return rank ? rows.sort((left, right) => compareDisplayRank(rank, left, right)) : sortScheduleEntries(rows);
}
