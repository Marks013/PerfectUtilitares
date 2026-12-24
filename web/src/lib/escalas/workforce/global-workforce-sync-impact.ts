import { assignmentKey } from "../roster/assignment-key";
import { refreshInformationalCoverage } from "../generation/automatic-coverage";
import { operationalDates } from "../dates";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { effectiveScheduleMode } from "../imports/fpre136-schedule";
import { generationScenarioBasis, isHoursReferenceOnly } from "../hours/hours-reference";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { isOperationallyReusable } from "../generation/roster-quality";
import type { EscalaInput, EscalaIssue } from "../types";
import { validateSavedEscala } from "../validation/validation";
import { workforceClock } from "./workforce-clock";
import { WorkforceDraftConflict } from "./workforce-conflict";

/** A new reference may change a clock, but cannot silently remove a scheduled workday. */
function restoreWorkDays(before: EscalaInput, projected: EscalaInput): EscalaInput {
  const people = new Map(projected.employees.map(person => [person.id, person]));
  const shifts = new Map(projected.shifts.map(shift => [shift.id, shift]));
  const days = new Map(projected.assignments.map(day => [assignmentKey(day), day]));
  const visible = new Set(operationalDates(projected));
  const blocked: { registration: string; date: string }[] = [];
  const restored = before.assignments.flatMap(day => {
    const key = assignmentKey(day);
    if (day.kind !== "WORK" || days.has(key)) return [];
    const person = people.get(day.employeeId);
    if (!person || day.date < person.activeFrom || (person.activeUntil && day.date > person.activeUntil)) return [];
    const clock = workforceClock(person, shifts) ?? (person.shiftIds.length === 1 ? shifts.get(person.shiftIds[0]) : undefined);
    const mode = effectiveScheduleMode(person);
    if (!visible.has(day.date) || !isEscalaPlanningParticipant(person) || mode === "UNTIMED" || mode === "MISSING" || day.locked !== false || !clock) {
      blocked.push({ registration: person.registration, date: day.date });
      return [];
    }
    return [[key, { ...day, shiftId: clock.id }] as const];
  });
  if (blocked.length) {
    const { registration } = blocked[0];
    const dates = blocked
      .filter(item => item.registration === registration)
      .map(item => item.date)
      .sort();
    throw new WorkforceDraftConflict("O horário novo conflita com um dia de trabalho já preenchido.", {
      reason: "PROTECTED_WORK",
      registration,
      date: dates[0],
      dates: dates.slice(0, 62),
    });
  }
  if (!restored.length) return projected;
  for (const [key, day] of restored) days.set(key, day);
  const assignments = before.assignments.flatMap(day => {
    const key = assignmentKey(day);
    const next = days.get(key);
    days.delete(key);
    return next ? [next] : [];
  });
  return { ...projected, assignments: [...assignments, ...days.values()] };
}

const issueKey = ({ code, employeeId, date, periodStart, periodEnd, referenceMinutes, message }: EscalaIssue) =>
  JSON.stringify([code, employeeId, date, periodStart, periodEnd, referenceMinutes, message]);

function pendingKeys(issues: readonly EscalaIssue[]) {
  return issues.flatMap(({ code, employeeId, date }) => (code === "DAY_PENDING" && employeeId && date ? [JSON.stringify([employeeId, date])] : []));
}

export type WorkforceEmploymentChange = {
  employeeId: string;
  registration: string;
  left: boolean;
  activeFrom?: string;
  activeUntil?: string;
  removedDays: number;
  firstDate?: string;
  lastDate?: string;
};

/** What the admission and dismissal dates take out of the draft, for the preview. No names: this also reaches the audit log. */
function employmentChanges(before: EscalaInput, next: EscalaInput): WorkforceEmploymentChange[] {
  const people = new Map(next.employees.map(person => [person.id, person]));
  const kept = new Set(next.assignments.map(assignmentKey));
  const removed = new Map<string, string[]>();
  for (const day of before.assignments) {
    const person = people.get(day.employeeId);
    if (kept.has(assignmentKey(day)) || (person && day.date >= person.activeFrom && (!person.activeUntil || day.date <= person.activeUntil))) continue;
    removed.set(day.employeeId, [...(removed.get(day.employeeId) ?? []), day.date]);
  }
  return before.employees.flatMap(old => {
    const person = people.get(old.id);
    const dates = removed.get(old.id)?.sort() ?? [];
    if (person && !dates.length) return [];
    return [
      {
        employeeId: old.id,
        registration: old.registration,
        left: !person,
        removedDays: dates.length,
        ...(person ? { activeFrom: person.activeFrom, ...(person.activeUntil ? { activeUntil: person.activeUntil } : {}) } : {}),
        ...(dates.length ? { firstDate: dates[0], lastDate: dates.at(-1) } : {}),
      },
    ];
  });
}

