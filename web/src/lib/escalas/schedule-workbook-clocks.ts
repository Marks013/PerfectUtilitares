import { readSheet } from "read-excel-file/node";
import { weekStart } from "./dates";
import { scheduleWorksheetLayout } from "./schedule-workbook-columns";
import { WORKBOOK_PAID_BREAK_MARKER } from "./schedule-workbook-contracts";
import { rowError, workbookError } from "./schedule-workbook-errors";
import type { TurnoClockMarks } from "./shift-catalog/contracts";
import { markingKey, readTurnoClockMarks } from "./shift-catalog/domain";
import type { EscalaInput } from "./types";

const label = (date: string) => date.split("-").reverse().join("/");
const text = (value: unknown) => String(value ?? "").trim();
const normalize = (value: unknown) => text(value).normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();

function parseMarks(value: string): TurnoClockMarks | null {
  const schedule = value.split(" — ")[0].trim().replace(/^T\d+\s+/, "");
  const pattern = /^(\d{2}[:-]\d{2})\s*[-–]\s*(\d{2}[:-]\d{2})(?:\s*\/\s*(\d{2}[:-]\d{2})\s*[-–]\s*(\d{2}[:-]\d{2}))?$/;
  const match = pattern.exec(schedule);
  // In an explicit period, 13-00 can only denote 13:00. Bounds and order are still validated.
  return match ? readTurnoClockMarks([match[1], match[2], match[3] ?? "00:00", match[4] ?? "00:00"].map(mark => mark.replace("-", ":")).join(" "))
    : readTurnoClockMarks(schedule);
}

function clockRanges(value: string, dates: string[], line: number, marks?: TurnoClockMarks) {
  const allowed = new Set(dates);
  return value.split(/;\s*/).map(range => {
    const match = /^(\d{2}\/\d{2}\/\d{4})(?:\s+a\s+(\d{2}\/\d{2}\/\d{4}))?$/.exec(range.trim());
    const from = match?.[1].split("/").reverse().join("-"), until = match?.[2]?.split("/").reverse().join("-") ?? from;
    if (!from || !until || from > until || !allowed.has(from) || !allowed.has(until)) {
      throw rowError(line, "Confira as datas desse horário. O início e o fim devem ser datas válidas dentro do período do rascunho.", marks);
    }
    return dates.filter(date => date >= from && date <= until);
  });
}

/** Pairs clock values with explicit dates of a mixed schedule, never with Txx cells. */
export async function clockValues(value: string, dates: string[], line: number, workDates: ReadonlySet<string>, readWeekly: () => Promise<Map<string, TurnoClockMarks> | undefined>) {
  const appliedRanges = (entry: string) => / — Aplicado: (.+?)(?: \(escolha manual\))?$/.exec(entry)?.[1];
  const clocks = new Map<string, TurnoClockMarks>();
  const paidBreakDates = new Set<string>();
  const simple = parseMarks(value);
  if (simple) {
    if (value.includes(" — Aplicado:")) clockRanges(appliedRanges(value) ?? "", dates, line, simple);
    return { clocks: new Map(dates.map(date => [date, simple])), paidBreakDates };
  }
  if (!value || /^(?:(?:ENC|NP|AF|FV)(?:\s+—\s+.+)?|Sem trabalho com horário(?: neste período)?)$/i.test(value)) return { clocks, paidBreakDates };
  if (!value.startsWith("Varia no mês: ")) throw rowError(line, "Corrija o “Horário proposto”. Informe entrada e saída em ordem, no formato HH:MM, e repita o par se houver intervalo.");
  const variants = value.slice("Varia no mês: ".length).split(/\s+\|\s+(?=T\d+\s)/).map(variant => {
    const paidBreak = variant.includes(WORKBOOK_PAID_BREAK_MARKER);
    const ranges = appliedRanges(variant);
    return { ranges, paidBreak, marks: paidBreak ? null : parseMarks(variant) };
  });
  // The hours report can omit registered reduced variants. Only a complete
  // weekly map can replace dates in a legacy file without explicit ranges.
  if (variants.every(({ ranges, marks }) => !ranges && marks)) {
    const weekly = await readWeekly();
    const allowed = new Set(variants.flatMap(({ marks }) => marks ? [markingKey(marks)] : []));
    const found = new Set(weekly && [...weekly.values()].map(markingKey));
    if (weekly?.size && allowed.size === variants.length && found.size === allowed.size
      && [...found].every(key => allowed.has(key)) && [...workDates].every(date => weekly.has(date))) {
      return { clocks: weekly, paidBreakDates };
    }
  }
  for (const { ranges, paidBreak, marks } of variants) {
    if ((!marks && !paidBreak) || !ranges) throw rowError(line, "Há mais de um horário sem indicação clara de datas. Indique um horário ou use a escala com as datas de cada horário.", marks ?? undefined);
    for (const applied of clockRanges(ranges, dates, line, marks ?? undefined)) {
      if (applied.some(date => clocks.has(date) || paidBreakDates.has(date))) {
        throw rowError(line, "Confira as datas desse horário. Use datas do rascunho e informe um único horário por dia.", marks ?? undefined);
      }
      for (const date of applied) {
        if (paidBreak) paidBreakDates.add(date);
        else if (marks) clocks.set(date, marks);
      }
    }
  }
  return { clocks, paidBreakDates };
}

