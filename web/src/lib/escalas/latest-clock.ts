import { dayOfWeek } from "./dates";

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

/** A linha do horário atual de quem mudou de horário; undefined para quem tem um só. */
export function latestVariant<V extends { shiftId: string; schedule: string }>(person: ClockPerson & { proposedVariants: readonly V[] }) {
  const latest = latestClockOf(person);
  // No relatório de período o turno vem prefixado pelo mês; o último prefixo é o mais recente.
  const variant = latest && person.proposedVariants.filter(item => item.shiftId === latest.shiftId || item.shiftId.endsWith(`:${latest.shiftId}`)).at(-1);
  return variant && { ...variant, schedule: latest.schedule, changedOn: latest.since };
}
