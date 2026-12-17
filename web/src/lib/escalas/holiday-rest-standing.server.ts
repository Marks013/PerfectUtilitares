import { EscalaError, requireEscalaCapability, type EscalaActor } from "./access";
import { operationalClosedHolidayDates } from "./calendar";
import { operationalDates } from "./dates";
import { canApproveClosedHolidayRest } from "./holiday-rest-approval";
import { changeClosedHolidayRest } from "./holiday-rest-approval.server";
import { getEscala, saveEscala } from "./service";
import type { EscalaWorkspace } from "./types";

export type StandingHolidayRestCommand = { employeeId: string; enabled: boolean };

/**
 * Turns the standing authorization on or off for one person in an open draft. Each step reuses the single-day
 * confirmation, so every existing guard applies (administrator, rollout switch, current holidays, no holiday work,
 * Base Global absences). Dates that cannot be confirmed are reported and left unchanged.
 */
export async function setStandingHolidayRest(actor: EscalaActor, id: string, expectedRevision: number, command: StandingHolidayRestCommand) {
  if (!actor.admin || actor.moduleSessionId) throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "Somente o administrador pode liberar ou retirar a folga permanente em feriado.");
  await requireEscalaCapability(actor, "settings.manage");
  if (command.enabled && process.env.ESCALAS_HOLIDAY_REST_WRITES === "0")
    throw new EscalaError(409, "ESCALA_HOLIDAY_REST_WRITES_PAUSED", "A liberação da folga em feriado está temporariamente indisponível. O planejamento não foi alterado.");
  let workspace: EscalaWorkspace = await getEscala(actor, id);
  if (workspace.revision !== expectedRevision) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O rascunho mudou. Recarregue a grade antes de continuar.");
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra o planejamento como rascunho antes de alterar a liberação.");
  const person = workspace.input.employees.find(item => item.id === command.employeeId);
  if (!person) throw new EscalaError(404, "ESCALA_EMPLOYEE_NOT_FOUND", "A pessoa não está neste planejamento.");
  if ((person.holidayRestStanding === true) !== command.enabled) {
    const { holidayRestStanding: _previous, ...rest } = person;
    const employees = workspace.input.employees.map(item => item.id === person.id ? (command.enabled ? { ...rest, holidayRestStanding: true } : rest) : item);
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
