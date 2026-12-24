import { assignmentKey } from "../roster/assignment-key";
import { isEscalaPlanningParticipant, operationalEscalaInput } from "../roster/eligibility";
import { dayOfWeek, planningWeekDates, workbookHistoryDates } from "../dates";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { fpre136ClockPolicy } from "../imports/fpre136-clock-policy";
import { canUseSingleRestDecemberWeek, effectiveWeeklyMinutes, isMixed42LongShift, usesMixed42Week } from "../validation/labor-rules";
import { referenceNotices } from "./reference-notices";
import { usesEntryOnlyClockProfile } from "../rest/rest-configuration";
import { fitsStoreClosing, storeClosingLabel, storeClosingMinutes } from "./store-hours";
import type { EscalaEmployee, EscalaInput, EscalaIssue, EscalaShift, EscalaValidation } from "../types";
import { validateJourney, workJourney } from "../validation/validation-time";

import { manualShiftAt, manualShiftIssues } from "../shift-catalog/manual-override";
import { matchesImportedClockAlias, savedReducedClocks } from "../generation/generation-references";
import { hasPreparedReducedClock } from "./reduced-clock";
import { withoutSaturdayClocks } from "../rest/saturday-clock";
/** Person fields that never define a scenario: labels, published context and local clock choices. */
const SCENARIO_IGNORED_EMPLOYEE_KEYS = [
  "name",
  "planningHistory",
  "planningFuture",
  "fixedImportedShiftId",
  "originalShiftIds",
  "manualShiftByDate",
  "planningExclusionReason",
  "holidayRestStanding",
] as const;
/** Local clock choices of one person, kept out of the scenario so editing a single clock stays a local adjustment. */
const LOCAL_CLOCK_EMPLOYEE_KEYS = ["manualShiftOverrides", "manualShiftBaseIds"] as const;

/** Clocks created only by a person's manual choice; the person's reference clocks stay part of the scenario. */
function localOnlyShiftIds(input: Pick<EscalaInput, "employees">): Set<string> {
  const reference = new Set(
    input.employees.flatMap(person => [
      ...person.shiftIds,
      ...(person.originalShiftIds ?? []),
      ...(person.manualShiftBaseIds ?? []),
      ...(person.fixedImportedShiftId ? [person.fixedImportedShiftId] : []),
    ]),
  );
  return new Set(input.employees.flatMap(person => (person.manualShiftOverrides ?? []).map(choice => choice.shiftId)).filter(id => !reference.has(id)));
}

/** Employees and clocks as the scenario sees them; `localClocks` keeps the older view that counted manual hours. */
function scenarioIdentity(input: Pick<EscalaInput, "employees" | "shifts">, localClocks = false) {
  const ignored: readonly string[] = localClocks ? SCENARIO_IGNORED_EMPLOYEE_KEYS : [...SCENARIO_IGNORED_EMPLOYEE_KEYS, ...LOCAL_CLOCK_EMPLOYEE_KEYS];
  const hidden = localClocks ? new Set<string>() : localOnlyShiftIds(input);
  return {
    employees: input.employees
      .map(person => Object.fromEntries(Object.entries(person).filter(([key]) => !ignored.includes(key))))
      .sort((a, b) => String(a.id).localeCompare(String(b.id))),
    shifts: input.shifts
      .filter(shift => !hidden.has(shift.id))
      .map(shift => ({ id: shift.id, segments: shift.segments }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/** Team and clocks with a person's local clock choices set aside; every other edit still counts. */
export function withoutLocalClockChoices(input: Pick<EscalaInput, "employees" | "shifts">) {
  const ignored: readonly string[] = [...LOCAL_CLOCK_EMPLOYEE_KEYS, "manualShiftByDate", "originalShiftIds"];
  const hidden = localOnlyShiftIds(input);
  return {
    employees: input.employees.map(person => Object.fromEntries(Object.entries(person).filter(([key]) => !ignored.includes(key)))),
    shifts: input.shifts.filter(shift => !hidden.has(shift.id)),
  };
}

/** Stable calculation inputs only: display labels and trusted published context do not invalidate proposals. */
function scenarioFingerprint(input: EscalaInput, localClocks = false): string {
  const policy = Object.fromEntries(Object.entries(input.policy).filter(([key]) => !["source", "reviewedBy", "reviewed"].includes(key)));
  const scenario = {
    mode: input.generationMode ?? "DAYS_AND_HOURS",
    hours: input.defaultWeeklyHours,
    ...(input.periodMode ? { periodMode: input.periodMode } : {}),
    restRulesVersion: input.restRulesVersion,
    startDate: input.startDate,
    endDate: input.endDate,
    scheduleWorkbookDates: input.scheduleWorkbookDates,
    scheduleWorkbookLegacyPrefixOmitted: input.scheduleWorkbookLegacyPrefixOmitted,
    ...(input.trainingTransfers?.length ? { trainingTransfers: input.trainingTransfers } : {}),
    ...(input.planningWeekStartsOn === "SUNDAY" ? { planningWeekStartsOn: "SUNDAY" } : {}),
    closing: storeClosingMinutes(input),
    policy,
    mixed42Sectors: input.defaultWeeklyHours === 42 ? [...(input.mixed42Sectors ?? [])].sort() : [],
    movementPriorities: input.movementPriorities,
    ...scenarioIdentity(input, localClocks),
    demands: input.demands.filter(demand => !demand.estimated).map(demand => Object.fromEntries(Object.entries(demand).filter(([key]) => key !== "id"))),
  };
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([, entry]) => entry !== undefined)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, entry]) => [key, canonical(entry)]),
          )
        : value;
  let first = 2166136261,
    second = 5381;
  for (const character of JSON.stringify(canonical(scenario))) {
    first = Math.imul(first ^ character.charCodeAt(0), 16777619) >>> 0;
    second = (Math.imul(second, 33) ^ character.charCodeAt(0)) >>> 0;
  }
  return `generation-v1:${first.toString(16).padStart(8, "0")}${second.toString(16).padStart(8, "0")}`;
}

