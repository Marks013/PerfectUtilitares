import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { EscalaError, lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { escalaWorkforceSnapshotSchema, projectEscalaWorkforceDraft, type EscalaWorkforceSnapshot } from "./global-workforce-domain";
import { parseWorkforceDraftState, projectWorkforceForDraft } from "./global-workforce-draft";
import { planWorkforceDraftUpdate } from "./global-workforce-sync-impact";
import { stableEscalaJson } from "../operational-input-policy";
import { planningContext } from "../planning-context.server";
import { parseEscalaInput } from "../service";
import { assertTrainingDraftUnchanged } from "../training/training-draft-guard";
import { isolateWorkforceConflicts } from "./workforce-conflict";

type Base = { revision: number; snapshot: EscalaWorkforceSnapshot };
type Draft = { id: string; branchCode: string; startDate: string; endDate: string; workforceState: unknown };
type BlockedAbsence = { branchCode: string; startDate: string; registration: string; dates: string[]; message: string };
export type AbsencePropagation = { updated: number; blocked: BlockedAbsence[]; failed: { branchCode: string; startDate: string }[] };

const same = (a: unknown, b: unknown) => stableEscalaJson(a) === stableEscalaJson(b);

async function readBase(tenantId: string): Promise<Base | null> {
  const row = await prisma.escalaWorkforce.findUnique({ where: { tenantId }, select: { revision: true, snapshot: true } });
  const snapshot = row && escalaWorkforceSnapshotSchema.safeParse(row.snapshot);
  return row && snapshot?.success ? { revision: row.revision, snapshot: snapshot.data } : null;
}

/** `registration\0date` of every day whose absence (or its reason) differs between the two bases inside the draft period. */
export function changedAbsenceDays(
  before: EscalaWorkforceSnapshot,
  after: EscalaWorkforceSnapshot,
  branchCode: string,
  startDate: string,
  endDate: string,
): Set<string> {
  const days = (snapshot: EscalaWorkforceSnapshot) => {
    const { absenceDates, absenceReasons } = projectEscalaWorkforceDraft(snapshot, branchCode, startDate, endDate);
    return new Map(
      [...absenceDates].flatMap(([registration, dates]) =>
        [...dates].map(date => [`${registration}\0${date}`, absenceReasons?.get(registration)?.get(date) ?? ""] as const),
      ),
    );
  };
  const previous = days(before),
    next = days(after);
  return new Set([...previous.keys(), ...next.keys()].filter(key => previous.get(key) !== next.get(key)));
}

/** A draft that was up to date stays so; one with other pending base changes keeps asking for them. */
async function markSeen(actor: EscalaActor, draft: Draft, before: Base, after: Base) {
  const state = parseWorkforceDraftState(draft.workforceState);
  if (state?.baseRevision !== before.revision) return;
  await prisma.escalaWorkspace.updateMany({
    where: { id: draft.id, tenantId: actor.tenantId, status: "DRAFT", workforceState: { path: ["baseRevision"], equals: before.revision } },
    data: { workforceState: { ...state, baseRevision: after.revision } },
  });
}

function applyToDraft(actor: EscalaActor, draft: Draft, before: Base, after: Base, days: ReadonlySet<string>) {
  return prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "workspace.save", draft.branchCode, tx);
      const where = { id: draft.id, tenantId: actor.tenantId, branchCode: draft.branchCode, status: "DRAFT" };
      const row = await tx.escalaWorkspace.findFirst({ where, select: { revision: true, workforceState: true } });
      if (!row) return { changed: false, blocked: [] };
      const source = await tx.escalaRevision.findUnique({
        where: { tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId: draft.id, revision: row.revision } },
      });
      if (source?.status !== "DRAFT") return { changed: false, blocked: [] };
      const input = parseEscalaInput(source.input);
      const contextual = await planningContext(actor, draft.id, input, tx);
      const state = parseWorkforceDraftState(row.workforceState);
      const {
        value: { attempt, next },
        skipped,
      } = await isolateWorkforceConflicts(async skip => {
        const attempt = projectWorkforceForDraft(contextual, row.workforceState, after, {
          preserveSavedWorkClocks: true,
          absencesOnly: true,
          absenceDays: days,
          skipRegistrations: skip,
        });
        const refreshed = same(attempt.input, contextual) ? contextual : parseEscalaInput(await planningContext(actor, draft.id, attempt.input, tx));
        return { attempt, next: parseEscalaInput(planWorkforceDraftUpdate(contextual, refreshed).input) };
      });
      assertTrainingDraftUnchanged(input, next);
      const changed = !same(contextual.assignments, next.assignments);
      const revision = changed ? row.revision + 1 : row.revision;
      // A blocked person keeps the draft asking for the update, where the preview names the day.
      const seen = state && state.baseRevision === before.revision && !skipped.length ? after.revision : state?.baseRevision;
      const updated = await tx.escalaWorkspace.updateMany({
        where: { ...where, revision: row.revision },
        data: { revision, ...(state && seen ? { workforceState: { ...attempt.state, baseRevision: seen } } : {}) },
      });
      if (updated.count !== 1) throw new EscalaError(409, "ESCALA_STALE_REVISION", "O rascunho mudou durante a atualização.");
      if (changed) {
        const access = actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
        await tx.escalaRevision.create({
          data: {
            tenantId: actor.tenantId,
            workspaceId: draft.id,
            revision,
            status: "DRAFT",
            input: JSON.parse(JSON.stringify(next)) as Prisma.InputJsonValue,
            createdById: actor.userId,
            approvedPolicyVersionId: source.approvedPolicyVersionId,
            ...access,
          },
        });
        await tx.auditLog.create({
          data: {
            userId: actor.userId,
            entity: "EscalaWorkspace",
            entityId: draft.id,
            action: "SYNC_WORKFORCE_ABSENCES",
            metadata: { tenantId: actor.tenantId, revision, previousRevision: row.revision, workforceRevision: after.revision, ...access },
          },
        });
      }
      const people = new Map(input.employees.map(person => [person.id, person.registration]));
      const blocked: BlockedAbsence[] = skipped.map(person => {
        const locked = input.assignments
          .filter(
            day =>
              day.locked === true &&
              day.kind !== "OFF" &&
              day.kind !== "ABSENCE" &&
              people.get(day.employeeId) === person.registration &&
              days.has(`${person.registration}\0${day.date}`),
          )
          .map(day => day.date)
          .sort();
        return {
          branchCode: draft.branchCode,
          startDate: draft.startDate,
          registration: person.registration,
          dates: locked.length ? locked : person.date ? [person.date] : [],
          message: person.message,
        };
      });
      return { changed, blocked };
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
}

