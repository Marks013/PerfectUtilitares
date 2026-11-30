import { createHash } from "node:crypto";
import { readSheet } from "read-excel-file/node";
import { prepareXlsxArchive } from "@/lib/spreadsheets/xlsx-security";
import { addDays, dayOfWeek, visibleDates, weekStart } from "./dates";
import { isEscalaPlanningParticipant } from "./eligibility";
import { EscalaError } from "./errors";
import { effectiveScheduleMode } from "./fpre136-schedule";
import { generationScenarioBasis } from "./hours-reference";
import { usesMixed42Week } from "./labor-rules";
import { planningWeeks } from "./planning-calendar";
import { hiddenScheduleColumns } from "./schedule-workbook-columns";
import { fitsTurnoWorkBlockLimit, hasTurnoMinimumMealInterval, markingKey, markingsFromShift, readTurnoClockMarks } from "./shift-catalog/domain";
import { manualCatalogShift, manualShiftAt, materializeManualShiftOverrides, withManualShiftOverride } from "./shift-catalog/manual-override";
import type { TurnoClockMarks } from "./shift-catalog/contracts";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "./types";

type WorkbookRow = { line: number; registration: string; dates: string[]; clocks: Map<string, TurnoClockMarks>; rests: Set<string>; held: Set<string> };
const label = (date: string) => date.split("-").reverse().join("/");
const text = (value: unknown) => String(value ?? "").trim();
const normalize = (value: unknown) => text(value).normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
const workbookError = (message: string) => new EscalaError(422, "ESCALA_WORKBOOK_CONTENT", message);
const weekdays = ["segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"];

function parseMarks(value: string): TurnoClockMarks | null {
  const schedule = value.split(" — ")[0].trim().replace(/^T\d+\s+/, "");
  const pattern = /^(\d{2}[:-]\d{2})\s*[-–]\s*(\d{2}[:-]\d{2})(?:\s*\/\s*(\d{2}[:-]\d{2})\s*[-–]\s*(\d{2}[:-]\d{2}))?$/;
  const match = pattern.exec(schedule);
  // In an explicit period, 13-00 can only denote 13:00. Bounds and order are still validated.
  return match ? readTurnoClockMarks([match[1], match[2], match[3] ?? "00:00", match[4] ?? "00:00"].map(mark => mark.replace("-", ":")).join(" "))
    : readTurnoClockMarks(schedule);
}

/** Pairs clock values with explicit dates of a mixed schedule, never with Txx cells. */
function clockValues(value: string, dates: string[], line: number, weekly?: Map<string, TurnoClockMarks>) {
  const result = new Map<string, TurnoClockMarks>();
  const simple = parseMarks(value);
  if (simple) return new Map(dates.map(date => [date, simple]));
  if (!value || /^(?:ENC|NP|AF|FV|Sem trabalho com horário)/i.test(value)) return result;
  if (!value.startsWith("Varia no mês: ")) throw workbookError(`Linha ${line}: confira a coluna “Horário proposto”.`);
  const variants = value.slice("Varia no mês: ".length).split(/\s+\|\s+(?=T\d+\s)/);
  const allowed = new Set(variants.map(parseMarks).filter((marks): marks is TurnoClockMarks => marks !== null).map(markingKey));
  if (weekly?.size && allowed.size === variants.length && [...weekly.values()].every(marks => allowed.has(markingKey(marks)))) return weekly;
  for (const variant of variants) {
    const marks = parseMarks(variant);
    const ranges = / — Aplicado: (.+?)(?: \(escolha manual\))?$/.exec(variant)?.[1];
    if (!marks || !ranges) throw workbookError(`Linha ${line}: há mais de um horário sem indicação clara de datas. Indique um horário ou use a escala com as datas de cada horário.`);
    for (const range of ranges.split(/;\s*/)) {
      const [from, until = from] = range.split(" a ").map(part => part.split("/").reverse().join("-"));
      const applied = dates.filter(date => date >= from && date <= until);
      if (!applied.length || applied.some(date => result.has(date))) throw workbookError(`Linha ${line}: confira as datas de cada horário.`);
      for (const date of applied) result.set(date, marks);
    }
  }
  return result;
}