export function generationScenarioBasis(input: EscalaInput): string {
  return scenarioFingerprint(withoutSaturdayClocks(operationalEscalaInput(input)));
}

/** Exact legacy fingerprints remain usable without re-generating unchanged references. */
export function matchesGenerationScenarioBasis(input: EscalaInput): boolean {
  const operational = operationalEscalaInput(input);
  // Older bases counted the administrative team or the automatic Saturday clock.
  const views = [...new Set([withoutSaturdayClocks(operational), operational, input])];
  // Proposals prepared before manual clocks became local adjustments keep their older basis.
  return [false, true].some(localClocks => views.some(view => input.generationBasis === scenarioFingerprint(view, localClocks)));
}

/** HOURS_ONLY can change only the clock of an unlocked WORK cell, never its existence or classification. */
export function matchesHoursOnlyAssignments(
  previous: EscalaInput,
  next: EscalaInput,
  { officialFpre136EmployeeIds, protectedDays }: { officialFpre136EmployeeIds?: readonly string[]; protectedDays?: ReadonlySet<string> } = {},
): boolean {
  if (previous.generationMode !== "HOURS_ONLY") return true;
  if (previous.assignments.length !== next.assignments.length) return false;
  const records = new Map(next.assignments.map(day => [assignmentKey(day), day]));
  const people = new Map(next.employees.map(person => [person.id, person]));
  const imported = fpre136ClockPolicy(next, officialFpre136EmployeeIds).matchingEmployeeIds;
  const reducedClocks = savedReducedClocks(previous);
  const entryOnly = usesEntryOnlyClockProfile(previous);
  const beforeShifts = new Map(entryOnly ? previous.shifts.map(shift => [shift.id, shift.segments]) : []);
  const afterShifts = new Map(next.shifts.map(shift => [shift.id, shift]));
  return previous.assignments.every(day => {
    const key = assignmentKey(day);
    const proposed = records.get(key);
    if (day.kind === "ABSENCE" || day.locked || protectedDays?.has(key)) {
      return (
        proposed?.kind === day.kind &&
        proposed.locked === day.locked &&
        proposed.shiftId === day.shiftId &&
        proposed.absenceSource === day.absenceSource &&
        proposed.absenceReason === day.absenceReason &&
        proposed.monthlyCarry === day.monthlyCarry &&
        proposed.carriedHolidayRest === day.carriedHolidayRest
      );
    }
    const person = people.get(day.employeeId);
    if (person && hasPreparedReducedClock(person) && day.kind === "WORK") {
      return proposed?.kind === day.kind && proposed.locked === day.locked && proposed.shiftId === day.shiftId;
    }
    const dated = person && (manualShiftAt(person, day.date) ?? reducedClocks.get(day.employeeId)?.[day.date]);
    const stable = dated ?? (person?.fixedImportedShiftId && person.shiftIds.includes(person.fixedImportedShiftId) ? person.fixedImportedShiftId : undefined);
    if (entryOnly && day.kind === "WORK") {
      const before = beforeShifts.get(day.shiftId ?? ""),
        after = afterShifts.get(proposed?.shiftId ?? "")?.segments;
      if (
        !before ||
        !after ||
        before.length !== after.length ||
        before.some((part, index) => part.kind !== after[index].kind || part.end !== after[index].end || (index > 0 && part.start !== after[index].start))
      )
        return false;
    }
    if (proposed?.kind !== day.kind || proposed.locked !== day.locked) return false;
    if (day.kind !== "WORK") return proposed.shiftId === day.shiftId;
    if (!stable || proposed.shiftId === stable) return true;
    return Boolean(!dated && person && imported.has(person.id) && matchesImportedClockAlias(person, stable, proposed.shiftId, afterShifts));
  });
}

