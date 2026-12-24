import { EscalaError, requireEscalaCapability, type EscalaActor } from "../access/access";
import { editClosedHolidayRest, type ClosedHolidayRestCommand } from "./holiday-rest-approval";
import { getEscala, saveEscala } from "../workspace/service";

export async function changeClosedHolidayRest(actor: EscalaActor, id: string, expectedRevision: number, command: ClosedHolidayRestCommand) {
  if (!actor.admin || actor.moduleSessionId)
    throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "Somente o administrador pode confirmar ou retirar esta exceção.");
  await requireEscalaCapability(actor, "settings.manage");
  const workspace = await getEscala(actor, id);
  if (workspace.revision !== expectedRevision) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O rascunho mudou. Recarregue a grade antes de confirmar.");
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra o planejamento como rascunho antes de alterar a exceção.");
  if (
    command.approved &&
    (workspace.workforce?.openEndedAbsenceEmployeeIds?.includes(command.employeeId) ||
      workspace.workforce?.legacyAbsenceDays?.some(([id, date]) => id === command.employeeId && date === command.date))
  )
    throw new EscalaError(422, "ESCALA_HOLIDAY_REST_INELIGIBLE", "A data está protegida por um afastamento na Base Global.");
  const input = editClosedHolidayRest(workspace.input, command);
  return saveEscala(actor, id, expectedRevision, input, false, { holidayRest: command });
}