async function readWeeklyApplications(bytes: Buffer, input: EscalaInput, dates: string[]) {
  const byPerson = new Map<string, Map<string, TurnoClockMarks>>();
  const weekLabel = (date: string) => label(date).slice(0, 5);
  let hours: unknown[][];
  try { hours = await readSheet(bytes, "Horarios"); }
  catch { return byPerson; }
  const application = hours[3]?.findIndex(cell => normalize(cell) === "aplicacao nas semanas");
  if (application === undefined || application < 0) return byPerson;
  for (const row of hours.slice(4)) {
    const registration = text(row[1]), marks = parseMarks(text(row[5]));
    if (!registration || !marks) continue;
    const clockMap = byPerson.get(registration) ?? new Map<string, TurnoClockMarks>();
    for (const entry of text(row[application]).split("\n")) {
      const parsed = /^(\d{2}\/\d{2})[–-]\d{2}\/\d{2}: \d+ dias? · (.+)$/.exec(entry);
      if (!parsed) continue;
      const days = parsed[2].split(/,\s*/).map(part => /\s(\d{2})$/.exec(part)?.[1]);
      for (const date of dates.filter(date => weekLabel(weekStart(date, input)) === parsed[1] && days.includes(date.slice(8)))) {
        const old = clockMap.get(date);
        if (old && markingKey(old) !== markingKey(marks)) throw workbookError(`Matrícula ${registration}: a aba Horarios informa dois horários para ${label(date)}.`);
        clockMap.set(date, marks);
      }
    }
    byPerson.set(registration, clockMap);
  }
  return byPerson;
}

export async function readScheduleWorkbook(bytes: Buffer, input: EscalaInput) {
  bytes = prepareXlsxArchive(bytes, { strict: true, allowInertPrinterSettings: true, maxEntryUncompressedBytes: 4 * 1024 ** 2, maxTotalUncompressedBytes: 16 * 1024 ** 2 });
  let source: unknown[][];
  try { source = await readSheet(bytes, "Escala"); }
  catch { throw workbookError("Não encontrei a aba Escala. Baixe a planilha de folgas do PerfectUtilitares e use esse arquivo."); }
  const dates = visibleDates(input);
  const metadata = text(source[1]?.[0]);
  if (!text(source[0]?.[0]).startsWith(`Filial ${input.branchCode} - `)) throw workbookError("A planilha é de outra filial. Abra o rascunho da mesma filial.");
  if (!dates.length || !metadata.includes(`${label(dates[0])} a ${label(dates.at(-1) as string)}`)) throw workbookError("O período da planilha não é o deste rascunho.");
  if (!metadata.includes(`Jornada escolhida: ${input.defaultWeeklyHours}h.`)) throw workbookError("As horas da planilha diferem das horas do rascunho. Use a planilha da mesma jornada.");
  const head = source[3] ?? [], calendar = head.slice(5);
  const dayLabel = (value: unknown) => text(value).split(/\s+/)[0]?.replace(/\*$/, "");
  const full = dates.every((date, i) => dayLabel(calendar[i]) === date.slice(8)) && !calendar.slice(dates.length).some(value => text(value));
  const daysByLabel = new Map(dates.map(date => [date.slice(8), date]));
  const columns: { date: string; index: number }[] = [];
  let valid = true;
  for (const [index, cell] of calendar.entries()) {
    if (!text(cell)) continue;
    const date = full ? dates[index] : daysByLabel.size === dates.length ? daysByLabel.get(dayLabel(cell)) : undefined;
    if (!date || columns.at(-1) && date <= (columns.at(-1)?.date ?? "")) { valid = false; break; }
    columns.push({ date, index: index + 5 });
  }
  if (!valid || ["setor", "matricula", "colaborador", "cargo", "horario proposto"].some((title, i) => normalize(head[i]) !== title)) {
    throw workbookError("O cabeçalho ou os dias da aba Escala foram alterados. Baixe uma nova planilha de folgas para preencher.");
  }
  const hidden = hiddenScheduleColumns(bytes);
  const sourceDays = columns.filter(({ index }) => !hidden.some(range => index + 1 >= range.from && index + 1 <= range.to));
  const importDates = sourceDays.map(day => day.date), inScope = new Set(importDates);
  if (!importDates.length) throw workbookError("Não há nenhum dia visível na aba Escala. Mostre os dias que deseja importar.");
  const found = new Set<string>();
  const rows: WorkbookRow[] = [];
  const weekly = source.slice(4).some(row => text(row[4]).startsWith("Varia no mês: "))
    ? await readWeeklyApplications(bytes, input, importDates) : new Map<string, Map<string, TurnoClockMarks>>();
  for (const [i, row] of source.slice(4).entries()) {
    if (row.every(cell => !text(cell)) || text(row[0]).startsWith("Setor: ") && !text(row[1])) continue;
    const registration = text(row[1]), line = i + 5;
    if (!registration || registration.length > 60) throw workbookError(`Linha ${line}: informe a matrícula como no cadastro.`);
    if (found.has(registration)) throw workbookError(`Linha ${line}: a matrícula ${registration} aparece mais de uma vez.`);
    found.add(registration);
    const rests = new Set<string>(), held = new Set<string>();
    for (const { index, date } of sourceDays) {
      const value = normalize(row[index]).toUpperCase();
      if (["F", "F*", "FOLGA"].includes(value)) rests.add(date);
      else if (["FE", "FE*", "AF", "FV"].includes(value)) held.add(date);
      // Remaining cells, including Txx, never determine the clock.
    }
    const clocks = clockValues(text(row[4]), dates, line, weekly.get(registration));
    rows.push({ line, registration, dates: importDates, clocks: new Map([...clocks].filter(([date]) => inScope.has(date))), rests, held });
  }
  if (rows.length === 0 || rows.length > 250) throw workbookError("A aba Escala precisa ter de 1 a 250 colaboradores.");
  return rows;
}

