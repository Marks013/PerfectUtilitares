import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, db, type ModelFields, or, type Transaction } from "@/lib/db";
import { jsonPathArrayContains } from "@/lib/db-sql";
import { lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { addDays } from "../dates";
import { EscalaError } from "../errors";
import { requireExtendedEscalaSnapshotWrites } from "../revisions/extended-snapshot-writes";
import { readWorkforceForDraft } from "../workforce/global-workforce-draft";
import { escalaInputSchema } from "../schema";
import { listTrainingCatalogClocks, lockGlobalTurnoCatalog } from "../shift-catalog/catalog";
import type { TurnoCatalogEntryDto } from "../shift-catalog/contracts";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { buildTrainingDraftPlan, type TrainingDraft } from "./training-draft-plan";
import { cancelTrainingDraftPlan } from "./training-draft-cancellation";
import { editUnlinkedTrainingDrafts, listTrainingEditDays } from "./training-draft-edit";
import { parseTrainingPreviewCommand, reviewTrainingPlacement, type TrainingPreviewCommand } from "./training-preview";

const options = { isolationLevel: "ReadCommitted", timeout: 15000 } as const;
const proofLifetime = 10 * 60_000;
const stale = () =>
  new EscalaError(409, "ESCALA_TRAINING_STALE", "Um rascunho ou a Base Global mudou, ou a conferência expirou. Confira a realocação novamente.");

function proof(expires: number, fingerprint: string) {
  const secret = process.env.UNIMED_ACCESS_COOKIE_SECRET?.trim();
  if (!secret || secret.length < 32) throw new EscalaError(503, "ESCALA_ACCESS_UNAVAILABLE", "A confirmação está indisponível.");
  return `${expires}.${createHmac("sha256", secret).update(`escalas-training-v1:${expires}:${fingerprint}`).digest("base64url")}`;
}

function verifyProof(token: string, fingerprint: string) {
  if (!/^\d{13}\.[A-Za-z0-9_-]{43}$/.test(token)) throw stale();
  const expires = Number(token.slice(0, 13)),
    now = Date.now();
  if (expires <= now || expires > now + proofLifetime || !timingSafeEqual(Buffer.from(token), Buffer.from(proof(expires, fingerprint)))) throw stale();
}

function linkIds(input: unknown) {
  if (!input || typeof input !== "object" || !("trainingTransfers" in input) || !Array.isArray(input.trainingTransfers)) return [];
  return input.trainingTransfers.flatMap(link => (link && typeof link === "object" && typeof link.id === "string" ? [link.id] : []));
}

const frozenTraining = () =>
  new EscalaError(
    409,
    "ESCALA_TRAINING_ALREADY_PUBLISHED",
    "Esta realocação já consta de uma escala publicada e não pode ser editada nem desfeita. Nenhuma revisão publicada será modificada.",
  );

/** Resolve the full period from the current origin links, never from the visible fragment alone. */
async function lookupTrainingPeriod(tx: Transaction, actor: EscalaActor, command: TrainingPreviewCommand) {
  await lockEscalaAccess(tx, actor.tenantId);
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
  const rows = await tx.orm.public.EscalaWorkspace.where((plan, { fns }) =>
    and(
      plan.tenantId.eq(actor.tenantId),
      plan.branchCode.eq(command.branchCode),
      plan.status.in(["DRAFT", "PUBLISHED"]),
      plan.startDate.lte(addDays(command.endDate, 365)),
      plan.endDate.gte(addDays(command.startDate, -365)),
      plan.revisions.some(version =>
        and(version.tenantId.eq(actor.tenantId), jsonPathArrayContains(fns, version.input, ["trainingTransfers"], [{ id: command.transferId }])),
      ),
    ),
  )
    .select("id", "revision", "branchCode", "startDate", "endDate", "status")
    .orderBy(plan => plan.id.asc())
    .limit(65)
    .all();
  if (!rows.length || rows.length > 64) throw stale();
  const versions = await tx.orm.public.EscalaRevision.where(version =>
    and(version.tenantId.eq(actor.tenantId), or(...rows.map(row => and(version.workspaceId.eq(row.id), version.revision.eq(row.revision))))),
  )
    .select("workspaceId", "revision", "status", "input")
    .all();
  const indexed = new Map(rows.map(row => [row.id, row]));
  const segments = versions.flatMap(version => {
    const row = indexed.get(version.workspaceId);
    const parsed = escalaInputSchema.safeParse(version.input);
    if (!row || row.revision !== version.revision || row.status !== version.status || !parsed.success || parsed.data.branchCode !== command.branchCode)
      throw stale();
    return (parsed.data.trainingTransfers ?? []).filter(
      link =>
        link.id === command.transferId &&
        link.direction === "OUTBOUND" &&
        link.registration === command.registration &&
        link.peerBranchCode === command.destinationBranchCode,
    );
  });
  if (!segments.some(link => link.startDate === command.startDate && link.endDate === command.endDate)) throw stale();
  const startDate = segments.map(link => link.startDate).sort()[0];
  const endDate = segments
    .map(link => link.endDate)
    .sort()
    .at(-1);
  if (!endDate || endDate > addDays(startDate, 365)) throw stale();
  return { ...command, startDate, endDate };
}

async function readTrainingSituation(tx: Transaction, actor: EscalaActor, command: TrainingPreviewCommand) {
  await lockEscalaAccess(tx, actor.tenantId);
  await requireEscalaCapability(actor, "settings.manage", undefined, tx);
  const source = await readWorkforceForDraft(tx, actor.tenantId, command.branchCode);
  const branches = [command.branchCode, command.destinationBranchCode];
  const rows = await tx.orm.public.EscalaWorkspace.where((plan, { fns }) =>
    and(
      plan.tenantId.eq(actor.tenantId),
      or(
        and(
          plan.branchCode.in(branches),
          plan.status.in(["DRAFT", "PUBLISHED"]),
          plan.startDate.lte(addDays(command.endDate, 21)),
          plan.endDate.gte(addDays(command.startDate, -21)),
        ),
        and(
          plan.branchCode.notIn(branches),
          plan.status.eq("PUBLISHED"),
          plan.startDate.lte(command.endDate),
          plan.endDate.gte(addDays(command.startDate, -1)),
          plan.revisions.some(version =>
            and(
              version.tenantId.eq(actor.tenantId),
              version.status.eq("PUBLISHED"),
              jsonPathArrayContains(fns, version.input, ["employees"], [{ registration: command.registration }]),
            ),
          ),
        ),
        and(
          plan.branchCode.notIn(branches),
          plan.status.eq("DRAFT"),
          plan.startDate.lte(command.endDate),
          plan.endDate.gte(command.startDate),
          plan.revisions.some(version =>
            and(
              version.tenantId.eq(actor.tenantId),
              version.status.eq("DRAFT"),
              jsonPathArrayContains(fns, version.input, ["trainingTransfers"], [{ registration: command.registration }]),
            ),
          ),
        ),
      ),
    ),
  )
    .select("id", "revision", "branchCode", "startDate", "endDate", "status")
    .orderBy(plan => plan.id.asc())
    .limit(65)
    .all();
  if (rows.length > 64)
    throw new EscalaError(422, "ESCALA_TRAINING_TOO_MANY_WORKSPACES", "Há muitos rascunhos no intervalo. Confira um período menor por vez.");
  const versions = rows.length
    ? await tx.orm.public.EscalaRevision.where(version =>
        and(version.tenantId.eq(actor.tenantId), or(...rows.map(row => and(version.workspaceId.eq(row.id), version.revision.eq(row.revision))))),
      )
        .select("workspaceId", "revision", "status", "input", "approvedPolicyVersionId")
        .all()
    : [];
  const activeIds = [...new Set(versions.flatMap(version => linkIds(version.input)))];
  const published = activeIds.length
    ? await tx.orm.public.EscalaRevision.where((version, { fns }) =>
        and(
          version.tenantId.eq(actor.tenantId),
          version.workspaceId.in(rows.map(row => row.id)),
          version.status.eq("PUBLISHED"),
          or(...activeIds.map(id => jsonPathArrayContains(fns, version.input, ["trainingTransfers"], [{ id }]))),
        ),
      )
        .select("input")
        .all()
    : [];
  const publishedIds = [...new Set(published.flatMap(version => linkIds(version.input)))].sort();
  return { source, rows, versions, publishedIds };
}

function trainingSituation(actor: EscalaActor, command: TrainingPreviewCommand, situation: Awaited<ReturnType<typeof readTrainingSituation>>) {
  const { source, rows, versions } = situation;
  const byWorkspace = new Map(versions.map(version => [version.workspaceId, version]));
  const workspaces: TrainingDraft[] = rows.map(row => {
    const version = byWorkspace.get(row.id);
    const parsed = escalaInputSchema.safeParse(version?.input);
    if (
      (row.status !== "DRAFT" && row.status !== "PUBLISHED") ||
      version?.status !== row.status ||
      version.revision !== row.revision ||
      !parsed.success ||
      parsed.data.branchCode !== row.branchCode ||
      parsed.data.startDate !== row.startDate ||
      parsed.data.endDate !== row.endDate
    )
      throw stale();
    return { id: row.id, revision: version.revision, status: row.status, input: parsed.data, approvedPolicyVersionId: version.approvedPolicyVersionId ?? null };
  });
  const session = actor.moduleSessionId ?? actor.accountSessionId;
  if (!session || !actor.userId) throw new EscalaError(401, "ESCALA_ACCESS_REQUIRED", "Entre novamente para confirmar a realocação.");
  const { action: _, confirmationToken: _token, transferId: _id, ...period } = command;
  const fingerprint = stableEscalaJson({
    tenant: actor.tenantId,
    user: actor.userId,
    session,
    securityVersion: actor.accountSecurityVersion,
    period,
    rows,
    publishedIds: situation.publishedIds,
    workforceRevision: source?.revision ?? null,
  });
  return { workspaces, fingerprint };
}

function reviewCurrent(
  command: TrainingPreviewCommand,
  source: Awaited<ReturnType<typeof readWorkforceForDraft>>,
  workspaces: TrainingDraft[],
  replacing = false,
) {
  if (!source) throw new EscalaError(409, "ESCALA_TRAINING_WORKFORCE", "A filial de origem precisa ter a equipe cadastrada na Base Global.");
  return reviewTrainingPlacement(command, source.snapshot, workspaces, replacing);
}

async function requireLinkedTrainingApproval(tx: Transaction, actor: EscalaActor, draft: TrainingDraft) {
  if (draft.approvedPolicyVersionId) await loadEscalaApproval(actor, draft.approvedPolicyVersionId, tx, draft.input);
}

function currentEditPlan(
  command: TrainingPreviewCommand,
  workspaces: TrainingDraft[],
  source: Awaited<ReturnType<typeof readTrainingSituation>>["source"],
  publishedIds: string[],
  catalog: TurnoCatalogEntryDto[],
) {
  if (!command.transferId) throw stale();
  if (publishedIds.includes(command.transferId)) throw frozenTraining();
  const existing = cancelTrainingDraftPlan(command, workspaces);
  if (!existing) throw stale();
  const edited = editUnlinkedTrainingDrafts(command, existing, workspaces, catalog);
  // Dates/identity/filial remain identical: the employee was and continues to be
  // excluded from ordinary coverage in both branches. The remaining guards still run.
  const review = reviewCurrent(command, source, edited, true);
  if (review.conflicts.length) return { plan: [], conflicts: review.conflicts };
  return { plan: buildTrainingDraftPlan(existing.transferId, command, edited, true), conflicts: [] };
}

const editCatalogCodes = (command: TrainingPreviewCommand) =>
  (command.changes ?? []).flatMap(change => {
    if (change.kind !== "WORK") return [];
    const code = /^catalog-([1-9]\d{3,9})(?:\.\d{16})?$/.exec(change.shiftId)?.[1];
    const value = Number(code);
    return value >= 1500 && value <= 2_147_483_647 ? [value] : [];
  });
const editFingerprint = (fingerprint: string, command: TrainingPreviewCommand, clocks: TurnoCatalogEntryDto[]) =>
  `${fingerprint}:edit:${command.transferId}:${stableEscalaJson(clocks.map(clock => [clock.code, clock.markings]))}`;

function manageSummary(command: TrainingPreviewCommand, existing: NonNullable<ReturnType<typeof cancelTrainingDraftPlan>>) {
  const { branchCode, destinationBranchCode, startDate, endDate } = command;
  return {
    branchCode,
    destinationBranchCode,
    startDate,
    endDate,
    returnDate: addDays(endDate, 1),
    editableAssignments: 0,
    sourceDrafts: existing.plan.filter(draft => draft.input.branchCode === branchCode).length,
    destinationDrafts: existing.plan.filter(draft => draft.input.branchCode === destinationBranchCode).length,
    conflicts: [],
  };
}

export async function previewEscalaTraining(actor: EscalaActor, raw: unknown) {
  if (!actor.admin) throw new EscalaError(403, "ESCALA_ACTION_FORBIDDEN", "Somente administradores podem conferir realocações entre filiais.");
  requireExtendedEscalaSnapshotWrites();
  const command = parseTrainingPreviewCommand(raw);
  if (command.action && command.confirmationToken) {
    const token = command.confirmationToken;
    return db.transaction(async tx => {
      const situation = await readTrainingSituation(tx, actor, command);
      const { workspaces, fingerprint } = trainingSituation(actor, command, situation);
      let transferId: string, plan: TrainingDraft[];
      if (command.action === "CANCEL") {
        if (command.transferId && situation.publishedIds.includes(command.transferId)) throw frozenTraining();
        verifyProof(token, `${fingerprint}:cancel:${command.transferId}`);
        const cancelled = cancelTrainingDraftPlan(command, workspaces);
        if (!cancelled) throw stale();
        ({ transferId, plan } = cancelled);
      } else if (command.action === "UPDATE") {
        if (command.transferId && situation.publishedIds.includes(command.transferId)) throw frozenTraining();
        const codes = editCatalogCodes(command);
        if (codes.length) await lockGlobalTurnoCatalog(tx);
        const catalog = await listTrainingCatalogClocks(tx, codes);
        verifyProof(token, editFingerprint(fingerprint, command, catalog));
        const edited = currentEditPlan(command, workspaces, situation.source, situation.publishedIds, catalog);
        if (edited.conflicts.length || !command.transferId) throw stale();
        transferId = command.transferId;
        plan = edited.plan;
      } else {
        verifyProof(token, fingerprint);
        if (reviewCurrent(command, situation.source, workspaces).conflicts.length) throw stale();
        transferId = randomUUID();
        plan = buildTrainingDraftPlan(transferId, command, workspaces);
      }
      for (const draft of plan) {
        await requireEscalaCapability(actor, "workspace.save", draft.input.branchCode, tx);
        await requireEscalaCapability(actor, "schedule.apply", draft.input.branchCode, tx);
        // Recovery may remove a link from a revoked draft; it does not renew that approval.
        if (command.action !== "CANCEL") await requireLinkedTrainingApproval(tx, actor, draft);
        if (draft.revision >= 2_147_483_647) throw stale();
      }
      for (const draft of plan) {
        const updated = await tx.orm.public.EscalaWorkspace.where({
          id: draft.id,
          tenantId: actor.tenantId,
          branchCode: draft.input.branchCode,
          status: "DRAFT",
          revision: draft.revision,
        }).updateAndCount({ revision: draft.revision + 1 });
        if (updated !== 1) throw stale();
        await tx.orm.public.EscalaRevision.create({
          tenantId: actor.tenantId,
          workspaceId: draft.id,
          revision: draft.revision + 1,
          status: "DRAFT",
          input: JSON.parse(JSON.stringify(draft.input)) as ModelFields["EscalaRevision"]["input"],
          createdById: actor.userId,
          approvedPolicyVersionId: draft.approvedPolicyVersionId,
        });
      }
      const auditAction = command.action === "CANCEL" ? "CANCEL_TRAINING" : command.action === "UPDATE" ? "UPDATE_TRAINING" : "CONFIRM_TRAINING";
      await tx.orm.public.AuditLog.create({
        userId: actor.userId,
        action: auditAction,
        entity: "EscalaWorkspace",
        entityId: transferId,
        metadata: {
          tenantId: actor.tenantId,
          sourceBranchCode: command.branchCode,
          destinationBranchCode: command.destinationBranchCode,
          startDate: command.startDate,
          endDate: command.endDate,
          workspaces: plan.map(draft => [draft.id, draft.revision + 1]),
        },
      });
      return { transferId, updatedDrafts: plan.length };
    }, options);
  }
  return db.transaction(async tx => {
    const resolved = command.action === "LOOKUP" ? await lookupTrainingPeriod(tx, actor, command) : command;
    const situation = await readTrainingSituation(tx, actor, resolved);
    const { workspaces, fingerprint } = trainingSituation(actor, resolved, situation);
    const existing = cancelTrainingDraftPlan(resolved, workspaces);
    if (situation.publishedIds.includes(resolved.transferId ?? existing?.transferId ?? "")) throw frozenTraining();
    if (!existing && resolved.transferId) throw stale();
    if (existing) {
      const summary = manageSummary(resolved, existing);
      if (resolved.changes) {
        const catalog = await listTrainingCatalogClocks(tx, editCatalogCodes(resolved));
        try {
          const { plan, conflicts } = currentEditPlan(resolved, workspaces, situation.source, situation.publishedIds, catalog);
          if (conflicts.length) return { ...summary, conflicts };
          for (const draft of plan) await requireLinkedTrainingApproval(tx, actor, draft);
        } catch (error) {
          if (!(error instanceof EscalaError)) throw error;
          return { ...summary, conflicts: [{ code: error.code, message: error.message }] };
        }
        return { ...summary, updateToken: proof(Date.now() + proofLifetime, editFingerprint(fingerprint, resolved, catalog)) };
      }
      return {
        ...summary,
        cancelTransferId: existing.transferId,
        cancellationToken: proof(Date.now() + proofLifetime, `${fingerprint}:cancel:${existing.transferId}`),
        editableDays: listTrainingEditDays(resolved, existing, await listTrainingCatalogClocks(tx)),
      };
    }
    const review = reviewCurrent(resolved, situation.source, workspaces);
    if (review.conflicts.length) return review;
    try {
      for (const draft of buildTrainingDraftPlan("training-preview", resolved, workspaces)) await requireLinkedTrainingApproval(tx, actor, draft);
    } catch (error) {
      if (!(error instanceof EscalaError)) throw error;
      return { ...review, conflicts: [{ code: error.code, message: error.message }] };
    }
    return { ...review, confirmationToken: proof(Date.now() + proofLifetime, fingerprint) };
  }, options);
}
