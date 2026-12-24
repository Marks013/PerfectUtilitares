import { FeriasError } from "./errors";

export const FERIAS_CALENDAR_VERSION = "umuarama-2026-recorrente-v2";

// Feriados nacionais e municipais recorrentes conforme o calendário de Umuarama.
// https://www.umuarama.pr.gov.br/public/umuarama
// https://www.planalto.gov.br/ccivil_03/leis/2002/l10607.htm
const FIXED_HOLIDAYS = new Set(["01-01", "04-21", "05-01", "06-26", "08-15", "09-07", "10-04", "10-12", "11-02", "11-15", "11-20", "12-25"]);

const DAY_MS = 86_400_000;

export class FeriasCalendarError extends FeriasError {
  constructor(message: string) {
    super("FERIAS_CALENDAR_INVALID", message);
    this.name = "FeriasCalendarError";
  }
}

function parseDate(value: string): Date {
  if (typeof value !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) {
    throw new FeriasCalendarError("Informe uma data válida no formato AAAA-MM-DD.");
  }
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.toISOString().slice(0, 10) !== value) {
    throw new FeriasCalendarError("O período contém uma data inexistente.");
  }
  return date;
}

// Computus gregoriano. A lei municipal 2.046/1997 inclui Sexta-feira Santa e Corpus Christi.
function easterTime(year: number): number {
  const cycle = year % 19;
  const century = Math.floor(year / 100);
  const centuryYear = year % 100;
  const leapCenturies = Math.floor(century / 4);
  const lunarCorrection = Math.floor((century - Math.floor((century + 8) / 25) + 1) / 3);
  const fullMoon = (19 * cycle + century - leapCenturies - lunarCorrection + 15) % 30;
  const weekday = (32 + 2 * (century % 4) + 2 * Math.floor(centuryYear / 4) - fullMoon - (centuryYear % 4)) % 7;
  const correction = Math.floor((cycle + 11 * fullMoon + 22 * weekday) / 451);
  const days = fullMoon + weekday - 7 * correction + 114;
  return Date.UTC(year, Math.floor(days / 31) - 1, (days % 31) + 1);
}

function businessDay(date: Date, easter: number): boolean {
  return (
    date.getUTCDay() !== 0 &&
    date.getUTCDay() !== 6 &&
    !FIXED_HOLIDAYS.has(date.toISOString().slice(5, 10)) &&
    date.getTime() !== easter - 2 * DAY_MS &&
    date.getTime() !== easter + 60 * DAY_MS
  );
}

export function vacationHighlight(start: string, end: string): { days: number; highlight: boolean; nonBusinessStart: boolean } {
  const first = parseDate(start);
  const last = parseDate(end);
  const days = (last.getTime() - first.getTime()) / DAY_MS + 1;
  if (days < 1) {
    throw new FeriasCalendarError("A data final está antes da data inicial. Confira o período digitado.");
  }
  if (days > 30) {
    throw new FeriasCalendarError("O período ultrapassa 30 dias e parece conter erro de digitação. Confira as datas de início e fim.");
  }
  if (first.getUTCFullYear() < 2026) {
    throw new FeriasCalendarError("O calendário de feriados está disponível para períodos iniciados a partir de 2026.");
  }
  const easter = easterTime(first.getUTCFullYear());
  let businessDays = 0;
  const secondBusinessDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1));
  for (let offset = 0; offset < 31; offset += 1) {
    if (businessDay(secondBusinessDay, easter)) businessDays += 1;
    if (businessDays === 2) break;
    secondBusinessDay.setUTCDate(secondBusinessDay.getUTCDate() + 1);
  }
  return {
    days,
    highlight: days < 30 || first.getTime() >= secondBusinessDay.getTime(),
    nonBusinessStart: !businessDay(first, easter),
  };
}