const assignmentKey = (day: Pick<EscalaAssignment, "employeeId" | "date">) => `${day.employeeId}\0${day.date}`;
const active = (person: EscalaEmployee, date: string) => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil);
const dayMode = (count: number): EscalaEmployee["offMode"] => count === 2 ? "FIXED" : count === 1 ? "MIXED" : "VARIABLE";
type CatalogClock = { code: number | null; archived: boolean };
export type ScheduleWorkbookStats = {
  people: number; restChanges: number; clockChanges: number; preserved: number;
  fixed: { registration: string; days: string[] }[];
};

function observedFixedRest(person: EscalaEmployee, observations: { date: string; off: boolean }[]) {
  const byDay = weekdays.map((_, weekday) => observations.filter(day => dayOfWeek(day.date) === weekday));
  const keep = person.fixedOffDays.filter(day => !byDay[day].some(item => !item.off));
  const recurrent = byDay.flatMap((days, weekday) =>
    weekday < 5 && days.length >= 3 && days.every(day => day.off) ? [weekday] : []);
  return [...new Set([...keep, ...recurrent])].slice(0, 2).sort((a, b) => a - b);
}

export function planScheduleWorkbook(input: EscalaInput, rows: WorkbookRow[], catalog: ReadonlyMap<string, CatalogClock>) {
  const dates = visibleDates(input), visible = new Set(dates), activeWeeks = new Set(planningWeeks(input)
    .filter(week => week.dates.length === 7 && week.dates.every(day => visible.has(day))).flatMap(week => week.dates));
  const closed = new Set(input.policy.closedDates), holidays = new Set(input.policy.holidayDates);
  const saved = new Map(input.assignments.map(day => [assignmentKey(day), day])), employees = new Map(input.employees.map(person => [person.registration, person]));
  const local = new Map<string, EscalaInput["shifts"]>();
  for (const shift of input.shifts) {
    const result = markingsFromShift(shift);
    if (!result.ok) continue;
    const key = markingKey(result.markings);
    const list = local.get(key) ?? [];
    list.push(shift); local.set(key, list);
  }
  const missing = new Map<string, TurnoClockMarks>();
  const additionalShifts = new Map<string, EscalaInput["shifts"][number]>();
  const excessiveBlocks = new Set<number>();
  const stats: ScheduleWorkbookStats = { people: 0, fixed: [], restChanges: 0, clockChanges: 0, preserved: 0 };
  for (const row of rows) {
    const original = employees.get(row.registration);
    if (!original || !isEscalaPlanningParticipant(original)) throw workbookError(`Linha ${row.line}: a matrícula ${row.registration} não está na equipe ativa deste rascunho.`);
    const partial = row.dates.length < dates.length;
    const rosterDay = (date: string) => saved.get(assignmentKey({ employeeId: original.id, date }));
    const activeDates = row.dates.filter(date => {
      if (!visible.has(date) || !active(original, date)) return false;
      const old = rosterDay(date);
      if (!partial || !(old?.locked || original.manualShiftByDate?.[date] || manualShiftAt(original, date)
        || original.fixedOffDays.includes(dayOfWeek(date)) || closed.has(date) || old?.kind === "ABSENCE" || old?.kind === "HOLIDAY" || row.held.has(date))) return true;
      if (row.rests.has(date) && old?.kind !== "OFF" || row.clocks.has(date) && old?.kind === "WORK") stats.preserved++;
      return false;
    });
    const weeks = new Map<string, Set<string>>();
    for (const date of activeDates) {
      const marks = row.clocks.get(date);
      if (!marks) continue;
      const start = weekStart(date, input), kinds = weeks.get(start) ?? new Set<string>();
      kinds.add(markingKey(marks)); weeks.set(start, kinds);
    }
    const variableWeeks = new Set([...weeks].filter(([, kinds]) => kinds.size > 1).map(([start]) => start));
    if (activeDates.some(date => variableWeeks.has(weekStart(date, input)) && !usesMixed42Week(input, original, date))) {
      throw workbookError(`Linha ${row.line}: use um horário por pessoa, exceto nas semanas já configuradas com horários de 8h e 9h.`);
    }
    let person = original;
    const schedules = new Map<string, { shiftId: string; marks: TurnoClockMarks; code: number }>();
    for (const date of activeDates) {
      const marks = row.clocks.get(date);
      if (!marks) continue;
      const key = markingKey(marks), real = catalog.get(key);
      if (real?.archived) throw workbookError(`Linha ${row.line}: o horário ${marks.join(" ")} foi retirado. Restaure-o no catálogo ou escolha outro horário.`);
      if (schedules.has(key)) continue;
      const aliases = local.get(key) ?? [];
      const same = aliases.find(shift => activeDates.some(day => saved.get(assignmentKey({employeeId: person.id, date: day}))?.shiftId === shift.id))
        ?? aliases.find(shift => person.shiftIds.includes(shift.id)) ?? aliases[0];
      const shiftId = same?.id ?? "xlsx-" + createHash("sha256").update(key).digest("hex").slice(0, 20);
      const changingWork = activeDates.some(day => markingKey(row.clocks.get(day) ?? ["","","",""]) === key && !row.rests.has(day) && !row.held.has(day)
        && (!same || saved.get(assignmentKey({ employeeId: person.id, date: day }))?.shiftId !== same.id));
      if ((!real?.code || changingWork) && !fitsTurnoWorkBlockLimit(marks)) {
        excessiveBlocks.add(row.line);
        continue;
      }
      if ((!real?.code || changingWork) && !hasTurnoMinimumMealInterval(marks)) throw workbookError(`Linha ${row.line}: ajuste o tempo de almoço para a duração desse horário.`);
      if (!real?.code) missing.set(key, marks);
      schedules.set(key, { shiftId, marks, code: real?.code ?? 1500 });
    }
    if (excessiveBlocks.has(row.line)) continue;
    if (schedules.size && effectiveScheduleMode(person) === "UNTIMED") throw workbookError(`Linha ${row.line}: essa pessoa não tem controle de horário. Alterne somente as folgas.`);
    if (schedules.size && effectiveScheduleMode(person) === "MISSING") {
      if (partial) throw workbookError(`Linha ${row.line}: cadastre primeiro o horário desta pessoa, sem alterar os dias fora da planilha.`);
      // The workbook is an explicit choice of a known clock, not inferred attendance.
      person = { ...person, scheduleMode: "TIMED" };
    }
    const observations: { date: string; off: boolean }[] = [];
    let reuse: { schedule: NonNullable<ReturnType<typeof schedules.get>>; from: string; until: string } | undefined;
    const flush = () => {
      if (!reuse) return;
      const { schedule, from, until } = reuse;
      person = withManualShiftOverride(person, { catalogCode: schedule.code, shiftId: schedule.shiftId, markings: schedule.marks,
        effectiveFrom: from, effectiveUntil: until });
      reuse = undefined;
    };
    for (const date of activeDates) {
      const id = assignmentKey({ employeeId: person.id, date });
      const old = saved.get(id), marks = row.clocks.get(date), schedule = marks && schedules.get(markingKey(marks));
      if (schedule && variableWeeks.has(weekStart(date, input))) {
        flush();
        if (partial && !(person.manualShiftBaseIds ?? person.shiftIds).includes(schedule.shiftId)) {
          throw workbookError(`Linha ${row.line}: use um dos horários já autorizados para essa jornada mista.`);
        }
        if (manualShiftAt(original, date) && manualShiftAt(original, date) !== schedule.shiftId) {
          throw workbookError(`Linha ${row.line}: ${label(date)} já tem um horário escolhido manualmente.`);
        }
        const option = manualCatalogShift({ catalogCode: schedule.code, shiftId: schedule.shiftId, markings: schedule.marks, effectiveFrom: date, effectiveUntil: date });
        if (!input.shifts.some(shift => shift.id === option.id)) additionalShifts.set(option.id, option);
        const allowed = [...new Set([...person.shiftIds, schedule.shiftId])];
        person = { ...person, shiftIds: allowed, manualShiftBaseIds: person.manualShiftBaseIds ? [...new Set([...person.manualShiftBaseIds, schedule.shiftId])] : undefined };
      } else if (schedule && (manualShiftAt(original, date) !== schedule.shiftId || old?.kind === "WORK" && old.shiftId !== schedule.shiftId)) {
        if (reuse?.schedule !== schedule || addDays(reuse.until, 1) !== date) flush();
        if (!reuse) reuse = { schedule, from: date, until: date };
        else reuse.until = date;
      } else flush();
      if (old?.kind === "ABSENCE" || old?.kind === "HOLIDAY" || closed.has(date) || row.held.has(date)) {
        if (row.rests.has(date) && old?.kind !== "OFF") stats.preserved++;
        continue;
      }
      const off = row.rests.has(date);
      if (activeWeeks.has(date) && !holidays.has(date) && (off || schedule || old?.kind)) {
        observations.push({ date, off: off || !schedule && old?.kind === "OFF" });
      }
      // Cells without an explicit rest or a proposed clock never create attendance.
      if (!off && !schedule) continue;
      const kind = off ? "OFF" : "WORK";
      const shiftId = kind === "WORK" ? schedule?.shiftId ?? old?.shiftId : undefined;
      if (old?.kind === kind && old.shiftId === shiftId) continue;
      if (old?.locked) throw workbookError(`Linha ${row.line}: ${label(date)} está bloqueado e não pode ser alterado pela planilha.`);
      if (off && holidays.has(date)) throw workbookError(`Linha ${row.line}: ${label(date)} é feriado; mantenha a marcação que já está no rascunho.`);
      if (!off && kind === "WORK" && !shiftId) throw workbookError(`Linha ${row.line}: falta um horário para ${label(date)}.`);
      if (off !== (old?.kind === "OFF")) stats.restChanges++;
      if (kind === "WORK" && shiftId !== old?.shiftId) stats.clockChanges++;
      saved.set(id, { employeeId: person.id, date, kind, ...(shiftId ? { shiftId } : {}), locked: false });
    }
    flush();
    const fixed = partial ? person.fixedOffDays : observedFixedRest(person, observations);
    if (JSON.stringify(fixed) !== JSON.stringify(person.fixedOffDays)) {
      stats.fixed.push({ registration: person.registration, days: fixed.map(day => weekdays[day]) });
      person = { ...person, fixedOffDays: fixed, offMode: dayMode(fixed.length), preferredOffDays: person.preferredOffDays.filter(day => !fixed.includes(day)) };
    }
    employees.set(row.registration, person);
    stats.people++;
  }
  if (excessiveBlocks.size) {
    const lines = [...excessiveBlocks], listed = lines.slice(0, 10).join(", ");
    throw workbookError(lines.length === 1
      ? `Linha ${listed}: cada período pode ter no máximo 04:30 de trabalho. Corrija o “Horário proposto”.`
      : `Há ${lines.length} linhas com mais de 04:30 no mesmo período: ${listed}${lines.length > 10 ? ` e mais ${lines.length - 10}` : ""}. Corrija o “Horário proposto” conforme a jornada do rascunho.`);
  }
  const next = materializeManualShiftOverrides({ ...input, shifts: [...input.shifts, ...additionalShifts.values()], employees: input.employees.map(person => employees.get(person.registration) ?? person),
    assignments: [...saved.values()], needsRegeneration: false, coverageBasis: undefined });
  return { input: { ...next, generationBasis: generationScenarioBasis(next) }, stats, missing: [...missing.values()] };
}

export function workbookClockKeys(rows: WorkbookRow[]) {
  const unique = new Map<string, TurnoClockMarks>();
  for (const row of rows) for (const marks of row.clocks.values()) unique.set(markingKey(marks), marks);
  return unique;
}

export function bindWorkbookCatalog(input: EscalaInput, codes: ReadonlyMap<string, number>): EscalaInput {
  const next = { ...input, employees: input.employees.map(person => ({ ...person, manualShiftOverrides: person.manualShiftOverrides?.map(choice => {
    const code = codes.get(markingKey(choice.markings));
    if (code === undefined || code === choice.catalogCode) return choice;
    return { ...choice, catalogCode: code };
  }) })) };
  return { ...next, generationBasis: generationScenarioBasis(next) };
}
