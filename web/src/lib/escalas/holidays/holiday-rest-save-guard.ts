import { and, type Transaction } from "@/lib/db";
import { requireEscalaCapability, type EscalaActor } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { EscalaError } from "../errors";
import { editClosedHolidayRest, type ClosedHolidayRestCommand } from "./holiday-rest-approval";
import { requireCurrentMunicipalHolidays } from "./municipal-holiday-projection.server";
import { stableEscalaJson } from "../policy/operational-input-policy";
import type { EscalaInput } from "../types";

/** One confirmation from the grid, or the confirmations the administrator releases for the whole team at once. */
export type HolidayRestSave = ClosedHolidayRestCommand | readonly ClosedHolidayRestCommand[];

export const holidayRestCommands = (value: HolidayRestSave | undefined): readonly ClosedHolidayRestCommand[] | undefined =>
  value === undefined ? undefined : "length" in value ? value : [value];

/** Single confirmations keep the audit shape they always had. */
export const holidayRestAudit = (commands: readonly ClosedHolidayRestCommand[]) =>
  commands.length === 1 ? commands[0] : { bulk: commands.length, approved: commands.filter(command => command.approved).length };

/** The saved input must differ from the current one only by these confirmations. */
export function assertHolidayRestSave(
  actor: EscalaActor,
  current: EscalaInput,
  input: EscalaInput,
  commands: readonly ClosedHolidayRestCommand[],
  publish: boolean,
  optionCount: number,
) {
  if (!actor.admin || actor.moduleSessionId || publish || optionCount !== 1)
    throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "Somente o administrador pode confirmar ou retirar esta exceção no rascunho.");
  if (commands.some(command => command.approved) && process.env.ESCALAS_HOLIDAY_REST_WRITES === "0")
    throw new EscalaError(
      409,
      "ESCALA_HOLIDAY_REST_WRITES_PAUSED",
      "A confirmação individual está temporariamente indisponível. O planejamento não foi alterado.",
    );
  if (!commands.length || stableEscalaJson(commands.reduce(editClosedHolidayRest, current)) !== stableEscalaJson(input))
    throw new EscalaError(422, "ESCALA_HOLIDAY_REST_INELIGIBLE", "A confirmação só pode alterar a data e a pessoa selecionadas.");
}

/** Inside the write lock: current permission, current holidays, and no registered holiday work on a confirmed day. */
export async function assertHolidayRestTransaction(
  actor: EscalaActor,
  tx: Transaction,
  context: { workspaceId: string; current: EscalaInput; expectedRevision: number; approvalId: string | null | undefined },
  commands: readonly ClosedHolidayRestCommand[],
) {
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
  if (context.approvalId) await loadEscalaApproval(actor, context.approvalId, tx, context.current);
  const approved = commands.filter(command => command.approved);
  if (!approved.length) return;
  await requireCurrentMunicipalHolidays(actor.tenantId, context.current, tx, [...new Set(approved.map(command => command.date))]);
  const blocked = "Retire o lançamento de trabalho deste feriado antes de confirmar a folga.";
  if (approved.length === 1) {
    const [{ employeeId, date }] = approved;
    const work = await tx.orm.public.EscalaHolidayWorkHours.where(row =>
      and(
        row.tenantId.eq(actor.tenantId),
        row.workspaceId.eq(context.workspaceId),
        row.employeeId.eq(employeeId),
        row.date.eq(date),
        row.revision.lte(context.expectedRevision),
      ),
    )
      .orderBy(row => row.revision.desc())
      .select("removed")
      .first();
    if (work && !work.removed) throw new EscalaError(409, "ESCALA_HOLIDAY_REST_HAS_WORK", blocked);
    return;
  }
  const rows = await tx.orm.public.EscalaHolidayWorkHours.where(row =>
    and(
      row.tenantId.eq(actor.tenantId),
      row.workspaceId.eq(context.workspaceId),
      row.revision.lte(context.expectedRevision),
      row.employeeId.in([...new Set(approved.map(command => command.employeeId))]),
      row.date.in([...new Set(approved.map(command => command.date))]),
    ),
  )
    .orderBy(row => row.revision.desc())
    .select("employeeId", "date", "removed")
    .all();
  const latest = new Map<string, boolean>();
  for (const row of rows) if (!latest.has(`${row.employeeId}\0${row.date}`)) latest.set(`${row.employeeId}\0${row.date}`, row.removed);
  if (approved.some(command => latest.get(`${command.employeeId}\0${command.date}`) === false))
    throw new EscalaError(409, "ESCALA_HOLIDAY_REST_HAS_WORK", blocked);
}