/** References are not attendance: absence-only inputs must not acquire fictitious workdays. */
export function isHoursReferenceOnly(input: EscalaInput): boolean {
  if (input.generationMode !== "HOURS_ONLY") return false;
  const included = new Set(input.employees.filter(isEscalaPlanningParticipant).map(person => person.id));
  const history = workbookHistoryDates(input);
  return !input.assignments.some(day => !history.has(day.date) && included.has(day.employeeId) && ["WORK", "DUTY", "OFF"].includes(day.kind));
}

/** Necessary weekly capacity check, not a promise of a feasible roster or daily presence.
 * Uses only complete active planning weeks without holidays/absences; the final solver
 * still checks intershift rest, coverage, individual restrictions and actual dates.
 */
function referenceCanMeetWeek(input: EscalaInput, person: EscalaEmployee, days: string[], shifts: Map<string, EscalaShift>, maximumDays: number): boolean {
  const target = effectiveWeeklyMinutes(person, days[0], input);
  const fixed = new Set(person.fixedOffDays);
  const closed = new Set(input.policy.closedDates);
  const mixed = usesMixed42Week(input, person, days[0]);
  const durations = (ids: string[]) => [
    ...new Set(
      ids.flatMap(id => {
        const shift = shifts.get(id);
        if (!shift) return [];
        const duration = shift.segments.reduce((total, part) => total + (part.kind === "BREAK" ? 0 : part.end - part.start), 0);
        if (mixed && duration !== 480 && !(duration === 540 && isMixed42LongShift(shift))) return [];
        return [duration];
      }),
    ),
  ];
  const regularMinutes = durations(person.shiftIds);
  let reachable = new Map<number, Set<number>>([[0, new Set([0])]]);
  for (const day of days) {
    if (closed.has(day) || fixed.has(dayOfWeek(day))) continue;
    const assigned = manualShiftAt(person, day);
    // Dated overrides are specific to this day; the regular catalog is stable within the week.
    const minutes = assigned ? durations([assigned]) : regularMinutes;
    const next = new Map<number, Set<number>>();
    const add = (count: number, total: number) => {
      if (count > maximumDays || total > target) return;
      const totals = next.get(count) ?? new Set<number>();
      totals.add(total);
      next.set(count, totals);
    };
    for (const [count, totals] of reachable)
      for (const total of totals) {
        for (const duration of minutes) add(count + 1, total + duration);
        add(count, total);
      }
    reachable = next;
  }
  return reachable.get(5)?.has(target) === true || (maximumDays === 6 && reachable.get(6)?.has(target) === true);
}

