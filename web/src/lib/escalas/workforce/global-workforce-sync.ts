import { createHmac, timingSafeEqual } from "node:crypto";
import { db, type ModelFields, type Transaction } from "@/lib/db";
import { EscalaError, lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { assertApprovedWorkforceClocks } from "./global-workforce-clock-protection";
import { projectWorkforceForDraft, readWorkforceForDraft } from "./global-workforce-draft";
import { planWorkforceDraftUpdate } from "./global-workforce-sync-impact";
import { isolateWorkforceConflicts } from "./workforce-conflict";
import { stableEscalaJson } from "../policy/operational-input-policy";
import { planningContext } from "../workspace/planning-context.server";
import { getEscalaForRead, parseEscalaInput } from "../workspace/service";
import { assertTrainingDraftUnchanged } from "../training/training-draft-guard";

const previewLifetime = 15 * 60_000;
const transactionOptions = { isolationLevel: "ReadCommitted", timeout: 15000 } as const;
const stale = () => new EscalaError(409, "ESCALA_STALE_REVISION", "O rascunho mudou. Reabra a revisão atual para conferir a atualização.");
const stalePreview = () =>
  new EscalaError(409, "ESCALA_WORKFORCE_PREVIEW_STALE", "A base ou o rascunho mudou, ou a conferência expirou. Abra uma nova prévia antes de aplicar.");

function workforceProof(expires: number, fingerprint: string): string {
  const secret = process.env.UNIMED_ACCESS_COOKIE_SECRET?.trim();
  if (!secret || secret.length < 32) throw new EscalaError(503, "ESCALA_ACCESS_UNAVAILABLE", "A confirmação da atualização está indisponível.");
  const signature = createHmac("sha256", secret).update(`escala-workforce-sync-v1:${expires}:${fingerprint}`).digest("base64url");
  return `${expires}.${signature}`;
}

function verifyWorkforceProof(proof: string, fingerprint: string) {
  if (!/^\d{13}\.[A-Za-z0-9_-]{43}$/.test(proof)) throw stalePreview();
  const expires = Number(proof.slice(0, 13));
  const now = Date.now();
  if (expires <= now || expires > now + previewLifetime) throw stalePreview();
  if (!timingSafeEqual(Buffer.from(proof), Buffer.from(workforceProof(expires, fingerprint)))) throw stalePreview();
}

async function readWorkforceDraft(actor: EscalaActor, id: string, expectedRevision: number) {
  const workspace = await getEscalaForRead(actor, id);
  if (workspace.revision !== expectedRevision) throw stale();
  if (workspace.status !== "DRAFT") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra a publicação antes de atualizar a equipe.");
  return workspace.input.branchCode;
}

/** `ABSENCES`: copy only the base's absences into the draft; people, clocks and the rest of the grid stay as saved. */
export type WorkforceSyncScope = "ALL" | "ABSENCES";

async function collectWorkforcePlan(
  tx: Transaction,
  actor: EscalaActor,
  id: string,
  expectedRevision: number,
  branch: string,
  scope: WorkforceSyncScope = "ALL",
) {
  await lockEscalaAccess(tx, actor.tenantId);
  const context = await requireEscalaCapability(actor, "workspace.save", branch, tx);
  const session = actor.moduleSessionId ?? actor.accountSessionId;
  if (!session) throw new EscalaError(401, "ESCALA_ACCESS_REQUIRED", "Entre novamente para conferir a atualização.");
  const where = { id, tenantId: actor.tenantId, branchCode: branch, revision: expectedRevision, status: "DRAFT" };
  const row = await tx.orm.public.EscalaWorkspace.select("workforceState").first(where);
  if (!row) throw stale();
  const source = await tx.orm.public.EscalaRevision.first({ tenantId: actor.tenantId, workspaceId: id, revision: expectedRevision });
  if (source?.status !== "DRAFT") throw stale();
  const input = parseEscalaInput(source.input);
  const approval = source.approvedPolicyVersionId ? await loadEscalaApproval(actor, source.approvedPolicyVersionId, tx, input) : undefined;
  const base = await readWorkforceForDraft(tx, actor.tenantId, branch);
  if (!base) throw new EscalaError(409, "ESCALA_WORKFORCE_SYNC_UNAVAILABLE", "A Base Global está indisponível para esta filial.");
  const contextual = await planningContext(actor, id, input, tx);
  // A conflict naming one person leaves that person as saved and lists them as pending; the rest still syncs.
  const {
    value: { projected, plan },
    skipped,
  } = await isolateWorkforceConflicts(async skip => {
    const attempt = projectWorkforceForDraft(contextual, row.workforceState, base, {
      preserveSavedWorkClocks: true,
      skipRegistrations: skip,
      ...(scope === "ABSENCES" ? { absencesOnly: true } : {}),
    });
    const refreshed = attempt.changed ? parseEscalaInput(await planningContext(actor, id, attempt.input, tx)) : contextual;
    return { projected: attempt, plan: planWorkforceDraftUpdate(contextual, refreshed) };
  });
  const next = parseEscalaInput(plan.input);
  assertTrainingDraftUnchanged(input, next);
  if (!actor.admin && approval) assertApprovedWorkforceClocks(input, next, approval.snapshot, base.snapshot);
  const fingerprint = stableEscalaJson({
    scope: {
      ...where,
      principal: [context.principal?.kind, context.principal?.id],
      mode: context.mode,
      admin: actor.admin,
      session,
      securityVersion: actor.accountSecurityVersion,
      approvalId: source.approvedPolicyVersionId,
    },
    previous: contextual,
    next,
    state: projected.state,
    skipped,
    ...(scope === "ABSENCES" ? { scope } : {}),
  });
  // Names are for the screen only; the audit log keeps registrations.
  const names = new Map([...base.snapshot.people.map(person => person.employee), ...input.employees].map(person => [person.registration, person.name]));
  const skippedPeople = skipped.map(person => ({ ...person, ...(names.has(person.registration) ? { name: names.get(person.registration) } : {}) }));
  return { ...plan, input: next, projected, where, source, fingerprint, skipped: skippedPeople };
}

export async function previewEscalaWorkforceDraft(actor: EscalaActor, id: string, expectedRevision: number, scope: WorkforceSyncScope = "ALL") {
  const branch = await readWorkforceDraft(actor, id, expectedRevision);
  return db.transaction(async tx => {
    const { impact, fingerprint, skipped } = await collectWorkforcePlan(tx, actor, id, expectedRevision, branch, scope);
    return { ...impact, ...(skipped.length ? { skippedPeople: skipped } : {}), proof: workforceProof(Date.now() + previewLifetime, fingerprint) };
  }, transactionOptions);
}

export async function syncEscalaWorkforceDraft(
  actor: EscalaActor,
  id: string,
  expectedRevision: number,
  previewProof: string,
  scope: WorkforceSyncScope = "ALL",
) {
  const branch = await readWorkforceDraft(actor, id, expectedRevision);
  await db.transaction(async tx => {
    const { input: next, projected, fingerprint, source, where, impact, skipped } = await collectWorkforcePlan(tx, actor, id, expectedRevision, branch, scope);
    verifyWorkforceProof(previewProof, fingerprint);
    if (!projected.changed) return;
    const revision = expectedRevision + 1;
    const updated = await tx.orm.public.EscalaWorkspace.where(where).updateAndCount({
      revision,
      workforceState: projected.state as ModelFields["EscalaWorkspace"]["workforceState"],
    });
    if (updated !== 1) throw stale();
    const access = actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
    await tx.orm.public.EscalaRevision.select("id").create({
      tenantId: actor.tenantId,
      workspaceId: id,
      revision,
      status: "DRAFT",
      input: JSON.parse(JSON.stringify(next)) as ModelFields["EscalaRevision"]["input"],
      createdById: actor.userId,
      approvedPolicyVersionId: source.approvedPolicyVersionId,
      ...access,
    });
    await tx.orm.public.AuditLog.create({
      userId: actor.userId,
      entity: "EscalaWorkspace",
      entityId: id,
      action: "SYNC_WORKFORCE",
      metadata: {
        tenantId: actor.tenantId,
        revision,
        previousRevision: expectedRevision,
        workforceRevision: projected.state.baseRevision,
        impact,
        ...(scope === "ABSENCES" ? { scope } : {}),
        ...(skipped.length ? { skippedPeople: skipped.map(({ registration, reason, date }) => ({ registration, reason, date })) } : {}),
        ...access,
      } as ModelFields["AuditLog"]["metadata"],
    });
  }, transactionOptions);
  return getEscalaForRead(actor, id);
}
