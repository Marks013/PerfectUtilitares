import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { EscalaError, lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { loadEscalaApproval } from "../approved-policy-service";
import { holidayCalendarFor } from "../calendar";
import { eligibleHolidayWork, holidayWorkDuration, holidayWorkKey, type HolidayWorkCommand, type HolidayWorkEntry } from "./holiday-work-hours";
import { checkWorkforceReady, checkWorkforceWrite } from "../workforce/global-workforce-binding";
import { requireCurrentMunicipalHolidays } from "./municipal-holiday-projection.server";
import { readHolidayWorkDenials } from "./municipal-holiday-settings.server";
import { getEscala } from "../service";
import type { EscalaWorkspace } from "../types";

const changed = () => new EscalaError(409, "ESCALA_HOLIDAY_WORK_STALE", "O planejamento ou o lançamento mudou. Atualize a grade antes de salvar novamente.");
const ineligible = () => new EscalaError(422, "ESCALA_HOLIDAY_WORK_INELIGIBLE", "Escolha uma pessoa disponível nesta filial em um feriado fechado.");

async function readWorkspace(actor: EscalaActor, id: string, revision: number) {
  const workspace = await getEscala(actor, id);
  if (workspace.revision !== revision) throw changed();
  return workspace;
}

type DaySelection = ReturnType<typeof eligibleHolidayWork>;

async function readEntries(
  tenantId: string,
  workspace: EscalaWorkspace,
  days: DaySelection,
  db: Prisma.TransactionClient = prisma,
): Promise<HolidayWorkEntry[]> {
  if (!days.some(day => day.employees.length)) return [];
  const rows = await db.escalaHolidayWorkHours.findMany({
    where: { tenantId, workspaceId: workspace.id, revision: { lte: workspace.revision }, date: { in: days.map(day => day.date) } },
    orderBy: { revision: "desc" },
    distinct: ["employeeId", "date"],
    select: { employeeId: true, date: true, category: true, punches: true, workedMinutes: true, version: true, removed: true },
  });
  const allowed = new Set(days.flatMap(day => day.employees.map(person => holidayWorkKey(person.id, day.date))));
  return rows.flatMap(({ removed, category, punches, ...row }) =>
    !removed && (category === "ENC" || category === "EMPLOYEE") && allowed.has(holidayWorkKey(row.employeeId, row.date))
      ? [{ ...row, category, punches: punches.length ? punches : null }]
      : [],
  );
}

async function canEditEntries(actor: EscalaActor, workspace: EscalaWorkspace) {
  if (workspace.status !== "DRAFT" || !workspace.canEdit || workspace.workforce?.needsSync) return false;
  try {
    await requireEscalaCapability(actor, "schedule.apply", workspace.input.branchCode);
    return true;
  } catch (error) {
    if (error instanceof EscalaError && error.code === "ESCALA_ACTION_FORBIDDEN") return false;
    throw error;
  }
}

export async function getHolidayWorkHours(actor: EscalaActor, id: string, revision: number) {
  const workspace = await readWorkspace(actor, id, revision);
  const days = eligibleHolidayWork(workspace);
  const [canEdit, entries, denied] = await Promise.all([
    canEditEntries(actor, workspace),
    readEntries(actor.tenantId, workspace, days),
    days.length ? readHolidayWorkDenials(actor.tenantId, holidayCalendarFor(workspace.input).municipality) : new Set<string>(),
  ]);
  return { canEdit, days: days.map(day => ({ ...day, entryAllowed: !denied.has(day.date) })), entries };
}

export async function saveHolidayWorkHours(actor: EscalaActor, command: HolidayWorkCommand) {
  const { id: workspaceId, revision, employeeId, date, value, expectedVersion } = command;
  const workspace = await readWorkspace(actor, workspaceId, revision);
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra o planejamento como rascunho antes de alterar o lançamento.");
  checkWorkforceReady(workspace);
  if (!(await canEditEntries(actor, workspace))) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Seu perfil não pode lançar horas nesta filial.");
  const days = eligibleHolidayWork(workspace);
  const person = days.find(day => day.date === date)?.employees.find(item => item.id === employeeId);
  if (!person) throw ineligible();
  if (value && (value.mode === "MARKED") !== (person.category === "EMPLOYEE")) {
    throw new EscalaError(
      422,
      "ESCALA_HOLIDAY_WORK_MODE",
      person.category === "ENC"
        ? "Para ENC, informe o total trabalhado ou as quatro marcações."
        : "Para colaboradores com horário, confirme apenas o trabalho no feriado.",
    );
  }
  const durations = value && holidayWorkDuration(value);
  if (value && !durations)
    throw new EscalaError(422, "ESCALA_HOLIDAY_WORK_HOURS", "Informe um total maior que zero ou quatro horários em ordem, com intervalo, no mesmo dia.");
  const { tenantId } = actor;
  return prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, tenantId);
      const [row] = await tx.$queryRaw<{ branchCode: string }[]>`SELECT "branchCode" FROM "EscalaWorkspace"
      WHERE "id" = ${workspaceId} AND "tenantId" = ${tenantId} AND "revision" = ${revision} AND "status" = 'DRAFT' FOR UPDATE`;
      if (!row || row.branchCode !== workspace.input.branchCode) throw changed();
      await requireEscalaCapability(actor, "workspace.save", row.branchCode, tx);
      await requireEscalaCapability(actor, "schedule.apply", row.branchCode, tx);
      if (workspace.approvedPolicyVersionId) await loadEscalaApproval(actor, workspace.approvedPolicyVersionId, tx, workspace.input);
      await requireCurrentMunicipalHolidays(tenantId, workspace.input, tx, [date]);
      const denied = await readHolidayWorkDenials(tenantId, holidayCalendarFor(workspace.input).municipality, tx);
      if (denied.has(date))
        throw new EscalaError(409, "ESCALA_HOLIDAY_WORK_DISABLED", "O cadastro deste feriado não permite lançamentos. O registro existente foi preservado.");
      await checkWorkforceWrite(tx, tenantId, workspace);
      const key = { tenantId, workspaceId, employeeId, date };
      const before = await tx.escalaHolidayWorkHours.findFirst({ where: { ...key, revision: { lte: revision } }, orderBy: { revision: "desc" } });
      const currentVersion = before && !before.removed ? before.version : null;
      if (currentVersion !== expectedVersion) throw changed();
      if (durations && currentVersion !== null && before?.category !== person.category) {
        throw new EscalaError(
          409,
          "ESCALA_HOLIDAY_WORK_CATEGORY_CHANGED",
          "A categoria da pessoa mudou. Consulte ou remova o lançamento anterior antes de registrar um novo.",
        );
      }
      if (durations || currentVersion !== null) {
        const data = {
          version: (before?.version ?? 0) + 1,
          category: currentVersion === null ? person.category : (before?.category ?? person.category),
          workedMinutes: durations?.workedMinutes ?? null,
          punches: durations?.punches ?? [],
          removed: durations === null,
        };
        await tx.escalaHolidayWorkHours.upsert({
          where: { tenantId_workspaceId_revision_employeeId_date: { ...key, revision } },
          create: { ...key, revision, ...data },
          update: data,
        });
        await tx.auditLog.create({
          data: {
            userId: actor.userId,
            action: "UPDATE",
            entity: "EscalaHolidayWorkHours",
            entityId: workspaceId,
            metadata: {
              tenantId,
              revision,
              date,
              version: data.version,
              operation: durations ? "RECORD" : "REMOVE",
              ...(actor.moduleSessionId ? { moduleSessionId: actor.moduleSessionId } : {}),
            },
          },
        });
      }
      return {
        canEdit: true,
        days: days.map(day => ({ ...day, entryAllowed: !denied.has(day.date) })),
        entries: await readEntries(tenantId, workspace, days, tx),
      };
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
}

export async function readHolidayWorkReportHours(tenantId: string, sources: readonly { workspace: EscalaWorkspace; dates: readonly string[] }[]) {
  return (
    await Promise.all(
      sources.map(async ({ workspace, dates }) => {
        const selected = new Set(dates);
        const entries = await readEntries(
          tenantId,
          workspace,
          eligibleHolidayWork(workspace).filter(day => selected.has(day.date)),
        );
        return entries.map(({ date, employeeId, category, workedMinutes }) => ({ workspaceId: workspace.id, date, employeeId, category, workedMinutes }));
      }),
    )
  ).flat();
}
