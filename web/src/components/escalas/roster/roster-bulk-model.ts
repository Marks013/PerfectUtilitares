import { operationalDates } from "@/lib/escalas/dates";
import { isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { manualCalendarProtection } from "@/lib/escalas/roster/manual-roster-edit";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { applyRosterChanges, inspectRosterChanges, isFixedRosterRest, rosterWorkShift } from "./roster-model";

export type RosterBulkMode = "WORK" | "ABSENCE";

export function canSelectRosterBulkDay({
  input,
  person,
  date,
  assignment,
  mode,
  visible,
  protectedDates,
  managed = false,
  administrative = false,
}: {
  input: EscalaInput;
  person: EscalaEmployee;
  date: string;
  assignment?: EscalaAssignment;
  mode: RosterBulkMode;
  visible: ReadonlySet<string>;
  protectedDates: ReadonlySet<string>;
  /** Base Global absences cover a whole range, so folgas and official holidays inside it stay selectable. */
  managed?: boolean;
  /** Um dia sem marca de fixação não aparece fixado: o administrador pode lançar afastamento sobre ele. */
  administrative?: boolean;
}): boolean {
  if (
    input.generationMode === "HOURS_ONLY" ||
    !isEscalaPlanningParticipant(person) ||
    !visible.has(date) ||
    date < person.activeFrom ||
    (person.activeUntil && date > person.activeUntil)
  )
    return false;
  if (mode === "WORK") {
    if (protectedDates.has(date) || isFixedRosterRest(input, person, date)) return false;
    // Imported grids come filled with folgas: an unlocked folga may be turned into a workday on request.
    return !assignment || (assignment.kind === "OFF" && assignment.locked === false);
  }
  const open = assignment && (administrative ? assignment.locked !== true : assignment.locked === false);
  if (managed) {
    // The base keeps official holidays as they are and lets the absence win over folgas, locked or not.
    return (
      !assignment || assignment.kind === "OFF" || assignment.kind === "HOLIDAY" || Boolean(open && (assignment.kind === "WORK" || assignment.kind === "DUTY"))
    );
  }
  if (protectedDates.has(date)) return false;
  return !assignment || Boolean(open && (assignment.kind === "WORK" || assignment.kind === "DUTY" || assignment.kind === "OFF"));
}

export function prepareRosterBulkWork(
  input: EscalaInput,
  employeeId: string,
  dates: readonly string[],
): { input: EscalaInput; impact: ReturnType<typeof inspectRosterChanges> } {
  const chosen = [...new Set(dates)].sort();
  if (chosen.length < 2) throw new Error("Selecione pelo menos dois dias diferentes para marcar trabalho.");
  const person = input.employees.find(employee => employee.id === employeeId);
  if (!person) throw new Error("Selecione um colaborador incluído no planejamento.");
  const visible = new Set(operationalDates(input));
  const protectedDates = manualCalendarProtection(input);
  const existing = new Map(input.assignments.filter(day => day.employeeId === employeeId).map(day => [day.date, day]));
  const untimed = person.scheduleMode === "UNTIMED" || person.scheduleMode === "MISSING";
  const changes = chosen.map((date): EscalaAssignment => {
    if (!canSelectRosterBulkDay({ input, person, date, assignment: existing.get(date), mode: "WORK", visible, protectedDates })) {
      throw new Error("A seleção inclui um dia preenchido, protegido ou fora do período disponível. Nenhum dia foi alterado.");
    }
    if (untimed) return { employeeId, date, kind: "DUTY", locked: false };
    const shiftId = rosterWorkShift(input, person, date);
    if (!shiftId) throw new Error("Defina o horário vigente do colaborador antes de marcar trabalho nos dias selecionados.");
    return { employeeId, date, kind: "WORK", shiftId, locked: false };
  });
  const proposed = applyRosterChanges(input, changes);
  return { input: proposed, impact: inspectRosterChanges(input, proposed) };
}
