export { validateCoverage } from "./validation-coverage";
import { absoluteMinute, addDays, dateRange, dayOfWeek, escalaDuration } from "../dates";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaIssue, EscalaShift } from "../types";
import {
  certificateAuthorizes,
  collectiveExtensionAuthorized,
  dailyMinuteCeiling,
  isMixed42LongShift,
  maximumMealMinutes,
  minimumMealMinutes,
  ordinaryDailyMinutes,
  SUPERMARKET_CCT,
  TRANSITION_42_DATE,
  TRANSITION_40_DATE,
} from "./labor-rules";
import { exceedsShiftWorkBlock, markingKey, markingsFromShift, TURNO_WORK_BLOCK_LIMIT_CLOCK } from "../shift-catalog/domain";
import { importedPayrollComparison } from "../shift-catalog/export-clock-integrity";
import { isPreservedImportedPartialClock } from "../hours/reduced-clock";
import { NIGHT_CREDIT_NOTICE } from "../hours/reference-notices";

export type WorkJourney = {
  assignment: EscalaAssignment;
  shift: EscalaShift;
  start: number;
  end: number;
  minutes: number;
  coverage: { start: number; end: number }[];
  occupiedDates: string[];
};

function paidMinutes(shift: EscalaShift): number {
  return shift.segments.reduce((sum, segment) => sum + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);
}

export function workJourney(assignment: EscalaAssignment, shift: EscalaShift, toAbsoluteMinute = absoluteMinute): WorkJourney {
  const paid = shift.segments.filter(segment => segment.kind !== "BREAK");
  const occupied = new Set<string>();
  for (const segment of paid) {
    for (let day = Math.floor(segment.start / 1440); day <= Math.floor((segment.end - 1) / 1440); day++) occupied.add(addDays(assignment.date, day));
  }
  return {
    assignment,
    shift,
    start: toAbsoluteMinute(assignment.date, paid[0].start),
    end: toAbsoluteMinute(assignment.date, paid.at(-1)?.end ?? paid[0].end),
    minutes: paidMinutes(shift),
    coverage: shift.segments
      .filter(segment => segment.kind === "WORK")
      .map(segment => ({
        start: toAbsoluteMinute(assignment.date, segment.start),
        end: toAbsoluteMinute(assignment.date, segment.end),
      })),
    occupiedDates: [...occupied].sort(),
  };
}

function isNightShift(shift: EscalaShift): boolean {
  return shift.segments.some(segment => segment.kind !== "BREAK" && (segment.start < 300 || segment.end > 1320));
}

function journeyLabel(shift: EscalaShift, date: string, person?: EscalaEmployee): string {
  const clock = markingsFromShift(shift);
  if (!clock.ok) return `Turno ${shift.name}`;
  const key = markingKey(clock.markings);
  const manual = person?.manualShiftOverrides?.find(
    choice => choice.shiftId === shift.id && date >= choice.effectiveFrom && date <= choice.effectiveUntil && markingKey(choice.markings) === key,
  );
  if (manual?.catalogCode != null) return `Turno ${String(manual.catalogCode).padStart(4, "0")}`;
  const source = person && importedPayrollComparison(person, [date]);
  if (source?.clocks.some(markings => markingKey(markings) === key)) return `Turno ${source.code}`;
  if (!/^Horário [a-f\d]{8}$/.test(shift.name)) return `Turno ${shift.name}`;
  const [firstIn, firstOut, secondIn, secondOut] = clock.markings;
  return `Horário ${firstIn}–${firstOut}${secondOut === "00:00" ? "" : ` / ${secondIn}–${secondOut}`}`;
}

function matrizContinuousPhoneCode(input: EscalaInput, { assignment, shift }: WorkJourney, person?: EscalaEmployee): string | undefined {
  if (
    input.branchCode !== "01" ||
    assignment.date < "2026-12-13" ||
    assignment.date > input.endDate ||
    !person ||
    person.role.trim().toUpperCase() !== "TELEFONISTA"
  )
    return;
  const clock = markingsFromShift(shift);
  if (!clock.ok || shift.segments.length !== 1 || shift.segments[0].kind !== "WORK") return;
  const key = markingKey(clock.markings);
  const expected =
    key === markingKey(["07:00", "13:00", "00:00", "00:00"]) ? "0993" : key === markingKey(["13:00", "19:00", "00:00", "00:00"]) ? "0003" : undefined;
  const recorded = importedPayrollComparison(person, [assignment.date]);
  return expected && recorded?.code === expected && recorded.clocks.some(marks => markingKey(marks) === key) ? expected : undefined;
}

