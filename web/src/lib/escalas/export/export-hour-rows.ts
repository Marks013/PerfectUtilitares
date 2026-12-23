import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { addDays, dayOfWeek } from "../dates";
import { isHoursReferenceOnly } from "../hours-reference";
import { lastChangeLine, latestVariants } from "../imports/latest-clock";
import { mixedWeeklyApplication } from "../reports/mixed-week-report";
import { sortScheduleEntries } from "../order";
import { type buildEscalaPresentation, escalaDuration } from "../presentation";
import type { EscalaInput } from "../types";

export type ReportPerson = ReturnType<typeof buildEscalaPresentation>["people"][number];

export function reportPeriod(value: string): string {
  return value.replace(/(\d{4})-(\d{2})-(\d{2})/g, "$3/$2/$1");
}

/** Keep distinct working times, breaks and paid durations even when grid labels are identical. */
export function proposedRows(person: ReportPerson, format: "pdf" | "xlsx", draftForReview = false) {
  // Quem mudou de horário aparece só com o atual e o dia da mudança.
  const current = latestVariants(person);
  if (current.length) return current.map(row => ({ ...row, entry: Number(row.schedule.slice(0, 2)) * 60 + Number(row.schedule.slice(3, 5)) }));
  const appliedClocks = format === "pdf" ? new Map(person.cells.map(cell => [cell.shiftId, cell.schedule])) : undefined;
  const variants = new Map<string, { code: string; schedule: string; interval: string; daily: string; entry: number; dates: string[]; shiftId?: string; importedReference?: true; changedOn?: string }>();
  for (const variant of person.proposedVariants) {
    if (draftForReview && !variant.importedReference && !appliedClocks?.has(variant.shiftId)) continue;
    const schedule = appliedClocks?.get(variant.shiftId) ?? variant.schedule;
    const key = JSON.stringify([schedule, variant.interval, variant.daily]);
    const existing = variants.get(key);
    if (existing) { existing.code += ` / ${variant.code}`; existing.dates.push(...variant.dates); }
    else variants.set(key, { ...variant, schedule, dates: [...variant.dates], entry: Number(schedule.slice(0, 2)) * 60 + Number(schedule.slice(3, 5)) });
  }
  if (variants.size) return [...variants.values()].sort((a, b) => a.entry - b.entry || a.schedule.localeCompare(b.schedule));
  const code = !person.cells.length ? effectiveScheduleMode(person.employee) === "UNTIMED" ? "ENC" : "NP"
    : person.cells.some(cell => cell.code === "ENC") ? "ENC" : person.cells.some(cell => cell.code === "NP") ? "NP"
    : person.cells.every(cell => cell.code === "AF") ? "AF" : person.cells.every(cell => cell.code === "FV") ? "FV" : "—";
  const schedule = !draftForReview ? person.proposedSchedule : code === "NP" ? "Horário não processado"
    : code === "ENC" ? "Sem horário fixo" : "Sem trabalho com horário neste período";
  return [{ code, schedule, interval: "Não se aplica", daily: "Não apurada", entry: Infinity, dates: [] as string[], shiftId: undefined, importedReference: undefined, changedOn: undefined }];
}

function appliedDates(dates: string[]): string {
  const ranges: { first: string; last: string }[] = [];
  for (const date of [...new Set(dates)].sort()) {
    const last = ranges.at(-1);
    if (last && date === addDays(last.last, 1)) last.last = date;
    else ranges.push({ first: date, last: date });
  }
  return ranges.length ? `Datas: ${ranges.map(({ first, last }) =>
    reportPeriod(first === last ? first : `${first} a ${last}`)).join("; ")}` : "";
}

type Applied = { dates: string[]; changedOn?: string };
const isWeekend = (date: string) => dayOfWeek(date) > 4;

/** Quem só tem horário próprio no fim de semana dispensa a lista de datas; os demais casos continuam com elas. */
export function appliedDays(row: Applied, rows: readonly Applied[]): string {
  const days = new Set(row.dates.map(dayOfWeek));
  // O horário anterior à última alteração não disputa o dia com o atual.
  const others = rows.filter(other => other !== row && !other.changedOn).flatMap(other => other.dates);
  if (row.dates.length && row.dates.every(isWeekend) && !others.some(date => days.has(dayOfWeek(date))))
    return [days.has(5) && "Sábados", days.has(6) && "Domingos"].filter(Boolean).join(" e ");
  if (row.dates.length && others.length && others.every(isWeekend))
    return row.dates.some(isWeekend) ? "Demais dias" : "Segunda a sexta";
  return appliedDates(row.dates);
}

/** Flatten before ordering: a person's later variant must not precede someone else's earlier shift. */
export function hourEntries(model: ReturnType<typeof buildEscalaPresentation>, input: EscalaInput, format: "pdf" | "xlsx", rank?: ReadonlyMap<string, number>, draftForReview = false) {
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const rows = model.hoursPeople.flatMap(person => {
    const variants = proposedRows(person, format, draftForReview);
    const hasAppliedVariants = variants.filter(row => row.dates.length).length > 1;
    return variants.map(row => {
      const application = isHoursReferenceOnly(input) ? "" : mixedWeeklyApplication(input, person.employee, row.dates);
      const segments = shifts.get(row.shiftId ?? "")?.segments ?? [];
      const meal = segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? segment.end - segment.start : 0), 0);
      return { employee: person.employee, ...row, application,
        baseReferenceOnly: !row.dates.length && (row.importedReference || person.baseReferenceOnly),
        dateLabel: row.changedOn ? lastChangeLine(row.changedOn) : hasAppliedVariants && !application ? appliedDays(row, variants) : "",
        interval: application && row.daily === "09:00" && meal ? `${row.interval} (${escalaDuration(meal)})` : row.interval };
    });
  });
  return rank ? rows.sort((left, right) => compareDisplayRank(rank, left, right)) : sortScheduleEntries(rows);
}

export function compareDisplayRank(rank: ReadonlyMap<string, number>, left: { employee: { id: string } }, right: { employee: { id: string } }) {
  return (rank.get(left.employee.id) ?? rank.size) - (rank.get(right.employee.id) ?? rank.size);
}