/** Validate permitted clocks, without claiming daily presence or a published monthly roster. */
export function validateHoursReferences(rawInput: EscalaInput): EscalaValidation {
  const input = operationalEscalaInput(rawInput);
  const issues: EscalaIssue[] = manualShiftIssues(input),
    shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const weeks = planningWeekDates(input);
  const dates = weeks.map(week => week[0]);
  const holidays = new Set(input.policy.holidayDates);
  const absences = new Set(input.assignments.filter(day => day.kind === "ABSENCE").map(day => `${day.employeeId}\0${day.date}`));
  const closed = new Set([...input.policy.closedDates, ...input.assignments.filter(day => day.kind === "HOLIDAY").map(day => day.date)]);
  const calendarCodes = new Set(["CLOSED_DATE", "HOLIDAY_WORK", "CCT_SUNDAY_CERTIFICATE", "CCT_HOLIDAY_CERTIFICATE", "CCT_NIGHT_CERTIFICATE"]);
  const included = input.employees.filter(
    person => person.planningEnabled !== false && person.activeFrom <= input.endDate && (!person.activeUntil || person.activeUntil >= input.startDate),
  );
  if (input.needsRegeneration || !matchesGenerationScenarioBasis(rawInput))
    issues.push({
      code: "SCENARIO_OUTDATED",
      severity: "ERROR",
      message: "Prepare novamente as referências após alterar modo, jornada ou equipe antes de exportar.",
    });
  if (
    !included.some(
      person => effectiveScheduleMode(person) !== "UNTIMED" && effectiveScheduleMode(person) !== "MISSING" && person.shiftIds.some(id => shifts.has(id)),
    )
  ) {
    issues.push({
      code: "HOURS_REFERENCE_PENDING",
      severity: "ERROR",
      message: "Não há horários reais preparados para exportar. Informe uma referência para a equipe com jornada controlada.",
    });
  }
  if (!included.length)
    issues.push({ code: "ACTIVE_EMPLOYEES_PENDING", severity: "ERROR", message: "Inclua colaboradores com horário para preparar as referências." });
  for (const person of included) {
    const mode = effectiveScheduleMode(person);
    if (mode === "MISSING")
      issues.push({
        code: "EMPLOYEE_SHIFT_PENDING",
        severity: "WARNING",
        employeeId: person.id,
        message: "Este colaborador está sem horário informado e não tem referência para exportar. As referências reais dos demais permanecem disponíveis.",
      });
    if (mode === "UNTIMED" || mode === "MISSING") continue;
    if (!person.shiftIds.length)
      issues.push({
        code: "EMPLOYEE_SHIFT_PENDING",
        severity: "ERROR",
        employeeId: person.id,
        message: "Informe um horário de referência para este colaborador.",
      });
    // Do not require an exact full week across holidays, absences or partial employment.
    for (const week of weeks) {
      if (week.length !== 7) continue;
      if (
        week.some(
          day => day < person.activeFrom || (person.activeUntil && day > person.activeUntil) || holidays.has(day) || absences.has(`${person.id}\0${day}`),
        )
      )
        continue;
      const singleRest = canUseSingleRestDecemberWeek(input, person, week, day => closed.has(day));
      if (!referenceCanMeetWeek(input, person, week, shifts, singleRest ? 6 : 5)) {
        issues.push({
          code: "HOURS_WEEKLY_REFERENCE_INCOMPATIBLE",
          severity: "ERROR",
          employeeId: person.id,
          message: `As referências disponíveis não permitem completar ${effectiveWeeklyMinutes(person, week[0], input)} minutos semanais em ${singleRest ? "cinco ou seis dias" : "cinco dias"} na semana de ${week[0]}. Revise turnos, folgas fixas ou regime; nenhum dia foi criado.`,
        });
        break;
      }
    }
    for (const id of person.shiftIds) {
      if (person.manualShiftOverrides?.some(choice => choice.shiftId === id) && !person.manualShiftBaseIds?.includes(id)) continue;
      const shift = shifts.get(id);
      if (!shift) continue; // Input schema reports missing references before this branch.
      if (!fitsStoreClosing(shift, storeClosingMinutes(input)))
        issues.push({
          code: "STORE_CLOSING_EXCEEDED",
          severity: "ERROR",
          employeeId: person.id,
          message: `A referência termina após o fechamento (${storeClosingLabel(input)}). Confira o horário antes de exportar.`,
        });
      for (const date of dates) {
        if (manualShiftAt(person, date) && manualShiftAt(person, date) !== id) continue;
        try {
          const journey = workJourney({ employeeId: person.id, date, kind: "WORK", shiftId: id }, shift);
          issues.push(
            ...validateJourney(input, journey, undefined, usesMixed42Week(input, person, date), {
              person,
              fixedClock: shifts.get(person.fixedImportedShiftId ?? ""),
            }).filter(issue => !calendarCodes.has(issue.code)),
          );
        } catch {
          issues.push({
            code: "CIVIL_TIME_INVALID",
            severity: "ERROR",
            employeeId: person.id,
            message: "O horário de referência não pôde ser conferido. Revise entrada, intervalo e saída.",
          });
        }
      }
    }
  }
  issues.push({
    code: "HOURS_REFERENCES_ONLY",
    severity: "WARNING",
    message: "Somente referências de horários. Nenhuma folga, presença diária ou cobertura foi gerada; o arquivo não é uma escala mensal completa.",
  });
  const unique = [...new Map(issues.map(issue => [JSON.stringify([issue.code, issue.employeeId, issue.message]), issue])).values()];
  const reviewed = referenceNotices(unique);
  return { valid: !reviewed.some(issue => issue.severity === "ERROR"), readyToPublish: false, minimumCoverageMargin: null, summaries: [], issues: reviewed };
}
