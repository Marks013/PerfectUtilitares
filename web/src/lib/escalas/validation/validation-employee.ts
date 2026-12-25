import { assignmentKey } from "../roster/assignment-key";
import { checkConsecutiveBoundary } from "./consecutive-boundary";
import { cutWeekRestProblem } from "./cut-week-rest";
import { isSaturdayClockDay } from "../rest/saturday-clock";
import { addDays, dateRange, dayOfWeek, escalaDuration, planningWeekDates } from "../dates";
import { regularRestQuality } from "../rest/rest-spacing";
import { ignoresHolidayRestApproval } from "../holidays/holiday-rest-approval";
import { usesFixedWeekendProfile } from "../rest/rest-configuration";
import { closedHolidayDates, isPlanningClosedHoliday, operationalClosedHolidayDates, preservesLegacyClosedSundayRest } from "../calendar/calendar";
import type { EscalaAssignment, EscalaEmployee, EscalaEmployeeSummary, EscalaInput, EscalaIssue } from "../types";
import { interveningOffs, type WorkJourney } from "./validation-time";
import {
  canUseSingleRestDecemberWeek,
  decemberWorkbookRotationStart,
  effectiveSundayLimit,
  effectiveWeeklyMinutes,
  effectiveWorkDayLimit,
  isLegacyWorkbookDate,
  isMixed42LongShift,
  SUNDAY_RULE_START,
  usesMixed42Week,
} from "./labor-rules";
import { isMonthlyPlanningPeriod, isDecember2026Cutover, planningWeekEnd, planningWeekStart } from "../calendar/planning-calendar";

import { manualAssignmentIssues, manualShiftAt } from "../shift-catalog/manual-override";
import type { RestProtection } from "./rest-protection";
function isActive(person: EscalaEmployee, day: string): boolean {
  return day >= person.activeFrom && (!person.activeUntil || day <= person.activeUntil);
}

type EmployeeValidationContext = {
  current: readonly EscalaAssignment[];
  journeys: readonly WorkJourney[];
  reservations: readonly EscalaAssignment[];
  days: readonly string[];
  visible: ReadonlySet<string>;
  weekByDate: ReadonlyMap<string, string>;
  enforceRestSpacing?: boolean;
  enforceCutWeek?: boolean; // fora da leitura de escalas já publicadas
  enforceSaturdayRest?: boolean;
  acceptLegacyWorkbookSundays?: boolean;
  allowMissingDays?: boolean;
  restProtection?: RestProtection;
};