export function validateJourney(
  input: EscalaInput,
  journey: WorkJourney,
  toAbsoluteMinute = absoluteMinute,
  mixed42 = false,
  reference?: { person?: EscalaEmployee; fixedClock?: EscalaShift },
): EscalaIssue[] {
  const { assignment, shift, minutes } = journey;
  const issues: EscalaIssue[] = [];
  const issue = (code: string, message: string, severity: EscalaIssue["severity"] = "ERROR", date = assignment.date, referenceMinutes?: number) =>
    issues.push({ code, message, severity, employeeId: assignment.employeeId, date, ...(referenceMinutes === undefined ? {} : { referenceMinutes }) });
  const longMixed = mixed42 && isMixed42LongShift(shift);
  // The recorded 6h continuous telephone journey is a payroll clock: keep it publishable, with a warning.
  const phoneCode = input.policy.allowShortMealSimulation && minutes <= 360 ? matrizContinuousPhoneCode(input, journey, reference?.person) : undefined;
  if (exceedsShiftWorkBlock(shift) && !phoneCode && !isPreservedImportedPartialClock(reference?.person, shift, reference?.fixedClock, assignment.date)) {
    issue("TURNO_WORK_BLOCK_LIMIT", `Cada período de trabalho pode ter no máximo ${TURNO_WORK_BLOCK_LIMIT_CLOCK}.`);
  }
  if (mixed42 && minutes !== 480 && !longMixed)
    issue("MIXED_42_SHIFT", "No cenário misto, use 8h ou 9h de trabalho; o dia de 9h tem dois blocos de 4h30 e intervalo de 3h.");
  // The mixed scenario has its own publication pending; avoid one duplicate per long day.
  if (!longMixed && minutes > input.policy.dailyLimitMinutes)
    issue(
      "DAILY_LIMIT",
      `O horário soma ${escalaDuration(minutes)} de trabalho. O limite diário aprovado é ${escalaDuration(input.policy.dailyLimitMinutes)}.`,
      "ERROR",
      assignment.date,
      input.policy.dailyLimitMinutes,
    );
  const extended = minutes > ordinaryDailyMinutes(assignment.date);
  if (!longMixed && extended && !input.policy.compensationAuthorized)
    issue("COMPENSATION_REQUIRED", "Jornada acima da diária padrão exige distribuição/compensação autorizada.");
  const distributionLimit = dailyMinuteCeiling(assignment.date);
  if (!longMixed && minutes > distributionLimit)
    issue(
      "DISTRIBUTION_DAILY_LIMIT",
      `O horário soma ${escalaDuration(minutes)} de trabalho. O limite do regime nesta data é ${escalaDuration(distributionLimit)}.`,
      "ERROR",
      assignment.date,
      distributionLimit,
    );
  if (
    !longMixed &&
    extended &&
    assignment.date >= TRANSITION_42_DATE &&
    assignment.date < TRANSITION_40_DATE &&
    !collectiveExtensionAuthorized(input.policy, assignment.date)
  )
    issue(
      "COLLECTIVE_AGREEMENT_REQUIRED",
      "Distribuição acima da jornada diária padrão na transição exige acordo ou convenção coletiva conferido e vigente na data. A autorização genérica não basta.",
    );
  const first = shift.segments[0].start;
  const last = shift.segments.at(-1)?.end ?? first;
  const breaks = shift.segments.filter(segment => segment.kind === "BREAK" && segment.start > first && segment.end < last);
  // Only an uninterrupted, unpaid interval is a meal; several short pauses are not summed.
  const meal = Math.max(0, ...breaks.map(segment => segment.end - segment.start));
  const minimum = minimumMealMinutes(input.policy, minutes, input.simulation);
  if (meal < minimum && !phoneCode)
    issue("MEAL_INTERVAL", `O intervalo informado é de ${escalaDuration(meal)}. Para esta jornada, o mínimo é ${escalaDuration(minimum)}.`);
  const maximum = maximumMealMinutes(input.policy, assignment.date);
  if (!longMixed && minutes > 360 && meal > maximum) {
    issue(
      "MEAL_INTERVAL_EXCESSIVE",
      `${journeyLabel(shift, assignment.date, reference?.person)}: intervalo de ${meal} minutos acima do limite de ${maximum} minutos conferido para esta data. Ajuste o horário ou confira um acordo específico, vigente e revisado que permita esse intervalo. A simulação não comprova autorização.`,
      input.simulation ? "PENDING" : "ERROR",
    );
  }
  if (phoneCode && minutes > 240 && meal < 15) {
    issue(
      "MATRIZ_CONTINUOUS_PHONE_SHIFT",
      `Turno ${phoneCode}: 6h contínuas, sem pausa registrada. O horário informado foi mantido; este aviso não impede a publicação interna.`,
      "WARNING",
    );
  } else if (input.simulation && minimum === 0 && minutes > 240 && minutes <= 360 && meal < 15) {
    issue(
      "SIMULATION_SHORT_MEAL_FLEX",
      `${journeyLabel(shift, assignment.date, reference?.person)}: jornada de ${minutes} minutos sem a pausa de 15 minutos. Esse horário pode ser simulado; inclua a pausa antes de publicar.`,
      "PENDING",
    );
  }
  const nightShift = isNightShift(shift);
  // Payroll validates the night credit externally. The schedule still validates the recorded civil hours.
  if (nightShift) issue("NIGHT_CREDIT_PENDING", NIGHT_CREDIT_NOTICE, "WARNING");
  for (const day of journey.occupiedDates) {
    if (input.policy.closedDates.includes(day)) issue("CLOSED_DATE", `Há trabalho em data de fechamento obrigatório: ${day}.`, "ERROR", day);
    if (input.policy.holidayDates.includes(day) && !input.policy.authorizedHolidayDates.includes(day))
      issue("HOLIDAY_WORK", `Trabalho em feriado sem autorização registrada: ${day}.`, "ERROR", day);
    if (!certificateAuthorizes(input.policy, day, "sundays") && dayOfWeek(day) === 6)
      issue("CCT_SUNDAY_CERTIFICATE", "Domingo sem certidão sindical prévia conferida e válida para a filial (cláusula 46).", "ERROR", day);
    if (!certificateAuthorizes(input.policy, day, "holidays") && input.policy.holidayDates.includes(day))
      issue("CCT_HOLIDAY_CERTIFICATE", "Feriado sem certidão sindical prévia conferida e válida para a filial (cláusula 46).", "ERROR", day);
    const offset = Math.round((toAbsoluteMinute(day, 0) - toAbsoluteMinute(assignment.date, 0)) / 1440) * 1440;
    const after20 = shift.segments.some(segment => segment.kind !== "BREAK" && segment.start < offset + 1440 && segment.end > offset + 1200);
    if (after20 && (minutes > ordinaryDailyMinutes(day) || nightShift) && !certificateAuthorizes(input.policy, day, "after20"))
      issue(
        "CCT_NIGHT_CERTIFICATE",
        "Prorrogação ou trabalho noturno após 20h exige a certidão sindical prévia e revisão do regime (cláusula 46).",
        "ERROR",
        day,
      );
    if (input.policy.normativeProfile === SUPERMARKET_CCT && ["12-25", "01-01", "05-01"].includes(day.slice(5)))
      issue(
        "CCT_PUBLIC_SERVICE_PENDING",
        "A CCT veda atendimento ao público nesta data. Trabalho interno exige classificação e conferência específica, ainda não representada; não foi presumido fechamento de todo trabalho.",
        "PENDING",
        day,
      );
  }
  return issues;
}

