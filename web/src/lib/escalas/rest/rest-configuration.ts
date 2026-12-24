import { canonicalBranchCode } from "../branch/branch-code";
import { branchProfileOf } from "../branch/branch-profile";
import { addDays, dateRange, dayOfWeek, isDate, operationalDates, weekStart } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { withFixedRestSlots } from "./fixed-rest";
import { effectiveScheduleMode, hasFpre136FortyHourWeek } from "../imports/fpre136-schedule";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaIssue } from "../types";

/** Administrative branch parameter (legacy code 02 when absent), independent of holiday or employee settings. */
export function branchClosesOnSunday(input: Pick<EscalaInput, "branchCode" | "branchProfile">): boolean {
  return branchProfileOf(input).closesOnSunday;
}

export function hasFixedWeekendBranch(input: Pick<EscalaInput, "branchCode" | "branchName">): boolean {
  const branch = canonicalBranchCode(input.branchCode);
  if (branch !== "01" && branch !== "10") return false;
  const name = input.branchName.trim().toUpperCase();
  return (branch === "01" && name === "MATRIZ") || (branch === "10" && name === "ATACADO");
}

export function usesFixedWeekendProfile(input: Pick<EscalaInput, "branchCode" | "branchName" | "policy">): boolean {
  return input.policy.planningProfile === "FIXED_WEEKEND_ENTRY_ONLY" && !hasFixedWeekendBranch(input);
}

/** The suggested clock and the personal rest settings are independent in Matriz and Atacado. */
export function usesEntryOnlyClockProfile(input: Pick<EscalaInput, "branchCode" | "branchName" | "policy">): boolean {
  return input.policy.planningProfile === "FIXED_WEEKEND_ENTRY_ONLY" || hasFixedWeekendBranch(input);
}

/** Keep stored policy/approval hashes unchanged; only the solver's rest context loses the legacy preset. */
export function workerRestPolicy(input: Pick<EscalaInput, "branchCode" | "branchName" | "policy">): EscalaInput["policy"] {
  if (!hasFixedWeekendBranch(input) || !input.policy.planningProfile) return input.policy;
  const { planningProfile: _legacy, ...policy } = input.policy;
  return policy;
}

export const FIXED_WEEKEND_STANDARD_MARKS = ["07:36", "11:30", "13:30", "18:00"] as const;

export function usesFixedWeekendStandardClock(input: Pick<EscalaInput, "branchCode" | "branchName">, person: EscalaEmployee): boolean {
  if (!hasFixedWeekendBranch(input) || person.weeklyHoursMode !== "BRANCH" || person.journey || hasFpre136FortyHourWeek(person)) return false;
  const mode = effectiveScheduleMode(person);
  return mode === "TIMED" || (mode === undefined && Boolean((person.manualShiftBaseIds ?? person.shiftIds).length));
}

/** Apply the branch rule to the proposal's employee settings, never to stored assignments. */
export function applyFixedWeekendProfile(input: EscalaInput): EscalaInput {
  if (!usesFixedWeekendProfile(input)) return input;
  return {
    ...input,
    employees: input.employees.map(person =>
      isEscalaPlanningParticipant(person)
        ? withFixedRestSlots(person, [
            { enabled: true, weekday: 5 },
            { enabled: true, weekday: 6 },
          ])
        : person,
    ),
  };
}

export function fixedWeekendEditIssue(previous: EscalaInput, next: EscalaInput) {
  if (!usesFixedWeekendProfile(previous)) return undefined;
  const before = new Map(previous.assignments.map(day => [`${day.employeeId}\0${day.date}`, day]));
  const included = new Set(next.employees.filter(isEscalaPlanningParticipant).map(person => person.id));
  const closedDates = new Set(next.policy.closedDates);
  return next.assignments.find(day => {
    if (!included.has(day.employeeId)) return false;
    const old = before.get(`${day.employeeId}\0${day.date}`);
    if (old?.kind === day.kind) return false;
    const weekend = dayOfWeek(day.date) >= 5;
    return (day.kind === "OFF" && !weekend && !closedDates.has(day.date)) || ((day.kind === "WORK" || day.kind === "DUTY") && weekend);
  });
}

