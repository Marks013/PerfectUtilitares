import type { EscalaEmployee, WeeklyHours } from "../types";
import { fpre136WeekdayMinutes, fpre136WeeklyMinutes, hasFpre136FortyHourWeek } from "../imports/fpre136-schedule";
import { shortFpre136Minutes } from "../roster/eligibility";
import { escalaDuration } from "../dates";

/** Jornadas parciais escolhidas no cadastro. Sem escolha, vale a jornada padrão: 42h (8h24) e, pela lei, 40h (8h) a partir de 16/12/2027. */
export const escalaJourneys = ["40H", "35H", "24H"] as const;
export type EscalaJourney = (typeof escalaJourneys)[number];
export type EscalaJourneyChoice = EscalaJourney | "42H";

export const journeyDailyMinutes: Record<EscalaJourney, number> = { "40H": 480, "35H": 350, "24H": 240 };

export const journeyOptions: readonly { value: EscalaJourneyChoice; label: string }[] = [
  { value: "42H", label: "Padrão · 42h (08:24); 40h (08:00) a partir de 16/12/2027" },
  { value: "40H", label: "Parcial 40 horas · 08:00 por dia" },
  { value: "35H", label: "Parcial 35 horas · 05:50 por dia" },
  { value: "24H", label: "Parcial 24 horas · 04:00 por dia" },
];

/** Applies the registry choice. Leaving a 40h choice gives the branch load back. */
export function applyJourney<T extends Pick<EscalaEmployee, "journey" | "weeklyHours" | "weeklyHoursMode" | "simulationDailyMinutes">>(
  person: T,
  choice: EscalaJourneyChoice,
  branchHours: WeeklyHours,
): T {
  const journey = choice === "42H" ? undefined : choice;
  if (journey === person.journey) return person;
  const next: T = { ...person };
  delete next.journey;
  delete next.simulationDailyMinutes;
  if (journey) next.journey = journey;
  if (journey === "40H") Object.assign(next, { weeklyHours: 40, weeklyHoursMode: "INDIVIDUAL" });
  else if (person.journey === "40H") Object.assign(next, { weeklyHours: branchHours, weeklyHoursMode: "BRANCH" });
  return next;
}

/** Weekly load written on the payroll report, only to identify the journey. A weekday of 8h24 is the 42h one. */
export function payrollJourneyLabel(person: Pick<EscalaEmployee, "sourceSchedule">): string | undefined {
  const source = person.sourceSchedule;
  if (source?.report !== "FPRE136") return undefined;
  const minutes = fpre136WeekdayMinutes(source.weekday) === 504 ? 42 * 60 : fpre136WeeklyMinutes(source);
  if (!minutes) return undefined;
  return minutes % 60 ? `${escalaDuration(minutes)} por semana na folha` : `${minutes / 60}h por semana na folha`;
}

/** How the person's week reads on screen: the registry choice, a partial payroll journey, or the reference load. */
export function weeklyLoadText(person: EscalaEmployee): string {
  const chosen = journeyOptions.find(option => option.value === person.journey);
  if (chosen) return chosen.label;
  const payroll = shortFpre136Minutes(person) !== undefined ? payrollJourneyLabel(person) : undefined;
  return payroll ? `Parcial · ${payroll}` : `${hasFpre136FortyHourWeek(person) ? 40 : person.weeklyHours}h`;
}
