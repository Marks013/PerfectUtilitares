import { escalaDuration, operationalDates } from "@/lib/escalas/dates";
import { payrollJourneyLabel } from "@/lib/escalas/hours/journey";
import { holidayRestDates } from "@/lib/escalas/holidays/holiday-rest";
import { canStartShiftOnClosedSunday } from "@/lib/escalas/roster/manual-roster-edit";
import type { RestOnlyClockContext } from "@/lib/escalas/rest/rest-only-clock-error";
import {
  clockMinutes,
  fitsTurnoWorkBlockLimit,
  readTurnoClockMarks,
  TURNO_WORK_BLOCK_LIMIT_CLOCK,
  turnoClockMealIssue,
  turnoClockWorkMinutes,
  type TurnoMealContext,
} from "@/lib/escalas/shift-catalog/domain";
import type { TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";

export type MissingClockPerson = {
  employeeId: string;
  registration: string;
  name: string;
  requiredMinutes: number[];
  availableMinutes: number[];
  /** Weekly load on the payroll report, when the person came from it. */
  payrollLoad?: string;
  /** The typed clock only applies from this day on. */
  from?: string;
};

/** People that still need a clock of the required length, resolved against the draft that is open now. */
export function missingClockPeople(clock: RestOnlyClockContext, input: Pick<EscalaInput, "employees">): MissingClockPerson[] {
  const byId = new Map(input.employees.map(person => [person.id, person]));
  const byRegistration = new Map<string, EscalaEmployee[]>();
  for (const person of input.employees) byRegistration.set(person.registration, [...(byRegistration.get(person.registration) ?? []), person]);
  const listed = [
    {
      employeeId: clock.employeeId,
      registration: clock.registration,
      requiredMinutes: clock.requiredMinutes,
      availableMinutes: clock.availableMinutes,
      from: clock.from,
    },
    ...(clock.others ?? []),
  ];
  const seen = new Set<string>();
  return listed.flatMap(item => {
    const matches = byRegistration.get(item.registration) ?? [];
    const person = item.employeeId ? byId.get(item.employeeId) : matches.length === 1 ? matches[0] : undefined;
    if (!person || seen.has(person.id)) return [];
    seen.add(person.id);
    return [
      {
        employeeId: person.id,
        registration: person.registration,
        name: person.name,
        requiredMinutes: item.requiredMinutes,
        availableMinutes: item.availableMinutes,
        payrollLoad: payrollJourneyLabel(person),
        from: item.from,
      },
    ];
  });
}

export type TypedClockResult = { ok: true; markings: TurnoClockMarks } | { ok: false; message: string };

/**
 * Four typed marks: entry, leaving for the break, return and final exit. A continuous journey leaves the last two blank.
 * Everything that can be decided without the server is decided here, so a wrong clock never reaches the catalog.
 */
export function checkTypedClock(values: readonly string[], requiredMinutes: readonly number[], meal: TurnoMealContext = {}): TypedClockResult {
  const [entry = "", breakStart = "", breakEnd = "", exit = ""] = values.map(value => value.trim());
  if (!entry || !breakStart) return { ok: false, message: "Informe a entrada e a saída da primeira parte do dia." };
  if (Boolean(breakEnd) !== Boolean(exit))
    return { ok: false, message: "Informe o retorno e a saída final juntos, ou deixe os dois em branco para uma jornada sem intervalo." };
  const marks = [entry, breakStart, breakEnd || "00:00", exit || "00:00"];
  if (marks.some(mark => clockMinutes(mark) === null)) return { ok: false, message: "Use horas válidas no formato HH:MM." };
  const markings = readTurnoClockMarks(marks.join(" "));
  if (!markings) return { ok: false, message: "As marcações precisam estar em ordem crescente, sem sobreposição." };
  const [before, after] = turnoClockWorkMinutes(markings);
  const paid = before + after;
  if (!requiredMinutes.includes(paid)) {
    return {
      ok: false,
      message: `Este horário soma ${escalaDuration(paid)} por dia. A jornada desta pessoa exige ${[...requiredMinutes]
        .sort((a, b) => a - b)
        .map(escalaDuration)
        .join(" ou ")}.`,
    };
  }
  if (!fitsTurnoWorkBlockLimit(markings)) {
    return { ok: false, message: `Há um período de trabalho acima de ${TURNO_WORK_BLOCK_LIMIT_CLOCK}. Divida-o com um intervalo.` };
  }
  const mealIssue = turnoClockMealIssue(markings, meal);
  return mealIssue ? { ok: false, message: mealIssue } : { ok: true, markings };
}

/** Same first date the “Alterar horário” panel offers: not a holiday and not a closed day, unless a closed Sunday rest is already in the grid. */
export function clockStartDate(
  input: EscalaInput,
  employee: Pick<EscalaEmployee, "id" | "activeFrom" | "activeUntil">,
  from = input.startDate,
): string | undefined {
  const holidays = holidayRestDates(input);
  const closed = new Set(input.policy.closedDates);
  const active = operationalDates(input).filter(
    date => date >= from && (!employee.activeFrom || date >= employee.activeFrom) && (!employee.activeUntil || date <= employee.activeUntil),
  );
  const last = active.at(-1);
  return active.find(
    date => !holidays.has(date) && (!closed.has(date) || Boolean(last && date < last && canStartShiftOnClosedSunday(input, employee.id, date, holidays))),
  );
}

/** Which list stays on screen: the current problem, or the one already being filled in when nothing took its place. */
export function visibleMissingClock(current: RestOnlyClockContext | undefined, kept: RestOnlyClockContext | null, superseded: boolean) {
  return current ?? (superseded ? null : kept);
}