export function validateUntimedDuty(input: EscalaInput, assignment: EscalaAssignment): EscalaIssue[] {
  const day = assignment.date;
  const issues: EscalaIssue[] = [];
  const issue = (code: string, message: string, severity: EscalaIssue["severity"] = "ERROR") =>
    issues.push({ code, message, severity, date: day, employeeId: assignment.employeeId });
  if (input.policy.closedDates.includes(day)) issue("CLOSED_DATE", "Há trabalho sem horário fixo em data de fechamento obrigatório.");
  if (input.policy.holidayDates.includes(day) && !input.policy.authorizedHolidayDates.includes(day))
    issue("HOLIDAY_WORK", "Trabalho sem horário fixo em feriado sem autorização registrada.");
  if (dayOfWeek(day) === 6 && !certificateAuthorizes(input.policy, day, "sundays"))
    issue("CCT_SUNDAY_CERTIFICATE", "Domingo sem certidão sindical prévia conferida para a filial.");
  if (input.policy.holidayDates.includes(day) && !certificateAuthorizes(input.policy, day, "holidays"))
    issue("CCT_HOLIDAY_CERTIFICATE", "Feriado sem certidão sindical prévia conferida para a filial.");
  if (input.policy.normativeProfile === SUPERMARKET_CCT && ["12-25", "01-01", "05-01"].includes(day.slice(5)))
    issue("CCT_PUBLIC_SERVICE_PENDING", "A CCT veda atendimento ao público nesta data. A atividade interna exige classificação específica.", "PENDING");
  return issues;
}

export function interveningOffs(previous: WorkJourney, next: WorkJourney, assignments: Map<string, EscalaAssignment>): boolean {
  const first = addDays(previous.assignment.date, 1);
  const last = addDays(next.assignment.date, -1);
  return (
    first <= last &&
    dateRange(first, last).some(day => {
      const kind = assignments.get(day)?.kind;
      return kind === "OFF" || kind === "HOLIDAY";
    })
  );
}
