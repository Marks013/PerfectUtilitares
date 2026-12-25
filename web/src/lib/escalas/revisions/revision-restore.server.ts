import { and, db, type ModelFields } from "@/lib/db";
import { jsonPathEquals } from "@/lib/db-sql";
import { EscalaError, lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { keepBranchProfile } from "../branch/branch-profile";
import { withoutOrphanMovementPriorities } from "../roster/movement";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { getEscala, parseEscalaInput } from "../workspace/service";
import { withManualShiftsInsideEmployment } from "../shift-catalog/manual-override";
import { effectiveScheduleMode, hasFpre136FortyHourWeek } from "../imports/fpre136-schedule";
import type { EscalaAssignment, EscalaEmployee, EscalaInput, EscalaShift } from "../types";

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
  const rows = await db.orm.public.EscalaRevision.where({ tenantId: actor.tenantId, workspaceId: id })
    .orderBy(row => row.revision.desc())
    .limit(REVISION_LIST_LIMIT)
    .select("revision", "status", "createdAt", "autosave", "createdById")
    .all();
  const authorIds = [...new Set(rows.flatMap(row => (row.createdById ? [row.createdById] : [])))];
  const users = authorIds.length
    ? await db.orm.public.User.where(user => and(user.tenantId.eq(actor.tenantId), user.id.in(authorIds)))
        .select("id", "name")
        .all()
    : [];
  const names = new Map(users.map(user => [user.id, user.name]));
  const oldest = rows.at(-1)?.revision ?? 0;
  const events = rows.length
    ? await db.orm.public.AuditLog.where({ entity: "EscalaWorkspace", entityId: id })
        .where((row, { fns }) => jsonPathEquals(fns, row.metadata, ["tenantId"], actor.tenantId))
        .orderBy(row => row.createdAt.desc())
        .limit(REVISION_LIST_LIMIT * 2)
        .select("action", "metadata")
        .all()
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

/** The person's registry today. Whatever today no longer has, the restored person does not have either. */
const REGISTRY_FIELDS = [
  "registration",
  "name",
  "sector",
  "role",
  "activeFrom",
  "activeUntil",
  "leadership",
  "journey",
  "sundayRestRule",
  "maxConsecutiveSundays",
  "allowTwoConsecutiveSundays",
  "holidayRestStanding",
] as const;

/** Clocks follow the journey and the payroll reference: when those changed, the saved ones no longer fit the person. */
const CLOCK_FIELDS = [
  "scheduleMode",
  "sourceSchedule",
  "shiftIds",
  "originalShiftIds",
  "fixedImportedShiftId",
  "simulationDailyMinutes",
  "manualShiftOverrides",
  "manualShiftBaseIds",
  "manualShiftByDate",
  "planningEnabled",
  "planningExclusionReason",
] as const;

function takeFields(target: EscalaEmployee, source: EscalaEmployee, fields: readonly (keyof EscalaEmployee)[]): EscalaEmployee {
  const next: Record<string, unknown> = { ...target };
  for (const field of fields) {
    delete next[field];
    if (source[field] !== undefined) next[field] = source[field];
  }
  return next as EscalaEmployee;
}

type Plan = Pick<EscalaInput, "defaultWeeklyHours" | "shifts">;

/** A branch load belongs to the plan revision; any other load is the person's own contract. */
const followsBranch = (person: EscalaEmployee, plan: Plan) =>
  person.weeklyHoursMode === "BRANCH" || (!person.weeklyHoursMode && person.weeklyHours === plan.defaultWeeklyHours);

function currentLoad(saved: EscalaEmployee, savedPlan: Plan, now: EscalaEmployee, currentPlan: Plan): EscalaEmployee {
  if (!followsBranch(now, currentPlan)) return takeFields(saved, now, ["weeklyHours", "weeklyHoursMode"]);
  const forty = hasFpre136FortyHourWeek(now);
  if (followsBranch(saved, savedPlan) && hasFpre136FortyHourWeek(saved) === forty) return saved;
  return { ...saved, weeklyHours: forty ? 40 : savedPlan.defaultWeeklyHours, weeklyHoursMode: "BRANCH" };
}

const workload = (person: EscalaEmployee) =>
  stableEscalaJson([person.journey, person.weeklyHours, effectiveScheduleMode(person) ?? "TIMED", person.sourceSchedule]);

/**
 * Employment data never belongs to one revision: a desligamento, sector, admission or journey recorded later stays.
 * `addShift` receives the current clocks the person needs; a clock identifier that means something else in the
 * restored grid keeps the saved clocks, and the plan still asks for a new proposal.
 */
function withCurrentEmployment(
  saved: EscalaEmployee,
  now: EscalaEmployee | undefined,
  savedPlan: Plan,
  currentPlan: Plan,
  shifts: Map<string, EscalaShift>,
): EscalaEmployee {
  if (!now) return saved;
  let next = takeFields(currentLoad(saved, savedPlan, now, currentPlan), now, REGISTRY_FIELDS);
  if (now.sex) next = { ...next, sex: now.sex };
  if (workload({ ...next, scheduleMode: now.scheduleMode, sourceSchedule: now.sourceSchedule }) !== workload(saved)) {
    const referenced = new Set([
      ...now.shiftIds,
      ...(now.originalShiftIds ?? []),
      ...(now.manualShiftOverrides ?? []).map(choice => choice.shiftId),
      ...(now.fixedImportedShiftId ? [now.fixedImportedShiftId] : []),
    ]);
    const needed = currentPlan.shifts.filter(shift => referenced.has(shift.id));
    const clash = needed.some(shift => {
      const kept = shifts.get(shift.id);
      return kept && stableEscalaJson(kept.segments) !== stableEscalaJson(shift.segments);
    });
    if (!clash) {
      next = takeFields(next, now, CLOCK_FIELDS);
      for (const shift of needed) shifts.set(shift.id, shift);
    }
  }
  return withManualShiftsInsideEmployment(next);
}

/** What a proposal depends on; a corrected name, registration or standing holiday rest does not ask for a new one. */
const planningEmployment = (employees: readonly EscalaEmployee[]) =>
  stableEscalaJson(employees.map(({ name: _name, registration: _registration, holidayRestStanding: _standing, ...rest }) => rest));

/**
 * The older grid comes back as it was, except what never belongs to one revision: the absences in force now
 * (the source of truth for afastamentos), the employment data, the stamped branch profile and the branch label.
 */
function restoredRevisionInput(current: EscalaInput, source: EscalaInput): EscalaInput {
  const nowById = new Map(current.employees.map(person => [person.id, person]));
  const shifts = new Map(source.shifts.map(shift => [shift.id, shift]));
  const employees = source.employees.map(person => withCurrentEmployment(person, nowById.get(person.id), source, current, shifts));
  const byId = new Map(employees.map(person => [person.id, person]));
  const employed = (day: EscalaAssignment) => {
    const person = byId.get(day.employeeId);
    return person !== undefined && day.date >= person.activeFrom && (!person.activeUntil || day.date <= person.activeUntil);
  };
  const absences = new Map(current.assignments.filter(day => day.kind === "ABSENCE").map(day => [cellKey(day), day]));
  const assignments = source.assignments.filter(day => day.kind !== "ABSENCE" && !absences.has(cellKey(day)) && employed(day));
  for (const day of absences.values()) if (byId.has(day.employeeId)) assignments.push(day);
  const restored = { ...source, branchName: current.branchName, employees, shifts: [...shifts.values()], assignments };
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
  await db.transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "workspace.reopen", branchCode, tx);
      const revisionOf = (value: number) =>
        tx.orm.public.EscalaRevision.select("input", "approvedPolicyVersionId").first({ tenantId: actor.tenantId, workspaceId: id, revision: value });
      const [latest, source] = await Promise.all([revisionOf(expectedRevision), revisionOf(sourceRevision)]);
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
      const updated = await tx.orm.public.EscalaWorkspace.where({
        id,
        tenantId: actor.tenantId,
        branchCode,
        revision: expectedRevision,
        status: "DRAFT",
      }).updateAndCount({ revision, updatedAt });
      if (updated !== 1) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O planejamento mudou durante a restauração. Nada foi alterado.");
      await tx.orm.public.EscalaRevision.create({
        tenantId: actor.tenantId,
        workspaceId: id,
        revision,
        status: "DRAFT",
        input: JSON.parse(JSON.stringify(input)) as ModelFields["EscalaRevision"]["input"],
        createdById: actor.userId,
        approvedPolicyVersionId,
      });
      await tx.orm.public.AuditLog.create({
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
      });
    },
    { isolationLevel: "ReadCommitted", timeout: 15000 },
  );
  return { ...(await getEscala(actor, id)), restoredFrom: sourceRevision };
}