async function propagate(actor: EscalaActor, before: Base, after: Base): Promise<AbsencePropagation> {
  // Published schedules never change here; a reopened publication is a draft again and is included.
  const drafts: Draft[] = await prisma.escalaWorkspace.findMany({
    where: { tenantId: actor.tenantId, status: "DRAFT" },
    orderBy: [{ startDate: "asc" }, { branchCode: "asc" }],
    select: { id: true, branchCode: true, startDate: true, endDate: true, workforceState: true },
  });
  const result: AbsencePropagation = { updated: 0, blocked: [], failed: [] };
  for (const draft of drafts) {
    try {
      const days = changedAbsenceDays(before.snapshot, after.snapshot, draft.branchCode, draft.startDate, draft.endDate);
      if (!days.size) {
        await markSeen(actor, draft, before, after);
        continue;
      }
      const applied = await applyToDraft(actor, draft, before, after, days);
      if (applied.changed) result.updated++;
      result.blocked.push(...applied.blocked);
    } catch (error) {
      console.warn({ event: "escala_absence_propagation_skipped", status: error instanceof EscalaError ? error.status : undefined });
      result.failed.push({ branchCode: draft.branchCode, startDate: draft.startDate });
    }
  }
  return result;
}

/** Only absence commands reach the drafts on their own; everything else keeps the reviewed update. */
function isAbsenceCommand(command: unknown) {
  const { action, purpose } = (command ?? {}) as { action?: unknown; purpose?: unknown };
  return action === "SET_ABSENCE" || action === "REMOVE_ABSENCE" || action === "SET_RETURN_DATE" || (action === "IMPORT_APPLY" && purpose === "ABSENCES");
}

/**
 * Runs a Base Global change and, when only absences changed, brings the open drafts up to date right away.
 * Admissions, dismissals, clocks and people still wait for the reviewed update. The saved base change never fails here.
 */
export async function withAbsencePropagation<T extends object>(
  actor: EscalaActor,
  command: unknown,
  change: () => Promise<T>,
): Promise<T & { drafts?: AbsencePropagation }> {
  if (!isAbsenceCommand(command)) return change();
  const before = await readBase(actor.tenantId).catch(() => null);
  const result = await change();
  if (!before || !("changed" in result) || !result.changed || !("revision" in result) || result.revision !== before.revision + 1) return result;
  try {
    const after = await readBase(actor.tenantId);
    if (
      !after ||
      after.revision !== result.revision ||
      same(before.snapshot.absences, after.snapshot.absences) ||
      !same(before.snapshot.people, after.snapshot.people) ||
      !same(before.snapshot.catalogs, after.snapshot.catalogs)
    )
      return result;
    return { ...result, drafts: await propagate(actor, before, after) };
  } catch (error) {
    console.warn({ event: "escala_absence_propagation_failed", status: error instanceof EscalaError ? error.status : undefined });
    return result;
  }
}