/** v3 generation/validation only. Historical revisions and personal settings stay intact. */
export function applyBranchRestCalendar(input: EscalaInput): EscalaInput {
  if ((input.restRulesVersion ?? 1) < 3 || !branchClosesOnSunday(input)) return input;
  // Include civil carry at either edge so a Saturday turn cannot occupy a closed Sunday.
  const carryStart = addDays(input.startDate, -1);
  const carryEnd = addDays(input.endDate, 1);
  const sundays = new Set(
    dateRange(isDate(carryStart) ? carryStart : input.startDate, isDate(carryEnd) ? carryEnd : input.endDate).filter(day => dayOfWeek(day) === 6),
  );
  const closedDates = [...new Set([...input.policy.closedDates, ...sundays])].sort();
  const demands = input.demands.filter(item => !(item.estimated === true && sundays.has(item.date)));
  if (JSON.stringify(closedDates) === JSON.stringify(input.policy.closedDates) && demands.length === input.demands.length) return input;
  return { ...input, policy: { ...input.policy, closedDates }, demands };
}

export function variableRestGroups(
  input: EscalaInput,
  person: EscalaEmployee,
  baseline: readonly EscalaAssignment[] = input.assignments,
  protectedDays?: ReadonlySet<string>,
): string[][][] {
  if (
    usesFixedWeekendProfile(input) ||
    (input.restRulesVersion ?? 1) < 3 ||
    input.generationMode === "HOURS_ONLY" ||
    person.planningEnabled === false ||
    person.offMode === "FIXED" ||
    person.offPattern === "CONSECUTIVE"
  )
    return [];
  const records = new Map(baseline.filter(item => item.employeeId === person.id).map(item => [item.date, item]));
  const holidays = new Set([...input.policy.holidayDates, ...(input.policy.paidHolidayDates ?? [])]);
  const closed = new Set(input.policy.closedDates);
  const weeks = new Map<string, string[]>();
  for (const day of dateRange(input.startDate, input.endDate)) {
    if (day < person.activeFrom || (person.activeUntil && day > person.activeUntil)) continue;
    const start = weekStart(day, input),
      days = weeks.get(start) ?? [];
    days.push(day);
    weeks.set(start, days);
  }
  const comparable = new Map<string, string[][]>();
  const visible = new Set(operationalDates(input));
  for (const days of weeks.values()) {
    // Padding dates retain weekly rules but cannot disguise a fixed visible month.
    if (days.length !== 7 || days.some(day => !visible.has(day))) continue;
    if (
      days.some(
        day =>
          holidays.has(day) ||
          (protectedDays?.has(`${person.id}\0${day}`) ?? records.get(day)?.locked) ||
          records.get(day)?.kind === "ABSENCE" ||
          records.get(day)?.kind === "HOLIDAY",
      )
    )
      continue;
    const imposed = [...new Set([...person.fixedOffDays, ...days.filter(day => closed.has(day)).map(dayOfWeek)])].sort();
    if (imposed.length >= 2) continue;
    const key = imposed.join(","),
      group = comparable.get(key) ?? [];
    group.push(days);
    comparable.set(key, group);
  }
  return [...comparable.values()].filter(group => group.length >= 2);
}

/** Independent check: repeated two-day patterns are not silently promoted to fixed arrangements. */
export function variableRestIssues(input: EscalaInput, protectedDays?: ReadonlySet<string>): EscalaIssue[] {
  const byPerson = new Map<string, Map<string, EscalaAssignment>>();
  for (const record of input.assignments) {
    const records = byPerson.get(record.employeeId) ?? new Map<string, EscalaAssignment>();
    records.set(record.date, record);
    byPerson.set(record.employeeId, records);
  }
  const issues: EscalaIssue[] = [];
  for (const person of input.employees) {
    const records = byPerson.get(person.id);
    if (!records) continue;
    for (const weeks of variableRestGroups(input, person, input.assignments, protectedDays)) {
      if (weeks.some(days => days.some(day => !records.has(day)))) continue;
      const shared = [0, 1, 2, 3, 4, 5, 6].filter(weekday =>
        weeks.every(days => days.some(day => dayOfWeek(day) === weekday && records.get(day)?.kind === "OFF")),
      );
      if (shared.length >= 2) {
        issues.push({
          code: "VARIABLE_REST_PATTERN_FIXED",
          severity: "ERROR",
          employeeId: person.id,
          date: weeks[0][0],
          message:
            "As duas folgas repetem os mesmos dias em todas as semanas comparáveis. Gere uma distribuição variável ou habilite explicitamente os dias fixos no cadastro. Bloqueios, afastamentos e feriados não foram alterados.",
        });
        break;
      }
    }
  }
  return issues;
}