export function planWorkforceDraftUpdate(before: EscalaInput, projected: EscalaInput) {
  if (before === projected)
    return {
      input: before,
      impact: { addedEmployees: 0, removedEmployees: 0, updatedEmployees: 0, addedAbsences: 0, removedAbsences: 0, changedDays: 0, pendingDays: 0 },
    };
  const input = restoreWorkDays(before, projected);
  const previousPeople = new Map(before.employees.map(person => [person.id, person]));
  const currentPeople = new Map(input.employees.map(person => [person.id, person]));
  const previousDays = new Map(before.assignments.map(day => [assignmentKey(day), day]));
  const currentDays = new Map(input.assignments.map(day => [assignmentKey(day), day]));
  let addedEmployees = 0,
    updatedEmployees = 0,
    removedEmployees = 0;
  let addedAbsences = 0,
    removedAbsences = 0,
    changedDays = 0;
  for (const [id, person] of currentPeople) {
    const old = previousPeople.get(id);
    if (!old) addedEmployees++;
    else if (stableEscalaJson(old) !== stableEscalaJson(person)) updatedEmployees++;
  }
  for (const id of previousPeople.keys()) if (!currentPeople.has(id)) removedEmployees++;
  for (const [key, after] of currentDays) {
    const old = previousDays.get(key);
    if (stableEscalaJson(old) !== stableEscalaJson(after)) changedDays++;
    if (after.kind === "ABSENCE" && old?.kind !== "ABSENCE") addedAbsences++;
  }
  for (const [key, old] of previousDays) {
    const after = currentDays.get(key);
    if (!after) changedDays++;
    if (old.kind === "ABSENCE" && after?.kind !== "ABSENCE") removedAbsences++;
  }
  const beforeValidation = validateSavedEscala(before);
  const nextValidation = before === input ? beforeValidation : validateSavedEscala(input);
  const beforeIssues = beforeValidation.issues;
  const nextIssues = nextValidation.issues;
  if (input !== projected) {
    const priorErrors = new Set(beforeIssues.filter(issue => issue.severity === "ERROR").map(issueKey));
    const errors = nextIssues.filter(issue => issue.severity === "ERROR" && !priorErrors.has(issueKey(issue)));
    const [error] = errors;
    const dates = [...new Set(errors.flatMap(issue => (issue.employeeId === error.employeeId && issue.date ? [issue.date] : [])))].sort();
    if (error)
      throw new WorkforceDraftConflict("O horário novo causaria uma inconsistência na escala preenchida.", {
        reason: "NEW_RULE_VIOLATION",
        date: error.date,
        rule: error.code,
        ...(dates.length ? { dates: dates.slice(0, 62) } : {}),
        registration: error.employeeId ? currentPeople.get(error.employeeId)?.registration : undefined,
        condition: error.message.slice(0, 480),
      });
  }
  const beforePending = new Set(pendingKeys(beforeIssues));
  const pendingDays = pendingKeys(nextIssues).filter(key => !beforePending.has(key)).length;
  const reusable =
    before !== input &&
    !before.needsRegeneration &&
    !isHoursReferenceOnly(input) &&
    input.assignments.some(day => day.kind === "WORK" || day.kind === "DUTY") &&
    isOperationallyReusable(beforeValidation) &&
    isOperationallyReusable(nextValidation);
  const next = reusable ? refreshInformationalCoverage({ ...input, needsRegeneration: false, generationBasis: generationScenarioBasis(input) }) : input;
  const changes = employmentChanges(before, input);
  return {
    input: next,
    impact: {
      addedEmployees,
      removedEmployees,
      updatedEmployees,
      addedAbsences,
      removedAbsences,
      changedDays,
      pendingDays,
      ...(changes.length ? { employmentChanges: changes } : {}),
    },
  };
}
