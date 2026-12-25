import { EscalaError, requireEscalaCapability, type EscalaActor } from "../access/access";
import { operationalClosedHolidayDates } from "../calendar/calendar";
import { operationalDates } from "../dates";
import { and, db } from "@/lib/db";
import { isEscalaPlanningParticipant } from "../roster/eligibility";
import { canApproveClosedHolidayRest, editClosedHolidayRest, ignoresHolidayRestApproval, type ClosedHolidayRestCommand } from "./holiday-rest-approval";
import { changeClosedHolidayRest } from "./holiday-rest-approval.server";
import { requireCurrentMunicipalHolidays } from "./municipal-holiday-projection.server";
import { getEscala, saveEscala } from "../workspace/service";
import type { EscalaWorkspace } from "../types";

export type StandingHolidayRestCommand = { employeeId: string; enabled: boolean };

/**
 * Turns the standing authorization on or off for one person in an open draft. Each step reuses the single-day
 * confirmation, so every existing guard applies (administrator, rollout switch, current holidays, no holiday work,
 * Base Global absences). Dates that cannot be confirmed are reported and left unchanged.
 */
export async function setStandingHolidayRest(actor: EscalaActor, id: string, expectedRevision: number, command: StandingHolidayRestCommand) {
  if (!actor.admin || actor.moduleSessionId)
    throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "Somente o administrador pode liberar ou retirar a folga permanente em feriado.");
  await requireEscalaCapability(actor, "settings.manage");
  if (command.enabled && process.env.ESCALAS_HOLIDAY_REST_WRITES === "0")
    throw new EscalaError(
      409,
      "ESCALA_HOLIDAY_REST_WRITES_PAUSED",
      "A liberação da folga em feriado está temporariamente indisponível. O planejamento não foi alterado.",
    );
  let workspace: EscalaWorkspace = await getEscala(actor, id);
  if (workspace.revision !== expectedRevision) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O rascunho mudou. Recarregue a grade antes de continuar.");
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra o planejamento como rascunho antes de alterar a liberação.");
  const person = workspace.input.employees.find(item => item.id === command.employeeId);
  if (!person) throw new EscalaError(404, "ESCALA_EMPLOYEE_NOT_FOUND", "A pessoa não está neste planejamento.");
  if ((person.holidayRestStanding === true) !== command.enabled) {
    const { holidayRestStanding: _previous, ...rest } = person;
    const employees = workspace.input.employees.map(item => (item.id === person.id ? (command.enabled ? { ...rest, holidayRestStanding: true } : rest) : item));
    workspace = await saveEscala(actor, id, workspace.revision, { ...workspace.input, employees });
  }
  const closed = operationalClosedHolidayDates(workspace.input);
  const skipped: string[] = [];
  for (const date of operationalDates(workspace.input).filter(day => closed.has(day))) {
    const saved = workspace.input.assignments.find(day => day.employeeId === person.id && day.date === date);
    if (command.enabled ? saved?.holidayRestApproved || !canApproveClosedHolidayRest(workspace.input, person.id, date) : !saved?.holidayRestApproved) continue;
    try {
      workspace = await changeClosedHolidayRest(actor, id, workspace.revision, { employeeId: person.id, date, approved: command.enabled });
    } catch (error) {
      if (!(error instanceof EscalaError) || error.status >= 500 || error.code === "ESCALA_STALE_REVISION") throw error;
      skipped.push(date);
    }
  }
  return { workspace, skippedDates: skipped };
}

/**
 * Same decision for everyone in the draft, or only for the people selected on screen. The standing flags change in one save and every
 * confirmation in a second one, so a team of 100 costs two revisions instead of hundreds. Each confirmation still
 * has to pass the single-day rules; days that cannot be confirmed are counted and reported, not forced.
 */
export async function setStandingHolidayRestAll(actor: EscalaActor, id: string, expectedRevision: number, enabled: boolean, employeeIds?: string[]) {
  if (!actor.admin || actor.moduleSessionId)
    throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "Somente o administrador pode liberar ou retirar a folga permanente em feriado.");
  await requireEscalaCapability(actor, "settings.manage");
  if (enabled && process.env.ESCALAS_HOLIDAY_REST_WRITES === "0")
    throw new EscalaError(
      409,
      "ESCALA_HOLIDAY_REST_WRITES_PAUSED",
      "A liberação da folga em feriado está temporariamente indisponível. O planejamento não foi alterado.",
    );
  let workspace: EscalaWorkspace = await getEscala(actor, id);
  if (workspace.revision !== expectedRevision) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O rascunho mudou. Recarregue a grade antes de continuar.");
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra o planejamento como rascunho antes de alterar a liberação.");
  const chosen = employeeIds && new Set(employeeIds);
  const team = workspace.input.employees.filter(person => isEscalaPlanningParticipant(person) && (!chosen || chosen.has(person.id)));
  const changing = new Set(team.filter(person => (person.holidayRestStanding === true) !== enabled).map(person => person.id));
  // The confirmations below refuse an outdated municipal calendar. Check it before the first save, so the team is not left half changed.
  if (enabled) {
    const closed = operationalClosedHolidayDates(workspace.input);
    await requireCurrentMunicipalHolidays(
      actor.tenantId,
      workspace.input,
      undefined,
      operationalDates(workspace.input).filter(day => closed.has(day)),
    );
  }
  if (changing.size) {
    const employees = workspace.input.employees.map(person => {
      if (!changing.has(person.id)) return person;
      const { holidayRestStanding: _previous, ...rest } = person;
      return enabled ? { ...rest, holidayRestStanding: true as const } : rest;
    });
    workspace = await saveEscala(actor, id, workspace.revision, { ...workspace.input, employees });
  }
  const closed = operationalClosedHolidayDates(workspace.input);
  // Dias em que a liberação não se aplica ao perfil não contam como confirmação que falhou.
  const dates = operationalDates(workspace.input).filter(day => closed.has(day) && !(enabled && ignoresHolidayRestApproval(workspace.input, day)));
  const worked =
    enabled && dates.length
      ? await db.orm.public.EscalaHolidayWorkHours.where(row =>
          and(row.tenantId.eq(actor.tenantId), row.workspaceId.eq(id), row.revision.lte(workspace.revision), row.date.in(dates)),
        )
          .orderBy(row => row.revision.desc())
          .select("employeeId", "date", "removed")
          .all()
      : [];
  const latest = new Map<string, boolean>();
  for (const row of worked) if (!latest.has(`${row.employeeId}\0${row.date}`)) latest.set(`${row.employeeId}\0${row.date}`, row.removed);
  const absences = workspace.workforce;
  const commands: ClosedHolidayRestCommand[] = [];
  let skipped = 0;
  for (const person of team)
    for (const date of dates) {
      const approved = workspace.input.assignments.find(day => day.employeeId === person.id && day.date === date)?.holidayRestApproved === true;
      if (approved === enabled) continue;
      if (
        enabled &&
        (!canApproveClosedHolidayRest(workspace.input, person.id, date) ||
          latest.get(`${person.id}\0${date}`) === false ||
          absences?.openEndedAbsenceEmployeeIds?.includes(person.id) ||
          absences?.legacyAbsenceDays?.some(([employeeId, day]) => employeeId === person.id && day === date))
      ) {
        skipped += 1;
        continue;
      }
      commands.push({ employeeId: person.id, date, approved: enabled });
    }
  if (commands.length)
    workspace = await saveEscala(actor, id, workspace.revision, commands.reduce(editClosedHolidayRest, workspace.input), false, { holidayRest: commands });
  return { workspace, people: changing.size, confirmedDays: commands.length, skippedDays: skipped };
}
