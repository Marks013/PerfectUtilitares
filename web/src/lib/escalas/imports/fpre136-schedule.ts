import type { EscalaEmployee, EscalaInput } from "../types";

type Classification = {
  mode: "TIMED" | "MISSING" | "UNTIMED";
  weekday: string;
  saturday: string;
  paidPeriods: string[];
  warnings: string[];
};
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const zero = "00:00";

function reference(raw: unknown[], label: string) {
  const values = raw.map(value => String(value ?? "").trim());
  if (values.length !== 4 || values.some(value => !clock.test(value)))
    throw new Error(`Horário ${label} inválido. Confira as entradas e saídas na origem (exemplo: 08:00).`);
  return { values, text: `${values[0]}-${values[1]} / ${values[2]}-${values[3]}` };
}

/** Only the confirmed FPRE136 source gives four zero fields the operational meaning UNTIMED. */
export function classifyFpre136Schedule(source: { report: "FPRE136"; weekday: unknown[]; saturday: unknown[] }): Classification {
  const weekday = reference(source.weekday, "dos dias úteis"),
    saturday = reference(source.saturday, "de sábado");
  const warnings: string[] = [];
  if (weekday.values.every(value => value === zero)) {
    if (saturday.values.some(value => value !== zero))
      warnings.push("O arquivo só informa horários no sábado. Nenhum turno foi criado; confira se os demais dias estão corretos.");
    return { mode: "UNTIMED", weekday: weekday.text, saturday: saturday.text, paidPeriods: [], warnings };
  }
  const periods = [
    [weekday.values[0], weekday.values[1]],
    [weekday.values[2], weekday.values[3]],
  ].filter(([start, end]) => start !== zero || end !== zero);
  let previousEnd = "";
  for (const [start, end] of periods) {
    if (end <= start || start < previousEnd) {
      warnings.push(
        "Marcação incompleta ou fora de ordem. A pessoa pode entrar no planejamento de folgas; confira entradas e saídas antes de calcular as horas.",
      );
      return { mode: "MISSING", weekday: weekday.text, saturday: saturday.text, paidPeriods: [], warnings };
    }
    previousEnd = end;
  }
  return { mode: "TIMED", weekday: weekday.text, saturday: saturday.text, paidPeriods: periods.map(([start, end]) => `${start}-${end}`), warnings };
}

/** Interpret legacy zero clocks at consumption time; never migrate saved employees or infer from role. */
export function effectiveScheduleMode(person: Pick<EscalaEmployee, "scheduleMode" | "sourceSchedule">): EscalaEmployee["scheduleMode"] {
  if (person.scheduleMode === "TIMED" || person.scheduleMode === "UNTIMED" || person.sourceSchedule?.report !== "FPRE136") return person.scheduleMode;
  const match = /^(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})\s*\/\s*(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})$/.exec(person.sourceSchedule.weekday.trim());
  if (!match) return person.scheduleMode;
  try {
    return classifyFpre136Schedule({ report: "FPRE136", weekday: match.slice(1), saturday: [zero, zero, zero, zero] }).mode === "UNTIMED"
      ? "UNTIMED"
      : person.scheduleMode;
  } catch {
    return person.scheduleMode;
  }
}

/** Principal weekday duration only; a shorter Saturday never defines a reduced weekday. */
export function fpre136WeekdayMinutes(weekday: string): number | null {
  const parts = weekday.split(/\s*\/\s*/);
  if (!parts.length || parts.length > 2) return null;
  const values: string[] = [];
  for (const part of parts) {
    const match = /^(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})$/.exec(part.trim());
    if (!match) return null;
    values.push(match[1], match[2]);
  }
  while (values.length < 4) values.push(zero);
  try {
    const classified = classifyFpre136Schedule({ report: "FPRE136", weekday: values, saturday: [zero, zero, zero, zero] });
    if (classified.mode !== "TIMED") return null;
    const minute = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    return classified.paidPeriods.reduce((total, period) => {
      const [start, end] = period.split("-");
      return total + minute(end) - minute(start);
    }, 0);
  } catch {
    return null;
  }
}

/** Five weekdays plus the Saturday recorded by the report. Blank Saturday is unknown. */
export function fpre136WeeklyMinutes(source: Pick<NonNullable<EscalaEmployee["sourceSchedule"]>, "weekday" | "saturday">): number | null {
  const weekday = fpre136WeekdayMinutes(source.weekday);
  if (weekday === null) return null;
  const parts = source.saturday.trim().split(/\s*\/\s*/);
  const zeroSaturday = parts.length <= 2 && parts.every(part => /^00:00\s*-\s*00:00$/.test(part));
  const saturday = zeroSaturday ? 0 : fpre136WeekdayMinutes(source.saturday);
  return saturday === null ? null : weekday * 5 + saturday;
}

/** Preserve the documented five-day 40h week without guessing from an 8h weekday alone. */
export function hasFpre136FortyHourWeek(
  person: Pick<EscalaEmployee, "scheduleMode" | "sourceSchedule" | "weeklyHours" | "weeklyHoursMode" | "journey">,
): boolean {
  const source = person.sourceSchedule;
  return (
    (!person.journey || person.journey === "40H") &&
    source?.report === "FPRE136" &&
    person.scheduleMode !== "MISSING" &&
    person.scheduleMode !== "UNTIMED" &&
    (person.weeklyHoursMode !== "INDIVIDUAL" || person.weeklyHours === 40) &&
    fpre136WeekdayMinutes(source.weekday) === 480 &&
    fpre136WeeklyMinutes(source) === 2400
  );
}

export function withFpre136FortyHourWeek(person: EscalaEmployee): EscalaEmployee {
  if (person.weeklyHoursMode === "INDIVIDUAL" || !hasFpre136FortyHourWeek(person)) return person;
  return person.weeklyHours === 40 && person.weeklyHoursMode === "BRANCH" ? person : { ...person, weeklyHours: 40, weeklyHoursMode: "BRANCH" };
}

export function withEffectiveFpre136Reference(person: EscalaEmployee): EscalaEmployee {
  const scheduleMode = effectiveScheduleMode(person);
  return withFpre136FortyHourWeek(scheduleMode === person.scheduleMode ? person : { ...person, scheduleMode });
}

export function materializeFpre136References(input: EscalaInput): EscalaInput {
  const employees = input.employees.map(withEffectiveFpre136Reference);
  return employees.some((person, index) => person !== input.employees[index]) ? { ...input, employees } : input;
}