/** Explains the weekly total by the days that build it, so the person can see which clock to change. */
function weeklyMinutesMessage(days: number[], total: number, target: number) {
  const groups = new Map<number, number>();
  for (const minutes of days) groups.set(minutes, (groups.get(minutes) ?? 0) + 1);
  const parts = [...groups].sort(([a], [b]) => b - a).map(([minutes, count]) => `${count} ${count === 1 ? "dia" : "dias"} de ${escalaDuration(minutes)}`);
  const breakdown = parts.length ? ` (${parts.join(" e ")})` : "";
  const gap = `${total < target ? "Faltam" : "Sobram"} ${escalaDuration(Math.abs(target - total))}.`;
  const perDay =
    groups.size === 1 && target % days.length === 0
      ? ` Para ${escalaDuration(target)} em ${days.length} dias, cada dia precisa ter ${escalaDuration(target / days.length)}.`
      : "";
  return `A semana soma ${escalaDuration(total)} de trabalho${breakdown}. A carga semanal cadastrada é ${escalaDuration(target)}. ${gap}${perDay}`;
}
export function validateEmployee(
  input: EscalaInput,
  person: EscalaEmployee,
  {
    current,
    journeys,
    reservations,
    days,
    visible,
    weekByDate,
    enforceRestSpacing = true,
    enforceCutWeek = true,
    enforceSaturdayRest = true,
    acceptLegacyWorkbookSundays = false,
    allowMissingDays = false,
    restProtection,
  }: EmployeeValidationContext,
): { issues: EscalaIssue[]; summary: EscalaEmployeeSummary } {
  const issues: EscalaIssue[] = [];
  const formatDate = (date: string) => `${date.slice(8)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
  const issue = (
    code: string,
    message: string,
    date?: string,
    severity: EscalaIssue["severity"] = "ERROR",
    detail?: Pick<EscalaIssue, "periodStart" | "periodEnd" | "actualMinutes" | "referenceMinutes">,
  ) => issues.push({ code, message, severity, employeeId: person.id, ...(date ? { date } : {}), ...detail });
  const all = [
    ...new Map([...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? []), ...current].map(item => [item.date, item])).values(),
  ].sort((left, right) => left.date.localeCompare(right.date));
  const byDate = new Map(all.map(assignment => [assignment.date, assignment]));
  const publishedHistory = new Map((person.planningHistory ?? []).map(entry => [entry.date, entry]));
  const reservedOffDates = new Set(reservations.map(assignment => assignment.date));
  const closedHolidays = operationalClosedHolidayDates(input);
  const officialClosed = closedHolidayDates(input);
  const holidayUsesSundayRest = (date: string) =>
    dayOfWeek(date) === 6 &&
    (officialClosed.has(date) || (!closedHolidays.has(date) && isPlanningClosedHoliday(date) && (date < input.startDate || date > input.endDate)));
  const approvedHolidayRests = new Set(
    current.filter(entry => entry.kind === "HOLIDAY" && entry.holidayRestApproved && closedHolidays.has(entry.date)).map(entry => entry.date),
  );
  // This projection comes only from date-matched published decisions, not from attendance history.
  for (const entry of [...(person.planningHistory ?? []), ...(person.planningFuture ?? [])]) {
    if (
      entry.kind === "HOLIDAY" &&
      entry.holidayRestApproved &&
      (entry.date < input.startDate || entry.date > input.endDate) &&
      byDate.get(entry.date)?.kind === "HOLIDAY"
    )
      approvedHolidayRests.add(entry.date);
  }
  for (const date of approvedHolidayRests) if (ignoresHolidayRestApproval(input, date)) approvedHolidayRests.delete(date);
  const rotationStart = decemberWorkbookRotationStart(input);
  const isRegularRest = (date: string) => {
    if (rotationStart && date < rotationStart) return false;
    const kind = byDate.get(date)?.kind;
    return kind === "OFF" || (kind === "HOLIDAY" && (holidayUsesSundayRest(date) || approvedHolidayRests.has(date)));
  };
  const closedDates = new Set(input.policy.closedDates);
  const fixedWeekend = usesFixedWeekendProfile(input);
  const untimed = person.scheduleMode === "UNTIMED" || person.scheduleMode === "MISSING";
  const outsideWorkbook = (date: string) => Boolean(input.scheduleWorkbookDates && !visible.has(date));
  const streakTouchesWorkbook = (date: string, limit: number, step = 1, affectedDates = visible) => {
    if (!input.scheduleWorkbookDates || affectedDates.has(date)) return true;
    for (let offset = step; offset <= limit * step; offset += step) {
      if (affectedDates.has(addDays(date, -offset))) return true;
    }
    return false;
  };
  const minutesByWeek = new Map<string, number>();
  const importedMinutesByWeek = new Map<string, number>();
  const longByWeek = new Map<string, number>();
  let workedMinutes = 0;
  for (const journey of journeys) {
    const date = journey.assignment.date;
    const week = weekByDate.get(date);
    if (!week) continue;
    minutesByWeek.set(week, (minutesByWeek.get(week) ?? 0) + journey.minutes);
    if (input.scheduleWorkbookDates && !outsideWorkbook(date)) importedMinutesByWeek.set(week, (importedMinutesByWeek.get(week) ?? 0) + journey.minutes);
    if (usesMixed42Week(input, person, week) && isMixed42LongShift(journey.shift)) longByWeek.set(week, (longByWeek.get(week) ?? 0) + 1);
    if (!untimed && visible.has(date)) workedMinutes += journey.minutes;
  }
  const monthly = current.filter(assignment => visible.has(assignment.date));
  const allWork = [...journeys].sort((left, right) => left.start - right.start);
  const ordinaryRests = new Set(monthly.filter(entry => entry.kind === "OFF").map(entry => entry.date));
  const holidayOffDays = new Set(
    monthly.filter(entry => entry.kind === "HOLIDAY" && approvedHolidayRests.has(entry.date) && !ordinaryRests.has(entry.date)).map(entry => entry.date),
  ).size;
  const summary: EscalaEmployeeSummary = {
    employeeId: person.id,
    workedMinutes,
    workDays: monthly.filter(assignment => assignment.kind === "WORK" || assignment.kind === "DUTY").length,
    offDays: ordinaryRests.size + holidayOffDays,
    ...(holidayOffDays ? { holidayOffDays } : {}),
    maxStreak: 0,
    sundaysWorked: 0,
  };
  if (person.planningEnabled === false) {
    // In clock-only mode these are preserved historical cells, never current staffing contributions.
    if (input.generationMode !== "HOURS_ONLY" && current.some(entry => !entry.locked && entry.kind !== "ABSENCE" && entry.kind !== "HOLIDAY"))
      issue("DISABLED_ASSIGNMENT", "Há atribuições para uma pessoa fora da geração. Remova as atribuições ou inclua a pessoa na proposta.");
    return { issues, summary };
  }
  issues.push(...manualAssignmentIssues({ ...input, employees: [person], assignments: [...current] }));
  if (!person.sector || !person.role) issue("ORGANIZATION_PENDING", "Informe setor e cargo antes da publicação.", undefined, "PENDING");
  if (!fixedWeekend && !person.fixedOffDays.includes(5) && enforceSaturdayRest && (input.restRulesVersion ?? 0) >= 2)
    for (const record of current) {
      const preserved = restProtection?.saturdayRests.has(assignmentKey(record)) ?? record.locked === true;
      if (
        !preserved &&
        record.kind === "OFF" &&
        !closedDates.has(record.date) &&
        dayOfWeek(record.date) === 5 &&
        isActive(person, record.date) &&
        !outsideWorkbook(record.date)
      )
        issue(
          "SATURDAY_REST_FORBIDDEN",
          "A sugestão automática não pode criar uma folga comum de sábado. As folgas fixas ou bloqueadas já definidas são preservadas.",
          record.date,
        );
    }
  if (!fixedWeekend && enforceRestSpacing) {
    const { longWindows, boundaryTriples } = regularRestQuality(input, person, current, restProtection?.lockedDays);
    const overlapsWorkbook = (date: string) => [date, addDays(date, 1), addDays(date, 2)].some(day => !outsideWorkbook(day));
    for (const date of longWindows.filter(overlapsWorkbook)) {
      // Historical drafts stay readable/exportable; every newly generated proposal adopts this criterion.
      const end = addDays(date, 2);
      issue(
        "CONSECUTIVE_REST_LIMIT",
        `Há três folgas comuns seguidas, de ${formatDate(date)} a ${formatDate(end)}. Só uma sequência de exatamente três na virada da semana pode ser aceita.`,
        date,
        (input.restRulesVersion ?? 0) >= 1 ? "ERROR" : "WARNING",
        { periodEnd: end },
      );
    }
    for (const date of boundaryTriples.filter(overlapsWorkbook)) {
      const end = addDays(date, 2);
      issue(
        "CONSECUTIVE_REST_WEEK_BOUNDARY",
        `Há três folgas comuns seguidas, de ${formatDate(date)} a ${formatDate(end)}, divididas entre duas semanas. Este aviso não impede a aprovação ou publicação.`,
        date,
        "WARNING",
        { periodEnd: end },
      );
    }
  }
  if (!untimed && !person.shiftIds.length)
    issue(
      "EMPLOYEE_SHIFT_PENDING",
      "Nenhum horário de planejamento definido. Use a configuração em lote da filial ou mantenha este registro fora da geração.",
      undefined,
      "PENDING",
    );
  if (person.scheduleMode === "MISSING")
    issue(
      "MISSING_SCHEDULE",
      "Horário não informado: presença e folgas podem ser simuladas, mas horas, intervalos e cobertura horária não foram verificados. Informe um horário ou confirme explicitamente o modo sem controle de horário antes da publicação.",
      undefined,
      "PENDING",
    );
  if (untimed)
    issue(
      "UNTIMED_REST_UNVERIFIED",
      "Sem horário fixo: o rodízio confere dias de trabalho, folgas e domingos. Horas e intervalos entre jornadas não foram apurados nem presumidos; o cadastro não certifica enquadramento de exceção da CLT.",
      undefined,
      "WARNING",
    );
  if (
    !person.allowTwoConsecutiveSundays &&
    (!person.sex || input.endDate < SUNDAY_RULE_START) &&
    (!person.sundayRestRule || person.sundayRestRule === "UNREVIEWED") &&
    person.maxConsecutiveSundays > 1
  )
    issue(
      "SUNDAY_RULE_PENDING",
      "Dois domingos consecutivos exigem enquadramento conferido na regra geral do comércio. A regra quinzenal protetiva pode ser usada para toda a equipe.",
      undefined,
      "PENDING",
    );
  const historyStart = person.activeFrom > addDays(input.startDate, -21) ? person.activeFrom : addDays(input.startDate, -21);
  const historyEnd = addDays(input.startDate, -1);
  if (!rotationStart && historyStart <= historyEnd) {
    const required = dateRange(historyStart, historyEnd).filter(day => isActive(person, day));
    const actualDates = new Set(person.history.map(assignment => assignment.date));
    const missing = required.some(day => !actualDates.has(day));
    if (required.length && (!person.historyKnown || missing))
      issue(
        "HISTORY_UNVERIFIED",
        "Continuidade anterior não conferida: o planejamento usa somente os dias e históricos informados. Nenhuma folga anterior foi presumida. O histórico é opcional e esta publicação não certifica a transição com o período anterior.",
        input.startDate,
        "WARNING",
      );
  }
  for (const assignment of all) {
    if ((!rotationStart || assignment.date >= rotationStart) && !isActive(person, assignment.date))
      issue("OUTSIDE_EMPLOYMENT", "Atribuição fora do período de vínculo.", assignment.date);
  }
  for (const day of days) {
    if (!isActive(person, day)) continue;
    const assignment = byDate.get(day);
    // Workbook edits apply to the selected dates. Earlier records still feed
    // the continuity and weekly-minute checks below.
    if (outsideWorkbook(day)) {
      if (assignment?.kind === "OFF" || assignment?.kind === "ABSENCE" || assignment?.kind === "HOLIDAY") {
        const crossing = allWork.find(journey => !outsideWorkbook(journey.assignment.date) && journey.occupiedDates.includes(day));
        if (crossing) {
          const code = assignment.kind === "OFF" ? "OFF_OCCUPIED" : assignment.kind === "ABSENCE" ? "ABSENCE_OCCUPIED" : "HOLIDAY_OCCUPIED";
          const marking = assignment.kind === "OFF" ? "uma folga" : assignment.kind === "ABSENCE" ? "um afastamento" : "um feriado fechado";
          issue(code, `A jornada importada de ${formatDate(crossing.assignment.date)} avança sobre ${marking} em ${formatDate(day)}.`, day, "ERROR", {
            periodStart: crossing.assignment.date,
          });
        }
      }
      continue;
    }
    if (!assignment) {
      if (!allowMissingDays) issue("DAY_PENDING", "Dia de vínculo ainda sem trabalho, folga ou ausência definido.", day, "PENDING");
      continue;
    }
    const lockedClock = assignment.locked === true && (fixedWeekend || Boolean(person.manualShiftOverrides?.length));
    if (
      assignment.kind === "WORK" &&
      !person.shiftIds.includes(assignment.shiftId ?? "") &&
      manualShiftAt(person, day) !== assignment.shiftId &&
      !lockedClock &&
      !isSaturdayClockDay(person, assignment, new Map(input.shifts.map(shift => [shift.id, shift])))
    )
      issue("SHIFT_NOT_ALLOWED", "Turno não autorizado para este colaborador.", day);
    if ((assignment.kind === "DUTY") !== untimed && (assignment.kind === "DUTY" || assignment.kind === "WORK"))
      issue("SCHEDULE_MODE", "Dia de trabalho incompatível com o modo de horário do colaborador.", day);
    const weekday = dayOfWeek(day);
    // The server fixes the workbook scope at import. Personal defaults must not substitute the saved grid there.
    const fixedOff = fixedWeekend ? weekday >= 5 : !input.scheduleWorkbookDates && person.fixedOffDays.includes(weekday);
    if ((assignment.kind === "WORK" || assignment.kind === "DUTY") && fixedOff) issue("FIXED_OFF", "Trabalho em dia de folga fixa aprovada.", day);
    if (fixedWeekend && assignment.kind === "OFF" && weekday < 5 && !closedDates.has(day))
      issue("FIXED_WEEKEND_WEEKDAY_REST", "A folga comum deste planejamento deve ocorrer no sábado ou no domingo.", day);
    const fixedWeekendException = fixedWeekend && (weekday === 5 || closedDates.has(day));
    if (assignment.kind === "OFF" && weekday !== 6 && !fixedWeekendException && !input.policy.holidayRestAllowed && input.policy.holidayDates.includes(day))
      issue("HOLIDAY_REST", "Este feriado aberto não deve substituir a folga semanal. Escolha outro dia; domingos continuam permitidos.", day);
    if (assignment.kind === "HOLIDAY" && !closedHolidays.has(day))
      issue("HOLIDAY_INVALID", "Feriado fechado informado fora do calendário de fechamento. Confira a data.", day);
    if (
      closedHolidays.has(day) &&
      assignment.kind !== "ABSENCE" &&
      assignment.kind !== "HOLIDAY" &&
      !preservesLegacyClosedSundayRest(input.generationMode, assignment, closedHolidays, officialClosed)
    )
      issue("HOLIDAY_CLOSURE", "A loja fecha neste feriado. Gere a proposta para marcar FE, sem usar a folga semanal nem inventar horas trabalhadas.", day);
    if (assignment.kind === "HOLIDAY" && allWork.some(journey => journey.occupiedDates.includes(day)))
      issue("HOLIDAY_OCCUPIED", "Há uma jornada anterior entrando no feriado fechado. Ajuste o dia anterior antes de aplicar.", day);
    if (assignment.kind === "OFF" && allWork.some(journey => journey.assignment.date !== day && journey.occupiedDates.includes(day)))
      issue("OFF_OCCUPIED", "O dia marcado como folga ainda contém trabalho de uma jornada anterior.", day);
    if (assignment.kind === "ABSENCE" && allWork.some(journey => journey.occupiedDates.includes(day)))
      issue(
        "ABSENCE_OCCUPIED",
        "O afastamento coincide com trabalho de uma jornada que atravessa a meia-noite. Ajuste o horário ou o dia anterior; o afastamento deve permanecer preservado.",
        day,
      );
  }
  const maximumWorkDays = effectiveWorkDayLimit(input.policy);
  let streak = 0;
  let previousDate: string | null = null;
  for (const assignment of all) {
    if (rotationStart && assignment.date < rotationStart) continue;
    if (previousDate && addDays(previousDate, 1) !== assignment.date) streak = 0;
    streak = assignment.kind === "WORK" || assignment.kind === "DUTY" ? streak + 1 : 0;
    if (assignment.date >= input.startDate) {
      if (visible.has(assignment.date)) summary.maxStreak = Math.max(summary.maxStreak, streak);
      if (streak > maximumWorkDays && addDays(assignment.date, -maximumWorkDays) <= input.endDate && streakTouchesWorkbook(assignment.date, maximumWorkDays)) {
        const start = addDays(assignment.date, 1 - streak);
        issue(
          "WORK_STREAK",
          `Há ${streak} dias de trabalho seguidos, de ${formatDate(start)} a ${formatDate(assignment.date)}. O limite é de ${maximumWorkDays} consecutivos.`,
          assignment.date,
          "ERROR",
          { periodStart: start },
        );
      }
    }
    previousDate = assignment.date;
  }
  for (let index = 1; index < allWork.length; index++) {
    const previous = allWork[index - 1];
    const next = allWork[index];
    if (next.assignment.date < input.startDate || previous.assignment.date > input.endDate) continue;
    if (outsideWorkbook(previous.assignment.date) && outsideWorkbook(next.assignment.date)) continue;
    const rest = next.start - previous.end;
    const period = { periodStart: previous.assignment.date };
    if (rest < input.policy.minInterShiftMinutes) {
      const gap = rest < 0 ? `Há uma sobreposição de ${escalaDuration(-rest)} entre jornadas.` : `O descanso entre jornadas foi de ${escalaDuration(rest)}.`;
      issue("INTER_SHIFT_REST", `${gap} O descanso mínimo é ${escalaDuration(input.policy.minInterShiftMinutes)}.`, next.assignment.date, "ERROR", period);
    }
    if (interveningOffs(previous, next, byDate) && rest < input.policy.minWeeklyRestMinutes)
      issue(
        "WEEKLY_REST",
        `O descanso com folga foi de ${escalaDuration(Math.max(0, rest))}. O mínimo configurado é ${escalaDuration(input.policy.minWeeklyRestMinutes)}.`,
        next.assignment.date,
        "ERROR",
        period,
      );
  }
  const occupied = new Set([
    ...allWork.flatMap(journey => journey.occupiedDates),
    ...all.filter(assignment => assignment.kind === "DUTY").map(assignment => assignment.date),
  ]);
  const civilWorkbookDates = input.scheduleWorkbookDates
    ? new Set([...visible, ...allWork.filter(journey => visible.has(journey.assignment.date)).flatMap(journey => journey.occupiedDates)])
    : visible;
  let sundayStreak = 0;
  const continuityEnd = all.reduce((end, assignment) => (assignment.date > end ? assignment.date : end), input.endDate);
  for (const day of dateRange(rotationStart ?? addDays(input.startDate, -21), continuityEnd).filter(day => dayOfWeek(day) === 6)) {
    const assignment = byDate.get(day);
    if (occupied.has(day)) sundayStreak++;
    else if (assignment?.kind === "OFF") sundayStreak = 0;
    else if (assignment?.kind === "ABSENCE" || !isActive(person, day)) sundayStreak = 0;
    else sundayStreak = 0; // Unknown history is separately blocking; do not claim it was rest.
    if (day >= input.startDate && occupied.has(day)) {
      if (visible.has(day)) summary.sundaysWorked++;
      const recordedLegacy = acceptLegacyWorkbookSundays && isLegacyWorkbookDate(day);
      const sundayLimit = recordedLegacy ? 2 : effectiveSundayLimit(person, day);
      if (sundayStreak > sundayLimit && addDays(day, -7 * sundayLimit) <= input.endDate && streakTouchesWorkbook(day, sundayLimit, 7, civilWorkbookDates)) {
        const start = addDays(day, -7 * (sundayStreak - 1));
        const limit = sundayLimit === 1 ? "um domingo seguido" : `${sundayLimit} domingos seguidos`;
        issue(
          "SUNDAY_ROTATION",
          `Há trabalho em ${sundayStreak} domingos seguidos, de ${formatDate(start)} a ${formatDate(day)}. O cadastro permite ${limit}.`,
          day,
          "ERROR",
          { periodStart: start },
        );
      } else if (
        person.allowTwoConsecutiveSundays &&
        !recordedLegacy &&
        sundayStreak === 2 &&
        effectiveSundayLimit(person, day, false) === 1 &&
        streakTouchesWorkbook(day, 1, 7, civilWorkbookDates)
      ) {
        issue(
          "INDIVIDUAL_SUNDAY_EXCEPTION",
          "Dois domingos seguidos pela exceção individual. Este aviso não impede a publicação interna nem confirma enquadramento trabalhista.",
          day,
          "WARNING",
          { periodStart: addDays(day, -7) },
        );
      }
    }
  }
  // Explain real availability once per interval. Month clipping is not partial employment.
  const absences = current
    .filter(entry => entry.kind === "ABSENCE" && isActive(person, entry.date) && !outsideWorkbook(entry.date))
    .map(entry => entry.date)
    .sort();
  for (let index = 0; index < absences.length; ) {
    const first = absences[index];
    let last = first;
    let count = 1;
    while (++index < absences.length && absences[index] === addDays(last, 1)) {
      last = absences[index];
      count++;
    }
    issues.push({
      code: "ABSENCE_AVAILABILITY",
      severity: "WARNING",
      employeeId: person.id,
      date: first,
      periodEnd: last,
      message:
        `Afastamento de ${formatDate(first)} a ${formatDate(last)} (${count} dia(s)). Sem disponibilidade para trabalho e cobertura nessas datas. ` +
        `A jornada integral 5×2 é conferida apenas nas semanas sem afastamento. Nenhuma ação é necessária se as datas estiverem corretas; para corrigir, abra os afastamentos deste colaborador.`,
    });
  }
  if (
    person.activeFrom <= input.endDate &&
    (!person.activeUntil || person.activeUntil >= input.startDate) &&
    (person.activeFrom > input.startDate || (person.activeUntil && person.activeUntil < input.endDate))
  ) {
    const first = person.activeFrom > input.startDate ? person.activeFrom : input.startDate;
    const last = person.activeUntil && person.activeUntil < input.endDate ? person.activeUntil : input.endDate;
    const cause = [
      person.activeFrom > input.startDate ? `admissão em ${formatDate(person.activeFrom)}` : "",
      person.activeUntil && person.activeUntil < input.endDate ? `desligamento em ${formatDate(person.activeUntil)}` : "",
    ]
      .filter(Boolean)
      .join(" e ");
    issues.push({
      code: "EMPLOYMENT_AVAILABILITY",
      severity: "WARNING",
      employeeId: person.id,
      date: first,
      periodEnd: last,
      message:
        `Disponível neste planejamento de ${formatDate(first)} a ${formatDate(last)} por ${cause}. Fora dessas datas não há vínculo ativo; isso não significa contrato com jornada reduzida. ` +
        `Nas semanas de admissão ou desligamento não se exige a jornada semanal integral. Nenhuma ação é necessária se as datas estiverem corretas.`,
    });
  }
  const cutover = isDecember2026Cutover(input);
  const monthlyPeriod = isMonthlyPlanningPeriod(input);
  const convention = { planningWeekStartsOn: input.planningWeekStartsOn };
  const weeks = planningWeekDates(input);
  for (const week of weeks) {
    const start = week[0];
    const activeWeek = week.filter(day => isActive(person, day));
    const active = activeWeek.filter(day => !outsideWorkbook(day));
    if (!active.length) continue;
    // The saved days contribute to a real weekly ceiling, but cannot complete the workbook's 5×2 distribution.
    const wholeActiveWeek = active.length === activeWeek.length;
    const entries = active.map(day => byDate.get(day));
    const minutes = minutesByWeek.get(start) ?? 0;
    const target = effectiveWeeklyMinutes(person, start, input) / 60;
    const first = planningWeekStart(start, convention),
      last = planningWeekEnd(start, convention);
    const boundaryDays =
      monthlyPeriod && week.length < 7 && (!cutover || start !== input.startDate)
        ? dateRange(first, last).filter(day => day < input.startDate || day > input.endDate)
        : [];
    const boundaryEntries = boundaryDays.flatMap(day => {
      const entry = byDate.get(day);
      return entry && isActive(person, day) ? [entry] : [];
    });
    const boundaryWork = boundaryEntries.filter(entry => entry.kind === "WORK" || entry.kind === "DUTY");
    // Never fill missing records by inference. Once the whole week is known,
    // apply the same availability rules used within a month.
    const completeBoundary =
      boundaryDays.length > 0 && boundaryEntries.length === boundaryDays.length && active.length === week.length && entries.every(Boolean);
    const weeklyEntries = completeBoundary ? [...entries, ...boundaryEntries] : entries;
    const boundaryDates = new Set(boundaryWork.map(entry => entry.date));
    const boundaryJourneys = boundaryDates.size ? journeys.filter(journey => boundaryDates.has(journey.assignment.date)) : [];
    const boundaryMinutes = boundaryJourneys.reduce((total, journey) => total + journey.minutes, 0);
    const weeklyCeiling = Math.min(target, input.policy.weeklyLimit) * 60;
    const weeklyBudget = Math.max(0, weeklyCeiling - boundaryMinutes);
    if (!untimed && target > input.policy.weeklyLimit) issue("CONTRACT_LIMIT", "Carga contratual efetiva superior ao limite normativo cadastrado.", start);
    const weekPeriod = { periodEnd: completeBoundary ? last : (week.at(-1) ?? start), ...(completeBoundary ? { periodStart: first } : {}) };
    const work = entries.filter(entry => entry?.kind === "WORK" || entry?.kind === "DUTY").length;
    const offs = entries.flatMap(entry => (entry?.kind === "OFF" ? [entry.date] : []));
    const singleRestAllowed = canUseSingleRestDecemberWeek(input, person, week, day => {
      const entry = byDate.get(day);
      return !entry || entry.kind === "ABSENCE" || entry.kind === "HOLIDAY" || closedDates.has(day);
    });
    // Keep the recorded excess separate from ordinary contractual hours.
    const transitionExtraDay =
      wholeActiveWeek &&
      singleRestAllowed &&
      work === 6 &&
      offs.length === 1 &&
      target === 42 &&
      weeklyBudget === 2520 &&
      minutes === 3024 &&
      entries.every(
        entry =>
          entry?.kind === "OFF" || (entry?.kind === "WORK" && journeys.some(journey => journey.assignment.date === entry.date && journey.minutes === 504)),
      );
    const weeklyMinutes = minutes + (completeBoundary ? boundaryMinutes : 0);
    const referenceMinutes = completeBoundary ? weeklyCeiling : weeklyBudget;
    if (!untimed && weeklyMinutes > referenceMinutes) {
      const totals = { ...weekPeriod, actualMinutes: weeklyMinutes, referenceMinutes };
      if (transitionExtraDay) {
        issue(
          "DECEMBER_TRANSITION_EXTRA_HOURS",
          "Semana de transição com uma folga: 50h24 de trabalho, 8h24 acima das 42h cadastradas. Confira o excedente com a administração. Este aviso não impede a publicação interna.",
          start,
          "WARNING",
          totals,
        );
      } else {
        const savedMinutes = input.scheduleWorkbookDates ? minutes - (importedMinutesByWeek.get(start) ?? 0) : 0;
        const saved = savedMinutes > 0 ? ` A soma inclui ${escalaDuration(savedMinutes)} já registradas fora da planilha.` : "";
        const limit = completeBoundary ? "O máximo para a semana completa" : "O máximo disponível neste período";
        issue(
          "WEEKLY_LIMIT",
          `A semana soma ${escalaDuration(weeklyMinutes)} de trabalho. ${limit} é ${escalaDuration(referenceMinutes)}.${saved}`,
          start,
          "ERROR",
          totals,
        );
      }
    }
    if (entries.some(entry => !entry)) continue;
    const savedWork = activeWeek.filter(day => {
      if (!outsideWorkbook(day)) return false;
      const kind = byDate.get(day)?.kind;
      return kind === "WORK" || kind === "DUTY";
    }).length;
    const approvedRests = weeklyEntries.filter(entry => entry?.kind === "HOLIDAY" && approvedHolidayRests.has(entry.date)).length;
    const closedWeekdays = fixedWeekend
      ? [...active, ...(completeBoundary ? boundaryDays : [])].filter(
          day => dayOfWeek(day) < 5 && (closedDates.has(day) || byDate.get(day)?.kind === "HOLIDAY") && !approvedHolidayRests.has(day),
        ).length
      : weeklyEntries.filter(
          entry =>
            entry?.kind === "HOLIDAY" &&
            (boundaryDays.includes(entry.date) || closedHolidays.has(entry.date)) &&
            !holidayUsesSundayRest(entry.date) &&
            !approvedHolidayRests.has(entry.date),
        ).length;
    const closedSundays = weeklyEntries.filter(
      entry => entry?.kind === "HOLIDAY" && holidayUsesSundayRest(entry.date) && !approvedHolidayRests.has(entry.date),
    ).length;
    const firstCutoverWeek = cutover && start === input.startDate;
    const regularWork = Math.max(0, (firstCutoverWeek ? 3 : 5) - closedWeekdays),
      regularOff = Math.max(0, 2 - closedSundays);
    const absence = weeklyEntries.some(entry => entry?.kind === "ABSENCE");
    const priorOff = completeBoundary ? boundaryEntries.filter(entry => entry.kind === "OFF").length : 0;
    // The new month must not make up days that cannot be recovered from a
    // published opening week with a closed holiday and excess prior rest.
    const publishedExtraOff =
      !input.periodMode &&
      !input.planningCalendarSource &&
      !fixedWeekend &&
      !absence &&
      !approvedRests &&
      closedWeekdays > 0 &&
      priorOff > regularOff &&
      boundaryEntries.every(entry => {
        const published = publishedHistory.get(entry.date);
        return entry.date < input.startDate && published?.locked === true && published.kind === entry.kind && published.shiftId === entry.shiftId;
      })
        ? priorOff - regularOff
        : 0;
    const expectedWork = Math.max(0, regularWork - publishedExtraOff),
      expectedOff = regularOff + publishedExtraOff;
    const limitedAvailability = (active.length < 7 && !completeBoundary) || absence;
    const enforceRestCount = wholeActiveWeek && (!limitedAvailability || (firstCutoverWeek && active.length === week.length && !absence));
    if (usesMixed42Week(input, person, start)) {
      const long = longByWeek.get(start) ?? 0;
      const boundaryLong = boundaryJourneys.filter(journey => isMixed42LongShift(journey.shift)).length;
      if (long + boundaryLong > 2) {
        const neighboring = boundaryLong ? " A contagem inclui os dias de 9h já registrados no período vizinho." : "";
        issue("MIXED_42_WEEK", `A jornada mista permite até dois dias de 9h na mesma semana.${neighboring}`, start, "ERROR", weekPeriod);
      } else if (!limitedAvailability && !closedWeekdays && long + boundaryLong < 2) {
        issue("MIXED_42_WEEK", "A semana completa da jornada mista deve ter dois dias de 9h e três de 8h.", start, "ERROR", weekPeriod);
      }
    }
    const workCeiling = singleRestAllowed ? 6 : 5;
    const maxWork = Math.max(0, workCeiling - boundaryWork.length);
    const totalWork = work + (completeBoundary ? boundaryWork.length : 0);
    // An approved holiday is already one of the weekly rests, never an optional third rest.
    const totalOff = offs.length + priorOff + approvedRests;
    // An administrator-approved holiday rest may sit beside the regular rests of a week that crosses months
    // (for example a December rest meeting the January 1 closure). The extra rest never
    // breaks a legal limit, so it is accepted once per approval and reported as a notice.
    const extraRest =
      completeBoundary &&
      !fixedWeekend &&
      !absence &&
      approvedRests > 0 &&
      totalOff > expectedOff &&
      totalOff - expectedOff <= approvedRests &&
      totalWork === expectedWork - (totalOff - expectedOff);
    const validDistribution = (totalWork === expectedWork && totalOff === expectedOff) || extraRest || (singleRestAllowed && work === 6 && offs.length === 1);
    const wrongDistribution = (!fixedWeekend || approvedRests > 0) && enforceRestCount && !validDistribution;
    if (work + savedWork + boundaryWork.length > workCeiling || wrongDistribution) {
      const weekLabel =
        completeBoundary || firstCutoverWeek ? `A semana de ${formatDate(weekPeriod.periodStart ?? start)} a ${formatDate(weekPeriod.periodEnd)}` : "A semana";
      const actual = `${weekLabel} tem ${totalWork} ${totalWork === 1 ? "dia" : "dias"} de trabalho e ${totalOff} ${totalOff === 1 ? "folga" : "folgas"}.`;
      const saved = savedWork
        ? ` Outros ${savedWork} ${savedWork === 1 ? "dia de trabalho já está registrado" : "dias de trabalho já estão registrados"} fora da planilha nesta semana.`
        : "";
      const expected =
        wrongDistribution && singleRestAllowed
          ? "Na transição de 13 a 19/12, são permitidos cinco dias de trabalho e duas folgas, ou seis dias de trabalho e uma folga. As demais regras continuam valendo."
          : wrongDistribution
            ? `Nesta semana 5×2, são previstos ${expectedWork} dias de trabalho e ${expectedOff} folgas regulares.${closedWeekdays || closedSundays ? " O feriado fechado é contado à parte." : ""}${approvedRests ? " A folga aprovada no feriado já está incluída na contagem de folgas." : ""}`
            : `Nesta semana, podem ser marcados até ${maxWork} dias de trabalho no período.`;
      issue("FIVE_BY_TWO", `${actual}${saved} ${expected}`, start, "ERROR", weekPeriod);
    }
    if (enforceCutWeek && monthlyPeriod && week.length < 7 && !enforceRestCount && !fixedWeekend && input.generationMode !== "HOURS_ONLY") {
      const isLocked = (record: EscalaAssignment) => restProtection?.lockedDays.has(assignmentKey(record)) ?? record.locked === true;
      const cut = {
        inside: activeWeek,
        outside: boundaryDays.filter(day => isActive(person, day)),
        byDate,
        approvedHolidayRests,
        closedHolidays,
        holidayUsesSundayRest,
        isRegularRest,
        isLocked,
        outsideWorkbook,
      };
      const problem = cutWeekRestProblem(input, person, cut);
      if (problem) issue("FIVE_BY_TWO", problem, start, "ERROR", weekPeriod);
    }
    // O afastamento substitui trabalho ou folga: os dias que sobram continuam com no máximo as folgas da semana.
    const absentDays = weeklyEntries.filter(entry => entry?.kind === "ABSENCE").length;
    const dueWork = Math.max(0, regularWork - absentDays);
    if (
      absentDays &&
      wholeActiveWeek &&
      (completeBoundary || active.length === 7) &&
      !fixedWeekend &&
      input.generationMode !== "HOURS_ONLY" &&
      totalWork < dueWork &&
      totalOff > expectedOff
    ) {
      issue(
        "ABSENCE_WEEK_REST",
        `Semana com ${absentDays} ${absentDays === 1 ? "dia de afastamento" : "dias de afastamento"}: há ${totalOff} folgas e ${totalWork} ${totalWork === 1 ? "dia" : "dias"} de trabalho. São previstos ${dueWork} dias de trabalho e até ${expectedOff} folgas.`,
        start,
        "WARNING",
        weekPeriod,
      );
    }
    const fullWorkWeek = fixedWeekend
      ? (completeBoundary || active.length === 7) && !weeklyEntries.some(entry => entry?.kind === "ABSENCE" && dayOfWeek(entry.date) < 5)
      : !limitedAvailability;
    if (wholeActiveWeek && fullWorkWeek && !closedWeekdays && !extraRest && !untimed && !transitionExtraDay && weeklyMinutes !== target * 60) {
      const weekDays = new Set(completeBoundary ? [...active, ...boundaryDays] : active);
      issue(
        "WEEKLY_MINUTES",
        weeklyMinutesMessage(
          journeys.filter(journey => weekDays.has(journey.assignment.date)).map(journey => journey.minutes),
          weeklyMinutes,
          target * 60,
        ),
        start,
        "ERROR",
        weekPeriod,
      );
    }
    if (closedWeekdays || approvedRests)
      issue(
        "HOLIDAY_WEEK",
        `Semana com feriado fechado: o relatório soma apenas o trabalho planejado. O feriado não vira falta nem horas a repor e, sem exceção individual, não substitui a folga semanal.` +
          `${extraRest ? " Há uma folga a mais, permitida porque a folga no feriado foi aprovada pelo administrador." : ""} A ferramenta não calcula folha de pagamento.`,
        start,
        "WARNING",
      );
    if (fixedWeekend || person.offPattern !== "CONSECUTIVE") continue;
    const examinedDays = [...activeWeek, ...(completeBoundary ? boundaryDays : [])];
    const regularRests = examinedDays.filter(day => {
      const kind = byDate.get(day)?.kind;
      return kind === "OFF" || (kind === "HOLIDAY" && (holidayUsesSundayRest(day) || approvedHolidayRests.has(day)));
    });
    if (regularRests.length === 2) {
      for (const off of regularRests.filter(day => activeWeek.includes(day) && !outsideWorkbook(day))) {
        const before = addDays(off, -1);
        const after = addDays(off, 1);
        if (isRegularRest(before) || isRegularRest(after) || (reservedOffDates.has(after) && !byDate.has(after))) continue;
        if ((after > input.endDate && !byDate.has(after)) || (before < input.startDate && !byDate.has(before)))
          issue("CONSECUTIVE_PENDING", "Folga consecutiva na fronteira depende de outro dia de descanso registrado no período adjacente.", off, "PENDING");
        else issue("CONSECUTIVE_OFF", "Folgas consecutivas obrigatórias não foram respeitadas.", off);
      }
    } else if (!(singleRestAllowed && offs.length === 1)) {
      // Com uma ou três folgas (feriado ou afastamento) o ajuste é aceito, mas a geração nunca deixa uma sozinha.
      const unknown = (day: string) => !byDate.has(day) && (day < input.startDate || day > input.endDate || reservedOffDates.has(day));
      for (const off of regularRests.filter(day => activeWeek.includes(day) && !outsideWorkbook(day))) {
        if ([addDays(off, -1), addDays(off, 1)].some(day => isRegularRest(day) || unknown(day))) continue;
        issue(
          "CONSECUTIVE_OFF_ISOLATED",
          "Folga isolada de quem tem folgas consecutivas obrigatórias. A geração não proporia esta folga sozinha.",
          off,
          "WARNING",
        );
      }
    }
  }
  for (const future of person.planningFuture ?? []) {
    // Future commitments are relevant only after this plan; stale overlaps must not contradict its current grid.
    if (future.date <= input.endDate) continue;
    if (future.kind === "OFF" && allWork.some(journey => journey.assignment.date <= input.endDate && journey.occupiedDates.includes(future.date)))
      issue("OFF_OCCUPIED", "Uma jornada deste período ocupa uma folga já publicada no próximo período.", future.date);
  }
  if (!fixedWeekend && person.offPattern === "CONSECUTIVE")
    checkConsecutiveBoundary(input, person, { byDate, approvedHolidayRests, isRegularRest, outsideWorkbook, issue, checkOpeningPair: enforceCutWeek });
  return { issues, summary };
}
