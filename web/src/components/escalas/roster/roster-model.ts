import { applySaturdayClocks, isSaturdayClockDay } from "@/lib/escalas/rest/saturday-clock";
import { isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { sameDraft } from "../plan/draft-persistence";
import { closedHolidayDates } from "@/lib/escalas/calendar/calendar";
import { buildCoveragePresence } from "@/lib/escalas/staffing/coverage-presence";
import { addDays, dayOfWeek, isDate, operationalDates, planningWeekDates } from "@/lib/escalas/dates";
import { fixedRestSlots, withFixedRestSlots } from "@/lib/escalas/rest/fixed-rest";
import { holidayRestDates, manualHolidayRestMessage } from "@/lib/escalas/holidays/holiday-rest";
import { usesMixed42Week } from "@/lib/escalas/validation/labor-rules";
import { assertManualWorkProtection } from "@/lib/escalas/roster/manual-roster-edit";
import { preparedShiftSignature } from "@/lib/escalas/generation/preparation";
import { branchClosesOnSunday, usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import { manualShiftAt } from "@/lib/escalas/shift-catalog/manual-override";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaIssue } from "@/lib/escalas/types";
import { validateEscala } from "@/lib/escalas/validation/validation";
import { validateCoverage } from "@/lib/escalas/validation/validation-time";

export type RosterDay = { employeeId: string; date: string };
type RosterCoverageIssue = EscalaIssue & { sector: string };
const key = (day: RosterDay) => `${day.employeeId}:${day.date}`;

/** A confirmed edit remains undoable across autosave acknowledgements; real scenario changes invalidate it. */
export function isCurrentRosterChange(applied: EscalaInput, current: EscalaInput): boolean {
  return sameDraft({ ...applied, needsRegeneration: false }, { ...current, needsRegeneration: false });
}

export function rosterShiftOptions(shifts: EscalaInput["shifts"], employee: EscalaEmployee, date: string) {
  const manual = employee.manualShiftByDate?.[date] ?? manualShiftAt(employee, date);
  const allowed = manual ? [manual] : (employee.manualShiftBaseIds ?? employee.shiftIds);
  return shifts.filter(shift => allowed.includes(shift.id));
}

/** Restore work with this employee's clock, never a colleague's clock or an arbitrary variant. */
export function rosterWorkShift(input: EscalaInput, person: EscalaEmployee, date: string, preferred?: string) {
  const choices = rosterShiftOptions(input.shifts, person, date);
  const allowed = new Map(choices.map(shift => [shift.id, shift]));
  if (choices.length === 1) return choices[0].id;
  const current = input.assignments.find(day => day.employeeId === person.id && day.date === date && day.kind === "WORK");
  if (current?.shiftId && allowed.has(current.shiftId)) return current.shiftId;
  if (preferred && usesMixed42Week(input, person, date) && allowed.has(preferred)) return preferred;
  if (person.fixedImportedShiftId && allowed.has(person.fixedImportedShiftId)) return person.fixedImportedShiftId;
  const existing = new Map<string, string>();
  for (const day of input.assignments) {
    if (day.employeeId !== person.id || day.kind !== "WORK" || !day.shiftId || person.manualShiftByDate?.[day.date] || manualShiftAt(person, day.date))
      continue;
    const shift = allowed.get(day.shiftId);
    if (shift) existing.set(preparedShiftSignature(shift), shift.id);
  }
  if (existing.size === 1) return existing.values().next().value;
  return choices.length && new Set(choices.map(preparedShiftSignature)).size === 1 ? choices[0].id : undefined;
}

export function canEditBranchRosterDay(assignment: EscalaAssignment) {
  return assignment.kind === "WORK" || assignment.kind === "OFF" || assignment.kind === "DUTY";
}

export function isFixedRosterRest(input: EscalaInput, person: EscalaEmployee, date: string) {
  const weekday = dayOfWeek(date);
  return (
    fixedRestSlots(person).some(slot => slot.enabled && slot.weekday === weekday) ||
    (weekday === 6 && branchClosesOnSunday(input)) ||
    (weekday >= 5 && usesFixedWeekendProfile(input))
  );
}

export function rosterFixedRestOption(
  input: EscalaInput,
  person: EscalaEmployee,
  date: string,
  branchScoped = false,
): { employee: EscalaEmployee; replacements: EscalaAssignment[]; message?: never } | { employee?: never; replacements?: never; message: string } | null {
  const scope = operationalDates(input);
  const selected = input.assignments.find(day => day.employeeId === person.id && day.date === date);
  if (
    input.generationMode === "HOURS_ONLY" ||
    usesFixedWeekendProfile(input) ||
    !scope.includes(date) ||
    !isEscalaPlanningParticipant(person) ||
    (person.activeFrom && date < person.activeFrom) ||
    (person.activeUntil && date > person.activeUntil) ||
    holidayRestDates(input).has(date) ||
    (selected && (selected.kind === "ABSENCE" || selected.kind === "HOLIDAY" || (branchScoped && !canEditBranchRosterDay(selected))))
  )
    return null;
  const weekday = dayOfWeek(date);
  const slots = fixedRestSlots(person);
  if (slots.some(slot => slot.enabled && slot.weekday === weekday)) return { message: "Este dia da semana já é uma folga fixa." };
  const index = slots.findIndex(slot => !slot.enabled && slot.weekday === weekday);
  const empty = index === -1 ? slots.findIndex(slot => !slot.enabled && slot.weekday === null) : index;
  const available = empty === -1 ? slots.findIndex(slot => !slot.enabled) : empty;
  if (available === -1) return { message: "Os dois dias fixos já foram definidos. Para substituir um deles, abra as folgas semanais do colaborador." };
  if (branchClosesOnSunday(input) && new Set([6, weekday, ...person.fixedOffDays]).size > 2) {
    return { message: "O domingo fechado já conta como uma folga. Para alterar a outra folga fixa, abra as folgas semanais do colaborador." };
  }
  const week =
    planningWeekDates(input)
      .find(days => days.includes(date))
      ?.filter(day => scope.includes(day)) ?? [];
  const closed = closedHolidayDates(input);
  const rests = new Set(week.filter(day => dayOfWeek(day) === 6 && (branchClosesOnSunday(input) || closed.has(day))));
  for (const day of input.assignments) {
    if (day.employeeId === person.id && day.kind === "OFF" && week.includes(day.date)) rests.add(day.date);
  }
  const mustReplace = !rests.has(date) && rests.size >= 2;
  const replacements: EscalaAssignment[] = [];
  if (mustReplace) {
    if (rests.size > 2) return { message: "Esta semana já tem mais de duas folgas. Revise os dias antes de fixar uma nova folga." };
    const protectedDates = new Set([...holidayRestDates(input), ...closed, ...input.policy.closedDates]);
    const untimed = person.scheduleMode === "UNTIMED" || person.scheduleMode === "MISSING";
    for (const day of input.assignments) {
      if (
        day.employeeId !== person.id ||
        day.kind !== "OFF" ||
        !rests.has(day.date) ||
        (branchScoped && !canEditBranchRosterDay(day)) ||
        protectedDates.has(day.date) ||
        isFixedRosterRest(input, person, day.date) ||
        (person.activeFrom && day.date < person.activeFrom) ||
        (person.activeUntil && day.date > person.activeUntil)
      )
        continue;
      if (untimed) replacements.push({ employeeId: person.id, date: day.date, kind: "DUTY", locked: day.locked });
      else {
        const shiftId = rosterWorkShift(input, person, day.date);
        if (shiftId) replacements.push({ employeeId: person.id, date: day.date, kind: "WORK", shiftId, locked: day.locked });
      }
    }
    if (!replacements.length)
      return { message: "Esta semana já tem duas folgas e nenhuma pode ser substituída com segurança. Confira as folgas semanais e o horário do colaborador." };
  }
  slots[available] = { enabled: true, weekday };
  return { employee: withFixedRestSlots(person, slots), replacements: replacements.sort((a, b) => a.date.localeCompare(b.date)) };
}

export function applyRosterFixedRest(input: EscalaInput, employeeId: string, date: string, replacementDate?: string, branchScoped = false) {
  const person = input.employees.find(employee => employee.id === employeeId);
  const option = person && rosterFixedRestOption(input, person, date, branchScoped);
  if (!option?.employee) throw new Error(option?.message ?? "Não é possível fixar a folga neste dia.");
  const fixed = option.employee;
  const replacement = option.replacements.find(day => day.date === replacementDate);
  if (option.replacements.length ? !replacement : replacementDate !== undefined) {
    throw new Error("Escolha uma folga móvel desta semana para substituir. Nenhum dia foi alterado.");
  }
  const previous = input.assignments.find(day => day.employeeId === employeeId && day.date === date);
  const next = applyRosterChanges(
    input,
    [{ employeeId, date, kind: "OFF", locked: previous ? previous.locked : false }, ...(replacement ? [replacement] : [])],
    false,
    true,
  );
  return { ...next, employees: next.employees.map(employee => (employee.id === employeeId ? fixed : employee)) };
}

/** An explicit manual edit can correct a cell and keep its protection during generation. */
export function applyRosterChanges(input: EscalaInput, changes: EscalaAssignment[], canUnlock = false, manualEdit = false): EscalaInput {
  const assignments = new Map(input.assignments.map(day => [key(day), day]));
  const employees = new Map(input.employees.map(person => [person.id, person]));
  const holidays = holidayRestDates(input);
  for (const next of changes) {
    const person = employees.get(next.employeeId);
    if (!person || !isEscalaPlanningParticipant(person)) throw new Error("Selecione um colaborador incluído no planejamento.");
    if (
      !isDate(next.date) ||
      next.date < input.startDate ||
      next.date > input.endDate ||
      (person.activeFrom && next.date < person.activeFrom) ||
      (person.activeUntil && next.date > person.activeUntil)
    ) {
      throw new Error("O dia precisa pertencer ao período de planejamento e ao vínculo do colaborador.");
    }
    const previous = assignments.get(key(next));
    assertManualWorkProtection(previous, next);
    if (next.kind === "OFF" && previous?.kind !== "OFF" && holidays.has(next.date)) {
      throw new Error(manualHolidayRestMessage);
    }
    const preservesProtection = manualEdit && previous && previous.locked === next.locked && canEditBranchRosterDay(previous) && canEditBranchRosterDay(next);
    if (previous?.locked && !preservesProtection && (previous.kind !== next.kind || previous.shiftId !== next.shiftId || (!next.locked && !canUnlock))) {
      throw new Error("Esta decisão está bloqueada. Um aprovador precisa desbloqueá-la e salvar antes de alterar o dia.");
    }
    const untimed = person.scheduleMode === "UNTIMED" || person.scheduleMode === "MISSING";
    if (untimed && next.kind === "WORK") throw new Error("Colaborador sem horário definido: planeje presença diária sem atribuir horas fictícias.");
    if (!untimed && next.kind === "DUTY") throw new Error("Selecione um horário permitido para este colaborador.");
    const unlockOnly = canUnlock && previous?.locked === true && next.locked === false && previous.kind === next.kind && previous.shiftId === next.shiftId;
    if (
      next.kind === "WORK" &&
      !unlockOnly &&
      !rosterShiftOptions(input.shifts, person, next.date).some(shift => shift.id === next.shiftId) &&
      !isSaturdayClockDay(person, next, new Map(input.shifts.map(shift => [shift.id, shift])))
    ) {
      throw new Error("A troca exige um horário permitido para o colaborador de destino. Escolha outro turno ou ajuste as alternativas da equipe.");
    }
    assignments.set(key(next), { ...next, ...(next.kind === "WORK" ? {} : { shiftId: undefined }) });
  }
  const edited = new Set(changes.filter(change => change.kind === "WORK").map(key));
  return applySaturdayClocks({ ...input, assignments: [...assignments.values()] }, day => edited.has(key(day)));
}

/** Exchange a rest and a work decision; keep each person's own working hours. */
export function swapRosterDays(
  input: EscalaInput,
  first: RosterDay,
  second: RosterDay,
  { branchScoped = false }: { branchScoped?: boolean } = {},
): EscalaInput {
  if (key(first) === key(second)) throw new Error("Escolha outro colaborador ou outra data para trocar.");
  const assignments = new Map(input.assignments.map(day => [key(day), day]));
  const before = assignments.get(key(first));
  const after = assignments.get(key(second));
  if (!before || !after) throw new Error("Defina os dois dias antes de realizar a troca.");
  if (before.kind === "ABSENCE" || after.kind === "ABSENCE")
    throw new Error("Ausências não são transferidas entre colaboradores. Ajuste a informação individualmente quando houver correção real.");
  if (branchScoped && (!canEditBranchRosterDay(before) || !canEditBranchRosterDay(after))) {
    throw new Error("Escolha dois dias registrados e liberados para edição pela filial.");
  }
  const work = before.kind === "OFF" ? after : before,
    rest = before.kind === "OFF" ? before : after;
  if (rest.kind !== "OFF" || (work.kind !== "WORK" && work.kind !== "DUTY")) {
    throw new Error("Para trocar folgas, escolha um dia de trabalho e um dia de folga.");
  }
  const person = input.employees.find(employee => employee.id === rest.employeeId);
  if (!person) throw new Error("Selecione um colaborador incluído no planejamento.");
  if (isFixedRosterRest(input, person, rest.date) || holidayRestDates(input).has(rest.date) || input.policy.closedDates.includes(rest.date)) {
    throw new Error("Folgas fixas e feriados não entram na troca rápida. Ajuste as folgas semanais primeiro.");
  }
  const untimed = person.scheduleMode === "UNTIMED" || person.scheduleMode === "MISSING";
  const shiftId = untimed ? undefined : rosterWorkShift(input, person, rest.date, work.employeeId === rest.employeeId ? work.shiftId : undefined);
  if (!untimed && !shiftId)
    throw new Error("Não há um único horário permitido para retomar o trabalho. Defina o horário do colaborador antes de trocar a folga.");
  return applyRosterChanges(
    input,
    [
      { employeeId: work.employeeId, date: work.date, kind: "OFF", locked: branchScoped ? work.locked : work.locked === true },
      {
        employeeId: rest.employeeId,
        date: rest.date,
        ...(untimed ? { kind: "DUTY" } : { kind: "WORK", shiftId }),
        locked: branchScoped ? rest.locked : rest.locked === true,
      },
    ],
    false,
    true,
  );
}

/** Check only relevant dates/sectors while retaining every colleague who can cover those intervals. */
function rosterCoverageIssues(input: EscalaInput, dates: string[], sector?: string): RosterCoverageIssue[] {
  const days = new Set(dates);
  const demands = input.demands.filter(demand => days.has(demand.date) && (!sector || demand.sector === sector));
  if (!demands.length) return [];
  const presence = buildCoveragePresence(input);
  return [...new Set(demands.map(demand => demand.sector))].flatMap(value =>
    validateCoverage({ ...input, demands: demands.filter(demand => demand.sector === value) }, presence)
      .issues.filter(issue => issue.code === "COVERAGE_DEFICIT" || issue.code === "ESTIMATED_COVERAGE_GAP")
      .map(issue => ({ ...issue, sector: value })),
  );
}

function relevantIssues(input: EscalaInput, employeeIds: Set<string>, dates: string[], sectors: Set<string>) {
  const local = {
    ...input,
    employees: input.employees.filter(person => employeeIds.has(person.id)),
    assignments: input.assignments.filter(day => employeeIds.has(day.employeeId)),
    demands: [],
  };
  const employeeIssues = validateEscala(local).issues.filter(issue => issue.employeeId || issue.code === "INPUT_INVALID");
  const coverageIssues = rosterCoverageIssues(input, dates).filter(issue => sectors.has(issue.sector));
  return { issues: [...employeeIssues, ...coverageIssues], coverageIssues };
}

/** Revalidate affected employees across week/month boundaries and their exact coverage intervals, not the whole branch. */
export function inspectRosterChanges(previous: EscalaInput, next: EscalaInput, fixedRestEmployeeId?: string) {
  const before = new Map(previous.assignments.map(day => [key(day), day]));
  const changed = next.assignments.filter(day => {
    const old = before.get(key(day));
    return old?.kind !== day.kind || old?.shiftId !== day.shiftId || Boolean(old?.locked) !== Boolean(day.locked);
  });
  const employeeIds = new Set(changed.map(day => day.employeeId));
  if (fixedRestEmployeeId) employeeIds.add(fixedRestEmployeeId);
  const dates = [...new Set(changed.flatMap(day => [day.date, addDays(day.date, 1)]))];
  const sectors = new Set(next.employees.filter(person => employeeIds.has(person.id)).map(person => person.sector));
  const baseline = relevantIssues(previous, employeeIds, dates, sectors);
  const result = relevantIssues(next, employeeIds, dates, sectors);
  const issueKey = (issue: EscalaIssue) => `${issue.code}:${issue.employeeId ?? ""}:${issue.date ?? ""}:${issue.message}`;
  const existingErrors = new Set(baseline.issues.filter(issue => issue.severity === "ERROR").map(issueKey));
  return {
    ...result,
    changedDays: changed.length,
    newErrors: result.issues.filter(issue => issue.severity === "ERROR" && !existingErrors.has(issueKey(issue))),
  };
}
