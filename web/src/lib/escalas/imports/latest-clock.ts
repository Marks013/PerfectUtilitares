import { dayOfWeek } from "../dates";

export type ClockDay = { date: string; shiftId?: string; schedule: string; restCode?: string };
export type LatestClock = { schedule: string; since: string; shiftId: string };

/**
 * Último horário de quem teve mais de um no período, e o dia em que passou a valer. `days` vem em ordem de data.
 * Horário próprio de sábado ou domingo e as semanas 42h de 8h/9h são rotina, não alteração.
 */
export function latestClockChange(days: readonly ClockDay[]): LatestClock | undefined {
  const work = days.filter((day): day is ClockDay & { shiftId: string } => Boolean(day.shiftId));
  if (work.some(day => day.restCode === "T8h" || day.restCode === "T9h")) return;
  const weekdays = work.filter(day => dayOfWeek(day.date) < 5);
  const considered = weekdays.length ? weekdays : work;
  const last = considered.at(-1);
  if (!last) return;
  const previous = considered.map(day => day.schedule === last.schedule).lastIndexOf(false);
  return previous < 0 ? undefined : { schedule: last.schedule, since: considered[previous + 1].date, shiftId: last.shiftId };
}

const changeDay = (since: string) => `${since.slice(8)}/${since.slice(5, 7)}`;
/** Segunda linha de uma célula que já traz o horário. */
export const lastChangeLine = (since: string) => `Última alteração dia ${changeDay(since)}`;
export const latestClockLabel = (clock: Pick<LatestClock, "schedule" | "since">) => `${clock.schedule} · última alteração dia ${changeDay(clock.since)}`;

type ClockPerson = { cells: readonly ClockDay[]; latestReference?: LatestClock };
export const latestClockOf = (person: ClockPerson) => latestClockChange(person.cells) ?? person.latestReference;

/** Sábado com marcação própria desde a mudança: continua valendo junto do horário atual da semana. */
export function saturdayClockAfterChange(person: ClockPerson) {
  const latest = latestClockOf(person);
  const saturday = latest && person.cells.filter(day => day.shiftId && day.date >= latest.since && dayOfWeek(day.date) === 5).at(-1);
  return saturday && saturday.schedule !== latest.schedule ? saturday : undefined;
}

// No relatório de período o turno vem prefixado pelo mês; o último prefixo é o mais recente.
const variantOf = <V extends { shiftId: string }>(variants: readonly V[], shiftId: string | undefined) =>
  variants.filter(item => item.shiftId === shiftId || item.shiftId.endsWith(`:${shiftId}`)).at(-1);

/** As linhas do horário atual de quem mudou de horário (semana e, se diferente, sábado); vazio para quem tem um só. */
export function latestVariants<V extends { shiftId: string; schedule: string; dates: string[] }>(person: ClockPerson & { proposedVariants: readonly V[] }) {
  const latest = latestClockOf(person);
  const variant = latest && variantOf(person.proposedVariants, latest.shiftId);
  if (!variant) return [];
  const rows = [{ ...variant, schedule: latest.schedule, changedOn: latest.since as string | undefined }];
  const saturday = saturdayClockAfterChange(person);
  const own = saturday && variantOf(person.proposedVariants, saturday.shiftId);
  if (own) rows.push({ ...own, schedule: saturday.schedule, dates: own.dates.filter(date => date >= latest.since), changedOn: undefined });
  return rows;
}