export async function readWeeklyApplications(bytes: Buffer, input: EscalaInput, dates: string[]) {
  let hours: unknown[][];
  try { hours = await readSheet(bytes, "Horarios"); }
  catch { return; }
  const application = hours[3]?.findIndex(cell => normalize(cell) === "aplicacao nas semanas");
  if (application === undefined || application < 0) return;
  const layout = scheduleWorksheetLayout(bytes, "Horarios");
  if (layout.formulas.get(4)?.has(application)) throw workbookError("Na aba Horarios, cole os títulos como valores, sem fórmulas.");
  const byPerson = new Map<string, { row: unknown[]; line: number }[]>();
  for (const [index, row] of hours.slice(4).entries()) {
    if (layout.hiddenRows.has(index + 5)) continue;
    const registration = text(row[1]);
    if (!registration) continue;
    const entries = byPerson.get(registration) ?? [];
    entries.push({ row, line: index + 5 });
    byPerson.set(registration, entries);
  }
  // A planilha legada só complementa as linhas que precisam resolver datas de horários variáveis.
  return (registration: string) => {
    const clockMap = new Map<string, TurnoClockMarks>();
    for (const { row, line } of byPerson.get(registration) ?? []) {
      const marks = parseMarks(text(row[5]));
      if (!marks) continue;
      for (const entry of text(row[application]).split("\n")) {
        const parsed = /^(\d{2}\/\d{2})[–-]\d{2}\/\d{2}: \d+ dias? · (.+)$/.exec(entry);
        if (!parsed) continue;
        const days = parsed[2].split(/,\s*/).map(part => /\s(\d{2})$/.exec(part)?.[1]);
        for (const date of dates.filter(date => label(weekStart(date, input)).slice(0, 5) === parsed[1] && days.includes(date.slice(8)))) {
          if (typeof row[1] !== "string") throw workbookError(`Na aba Horarios, linha ${line}, preencha a matrícula como texto, com todos os zeros do cadastro.`);
          if ([1, 5, application].some(column => layout.formulas.get(line)?.has(column))) {
            throw workbookError(`Na aba Horarios, linha ${line}, cole a matrícula, o horário e as datas como valores, sem fórmulas.`);
          }
          const old = clockMap.get(date);
          if (old && markingKey(old) !== markingKey(marks)) throw workbookError(`A aba Horarios informa dois horários para ${label(date)}. Confira a linha ${line} e as outras linhas da mesma pessoa.`);
          clockMap.set(date, marks);
        }
      }
    }
    return clockMap;
  };
}
