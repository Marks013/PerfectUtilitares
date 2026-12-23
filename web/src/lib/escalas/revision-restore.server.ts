import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { EscalaError, lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "./access/access";
import { keepBranchProfile } from "./branch-profile";
import { withoutOrphanMovementPriorities } from "./movement";
import { stableEscalaJson } from "./operational-input-policy";
import { getEscala, parseEscalaInput } from "./service";
import { withManualShiftsInsideEmployment } from "./shift-catalog/manual-override";
import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "./types";

/** Older revisions an administrator can list; autosave grouping and retention may have removed intermediate ones. */
const REVISION_LIST_LIMIT = 100;

const ACTION_LABELS: Record<string, string> = {
  CREATE: "Criação",
  UPDATE: "Salvamento",
  PUBLISH: "Publicação",
  REOPEN_PUBLICATION: "Reabertura",
  RESTORE_REVISION: "Restauração",
  SYNC_WORKFORCE: "Atualização da equipe",
  GENERATE: "Proposta gerada",
};

export type EscalaRevisionEntry = {
  revision: number;
  status: "DRAFT" | "PUBLISHED";
  createdAt: string;
  autosave: boolean;
  author: string | null;
  action: string;
  current: boolean;
  restoredFrom?: number;
};

function requireRestoreAdministrator(actor: EscalaActor) {
  if (!actor.admin || actor.moduleSessionId)
    throw new EscalaError(403, "ESCALA_REVISION_ADMIN_ONLY", "Somente o administrador, com a conta principal, pode consultar e restaurar revisões anteriores.");
}

/** Revision history of one planning, newest first, for the administrator to choose a point to go back to. */
export async function listEscalaRevisions(actor: EscalaActor, id: string): Promise<{ revision: number; status: string; revisions: EscalaRevisionEntry[] }> {
  requireRestoreAdministrator(actor);
  const current = await getEscala(actor, id);
  await requireEscalaCapability(actor, "workspace.reopen", current.input.branchCode);
  const rows = await prisma.escalaRevision.findMany({
    where: { tenantId: actor.tenantId, workspaceId: id },
    orderBy: { revision: "desc" },
    take: REVISION_LIST_LIMIT,
    select: { revision: true, status: true, createdAt: true, autosave: true, createdById: true },
  });
  const authorIds = [...new Set(rows.flatMap(row => (row.createdById ? [row.createdById] : [])))];
  const users = authorIds.length
    ? await prisma.user.findMany({ where: { tenantId: actor.tenantId, id: { in: authorIds } }, select: { id: true, name: true } })
    : [];
  const names = new Map(users.map(user => [user.id, user.name]));
  const oldest = rows.at(-1)?.revision ?? 0;
  const events = rows.length
    ? await prisma.auditLog.findMany({
        where: { entity: "EscalaWorkspace", entityId: id, metadata: { path: ["tenantId"], equals: actor.tenantId } },
        orderBy: { createdAt: "desc" },
        take: REVISION_LIST_LIMIT * 2,
        select: { action: true, metadata: true },
      })
    : [];
  const actions = new Map<number, { action: string; restoredFrom?: number }>();
  for (const { action, metadata } of events) {
    const data = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
    const revision = data.revision;
    if (typeof revision !== "number" || revision < oldest || actions.has(revision)) continue;
    const imported = data.importedScheduleWorkbook ? "Importação da planilha" : data.adminImport ? "Importação" : undefined;
    actions.set(revision, {
      action: imported ?? ACTION_LABELS[action] ?? "Alteração",
      ...(typeof data.sourceRevision === "number" ? { restoredFrom: data.sourceRevision } : {}),
    });
  }
  return {
    revision: current.revision,
    status: current.status,
    revisions: rows.map(row => ({
      revision: row.revision,
      status: row.status === "PUBLISHED" ? "PUBLISHED" : "DRAFT",
      createdAt: row.createdAt.toISOString(),
      autosave: row.autosave,
      author: row.createdById ? (names.get(row.createdById) ?? null) : null,
      action: row.autosave ? "Salvamento automático" : (actions.get(row.revision)?.action ?? (row.revision === 1 ? "Criação" : "Alteração")),
      current: row.revision === current.revision,
      ...(actions.get(row.revision)?.restoredFrom ? { restoredFrom: actions.get(row.revision)?.restoredFrom } : {}),
    })),
  };
}

const cellKey = (day: Pick<EscalaAssignment, "employeeId" | "date">) => `${day.employeeId}\u0000${day.date}`;

/** Employment data never belongs to one revision: a desligamento, sector change or admission recorded later stays. */
function withCurrentEmployment(saved: EscalaEmployee, now: EscalaEmployee | undefined): EscalaEmployee {
  if (!now) return saved;
  const { activeUntil: _until, leadership: _leadership, ...rest } = saved;
  return withManualShiftsInsideEmployment({
    ...rest,
    registration: now.registration,
    name: now.name,
    sector: now.sector,
    role: now.role,
    activeFrom: now.activeFrom,
    ...(now.sex ? { sex: now.sex } : {}),
    ...(now.leadership ? { leadership: now.leadership } : {}),
    ...(now.activeUntil ? { activeUntil: now.activeUntil } : {}),
  });
}

/** What a proposal depends on; a corrected name or registration does not ask for a new one. */
const planningEmployment = (employees: readonly EscalaEmployee[]) =>
  stableEscalaJson(employees.map(({ name: _name, registration: _registration, ...rest }) => rest));

/**
 * The older grid comes back as it was, except what never belongs to one revision: the absences in force now
 * (the source of truth for afastamentos), the employment data, the stamped branch profile and the branch label.
 */
function restoredRevisionInput(current: EscalaInput, source: EscalaInput): EscalaInput {
  const nowById = new Map(current.employees.map(person => [person.id, person]));
  const employees = source.employees.map(person => withCurrentEmployment(person, nowById.get(person.id)));
  const byId = new Map(employees.map(person => [person.id, person]));
  const employed = (day: EscalaAssignment) => {
    const person = byId.get(day.employeeId);
    return person !== undefined && day.date >= person.activeFrom && (!person.activeUntil || day.date <= person.activeUntil);
  };
  const absences = new Map(current.assignments.filter(day => day.kind === "ABSENCE").map(day => [cellKey(day), day]));
  const assignments = source.assignments.filter(day => day.kind !== "ABSENCE" && !absences.has(cellKey(day)) && employed(day));
  for (const day of absences.values()) if (byId.has(day.employeeId)) assignments.push(day);
  const restored = { ...source, branchName: current.branchName, employees, assignments };
  if (planningEmployment(employees) === planningEmployment(source.employees)) return keepBranchProfile(current, restored);
  // Sectors and days may have left the restored grid: it needs a new proposal and no stale coverage.
  return keepBranchProfile(current, {
    ...restored,
    movementPriorities: withoutOrphanMovementPriorities(restored),
    needsRegeneration: true,
    generationBasis: undefined,
    coverageBasis: undefined,
  });
}

/**
 * Administrator-only: makes an earlier revision the new current draft. Nothing is erased; the revision being
 * replaced stays in the history, so going back is itself reversible by restoring again.
 */
export async function restoreEscalaRevision(actor: EscalaActor, id: string, expectedRevision: number, sourceRevision: number) {
  requireRestoreAdministrator(actor);
  const current = await getEscala(actor, id);
  const branchCode = current.input.branchCode;
  await requireEscalaCapability(actor, "workspace.reopen", branchCode);
  if (current.revision !== expectedRevision)
    throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou. Recarregue antes de restaurar uma revisão.");
  if (current.status !== "DRAFT")
    throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra a publicação como rascunho antes de restaurar uma revisão anterior.");
  if (!Number.isSafeInteger(sourceRevision) || sourceRevision < 1 || sourceRevision >= expectedRevision)
    throw new EscalaError(422, "ESCALA_REVISION_INVALID", "Escolha uma revisão anterior à atual.");
  const revision = expectedRevision + 1,
    updatedAt = new Date();
  await prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "workspace.reopen", branchCode, tx);
      const [latest, source] = await Promise.all([
        tx.escalaRevision.findUnique({
          where: { tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId: id, revision: expectedRevision } },
          select: { input: true, approvedPolicyVersionId: true },
        }),
        tx.escalaRevision.findUnique({
          where: { tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId: id, revision: sourceRevision } },
          select: { input: true, approvedPolicyVersionId: true },
        }),
      ]);
      if (!latest) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou. Recarregue antes de restaurar uma revisão.");
      if (!source)
        throw new EscalaError(
          404,
          "ESCALA_REVISION_NOT_FOUND",
          "Essa revisão não está mais guardada: salvamentos automáticos próximos são agrupados e a retenção remove os antigos. Escolha outra revisão da lista.",
        );
      const now = parseEscalaInput(latest.input),
        old = parseEscalaInput(source.input);
      if (old.branchCode !== now.branchCode || old.startDate !== now.startDate || old.endDate !== now.endDate || old.periodMode !== now.periodMode)
        throw new EscalaError(409, "ESCALA_IDENTITY_CHANGED", "Essa revisão é de outra filial ou período e não pode ser restaurada aqui.");
      if (stableEscalaJson(old.trainingTransfers ?? []) !== stableEscalaJson(now.trainingTransfers ?? []))
        throw new EscalaError(
          409,
          "ESCALA_REVISION_TRAINING_CHANGED",
          "As realocações de treinamento mudaram desde essa revisão. Desfaça ou refaça a realocação em Base de pessoal e escolha uma revisão com as mesmas realocações.",
        );
      if (
        current.workforce &&
        stableEscalaJson(old.employees.map(person => person.id).sort()) !== stableEscalaJson(now.employees.map(person => person.id).sort())
      )
        throw new EscalaError(
          409,
          "ESCALA_REVISION_TEAM_CHANGED",
          "A equipe da Base Global mudou desde essa revisão. Só é possível restaurar uma revisão com as mesmas pessoas; escolha uma revisão mais recente.",
        );
      const input = parseEscalaInput(restoredRevisionInput(now, old));
      // An approval certifies one configuration; it carries over only when both revisions were under the same one.
      const approvedPolicyVersionId =
        source.approvedPolicyVersionId && source.approvedPolicyVersionId === latest.approvedPolicyVersionId ? source.approvedPolicyVersionId : null;
      const updated = await tx.escalaWorkspace.updateMany({
        where: { id, tenantId: actor.tenantId, branchCode, revision: expectedRevision, status: "DRAFT" },
        data: { revision, updatedAt },
      });
      if (updated.count !== 1) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou durante a restauração. Nada foi alterado.");
      await tx.escalaRevision.create({
        data: {
          tenantId: actor.tenantId,
          workspaceId: id,
          revision,
          status: "DRAFT",
          input: JSON.parse(JSON.stringify(input)) as Prisma.InputJsonValue,
          createdById: actor.userId,
          approvedPolicyVersionId,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: "RESTORE_REVISION",
          entity: "EscalaWorkspace",
          entityId: id,
          metadata: {
            tenantId: actor.tenantId,
            revision,
            previousRevision: expectedRevision,
            sourceRevision,
            approvedPolicyVersionId,
            approvalInvalidated: Boolean(latest.approvedPolicyVersionId && !approvedPolicyVersionId),
          },
        },
      });
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
  return { ...(await getEscala(actor, id)), restoredFrom: sourceRevision };
}
