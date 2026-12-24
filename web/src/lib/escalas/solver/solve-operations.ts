import { createHash } from "node:crypto";
import { and, db, type ModelFields } from "@/lib/db";
import { isUniqueViolation, requireRecord } from "@/lib/db-errors";
import { branchPermission, EscalaError, lockEscalaAccess, requireEscalaCapability, type EscalaActor } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { checkWorkforceReady, checkWorkforceWrite } from "../workforce/global-workforce-binding";
import { assertGenerationRosterReady } from "../generation/generation-readiness";
import { getEscala, generateEscala, recheckEscalaGeneration } from "../workspace/service";
import { EscalaSolverError } from "./solver-errors";
import { cancelSolverOperation, solverCapability } from "./solver-transport";

const running = ["RUNNING", "CANCEL_REQUESTED"] as const;
const active = ["CREATED", ...running] as const;
const final = ["CANCELLED", "COMPLETED", "FAILED", "TIMED_OUT"] as const;
type Operation = ModelFields["EscalaSolveOperation"];
const operations = () => db.orm.public.EscalaSolveOperation;
const readOperation = async (id: string) => requireRecord(await operations().first({ id }));

/** A stable authenticated-session identity is hashed; JWT re-encoding does not change ownership. */
export function solveOwner(_request: Request, actor: EscalaActor): string {
  let identity: string;
  if (actor.moduleSessionId) identity = `module:${actor.moduleSessionId}`;
  else {
    if (!actor.userId || !actor.accountSessionId)
      throw new EscalaError(401, "ESCALA_ACCESS_REQUIRED", "Seu acesso precisa ser renovado. Entre novamente sem descartar o rascunho.");
    identity = `account:${actor.userId}:${actor.accountSessionId}`;
  }
  return createHash("sha256").update(`${actor.tenantId}\0${identity}`).digest("hex");
}

function publicState(operation: Operation) {
  return { operationId: operation.id, state: operation.state, expiresAt: operation.expiresAt.toISOString() };
}

async function owned(actor: EscalaActor, ownerKey: string, operationId: string) {
  const operation = await operations().first({ id: operationId, tenantId: actor.tenantId, ownerKey });
  if (!operation) throw new EscalaError(404, "ESCALA_OPERATION_NOT_FOUND", "Este cálculo não está disponível neste acesso.");
  // Control requests authorize metadata only; they must not parse or validate
  // a potentially large or legacy revision before stopping its calculation.
  const workspace = await db.orm.public.EscalaWorkspace.select("branchCode").first({ id: operation.workspaceId, tenantId: actor.tenantId });
  if (!workspace) throw new EscalaError(404, "ESCALA_NOT_FOUND", "Escala não encontrada.");
  await branchPermission(actor, workspace.branchCode);
  await requireEscalaCapability(actor, "schedule.generate", workspace.branchCode);
  return operation;
}

async function cleanup(ownerKey: string, tenantId: string) {
  const now = new Date();
  // Expiry is much longer than the Python process deadline. A late result still loses its CAS below.
  await operations()
    .where({ tenantId, ownerKey })
    .where(row => and(row.state.in([...active]), row.expiresAt.lt(now)))
    .updateAndCount({ state: "TIMED_OUT", finishedAt: now });
  const expired = await operations()
    .where({ tenantId, ownerKey })
    .where(row => and(row.state.in([...final]), row.expiresAt.lt(new Date(Date.now() - 86_400_000))))
    .select("id")
    .limit(50)
    .all();
  if (expired.length)
    await operations()
      .where(row => and(row.id.in(expired.map(value => value.id)), row.state.in([...final])))
      .deleteAndCount();
}

export async function startGenerationOperation(actor: EscalaActor, ownerKey: string, workspaceId: string, expectedRevision: number) {
  const workspace = await getEscala(actor, workspaceId);
  await requireEscalaCapability(actor, "schedule.generate", workspace.input.branchCode);
  if (workspace.revision !== expectedRevision)
    throw new EscalaError(409, "ESCALA_REVISION_CONFLICT", "A escala mudou. Atualize a proposta antes de calcular novamente.");
  if (workspace.status === "PUBLISHED") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra a publicação como rascunho antes de gerar uma proposta.");
  checkWorkforceReady(workspace);
  assertGenerationRosterReady(workspace.input, workspace.workforce?.officialFpre136EmployeeIds);
  await cleanup(ownerKey, actor.tenantId);
  try {
    const operation = await db.transaction(async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      await requireEscalaCapability(actor, "schedule.generate", workspace.input.branchCode, tx);
      const current = await tx.orm.public.EscalaWorkspace.select("revision").first({ id: workspaceId, tenantId: actor.tenantId, revision: expectedRevision });
      if (!current) throw new EscalaError(409, "ESCALA_REVISION_CONFLICT", "A revisão mudou antes do início do cálculo.");
      await checkWorkforceWrite(tx, actor.tenantId, workspace);
      if (workspace.approvedPolicyVersionId) {
        await loadEscalaApproval(actor, workspace.approvedPolicyVersionId, tx, workspace.input);
      }
      const { n: existing } = await tx.orm.public.EscalaSolveOperation.where({ tenantId: actor.tenantId, ownerKey })
        .where(row => and(row.state.in([...active]), row.expiresAt.gt(new Date())))
        .aggregate(a => ({ n: a.count() }));
      if (existing) throw new EscalaSolverError("SOLVER_BUSY");
      return tx.orm.public.EscalaSolveOperation.create({
        tenantId: actor.tenantId,
        workspaceId,
        expectedRevision,
        ownerKey,
        expiresAt: new Date(Date.now() + 120_000),
      });
    });
    return publicState(operation);
  } catch (error) {
    if (isUniqueViolation(error)) throw new EscalaSolverError("SOLVER_BUSY");
    throw error;
  }
}

function capability(operation: Operation) {
  return { operationId: operation.id, cancelToken: solverCapability(operation.id, operation.ownerKey) };
}

export async function cancelGenerationOperation(actor: EscalaActor, ownerKey: string, operationId: string) {
  const operation = await owned(actor, ownerKey, operationId);
  if (final.includes(operation.state as (typeof final)[number])) return publicState(operation);
  const created = await operations().where({ id: operation.id, state: "CREATED" }).updateAndCount({ state: "CANCELLED", finishedAt: new Date() });
  if (!created) {
    await operations().where({ id: operation.id, state: "RUNNING" }).updateAndCount({ state: "CANCEL_REQUESTED" });
    const current = await readOperation(operation.id);
    if (current.state === "CANCEL_REQUESTED") {
      const state = await cancelSolverOperation(capability(current));
      // A completed Python calculation is stopped work, but cancellation won the app CAS.
      if (state !== "CANCEL_REQUESTED")
        await operations()
          .where({ id: operation.id, state: "CANCEL_REQUESTED" })
          .updateAndCount({ state: state === "TIMED_OUT" ? "TIMED_OUT" : "CANCELLED", finishedAt: new Date() });
    }
  }
  return publicState(await readOperation(operation.id));
}

export async function generationOperationStatus(actor: EscalaActor, ownerKey: string, operationId: string) {
  const operation = await owned(actor, ownerKey, operationId);
  const now = new Date();
  if (active.includes(operation.state as (typeof active)[number]) && operation.expiresAt <= now) {
    const overdue = () =>
      operations()
        .where({ id: operationId })
        .where(row => row.expiresAt.lte(now));
    const data = { state: "TIMED_OUT" as const, finishedAt: now };
    if (operation.state === "CREATED") {
      const unclaimed = await overdue().where({ state: "CREATED" }).updateAndCount(data);
      if (unclaimed) return publicState({ ...operation, ...data });
    }

    // A claim racing expiry can win before the CREATED CAS. Expire only a
    // still-active row; never replace a completion or confirmed cancellation.
    const expired = await overdue()
      .where(row => row.state.in([...running]))
      .updateAndCount(data);
    if (expired) {
      try {
        await cancelSolverOperation(capability(operation));
      } catch {
        /* The solver's independent process deadline remains in force. */
      }
    }
    return publicState(await readOperation(operationId));
  }
  if (operation.state === "CANCEL_REQUESTED") return cancelGenerationOperation(actor, ownerKey, operationId);
  return publicState(operation);
}

function assertOperationVersion(operation: Operation, workspaceId: string, expectedRevision: number) {
  if (operation.workspaceId !== workspaceId || operation.expectedRevision !== expectedRevision) {
    throw new EscalaError(409, "ESCALA_OPERATION_CHANGED", "Este cálculo pertence a outra versão da escala. Gere uma nova proposta.");
  }
}

function assertOperationActiveForDelivery(operation: Operation) {
  if (operation.state === "CANCELLED" || operation.state === "CANCEL_REQUESTED") throw new EscalaSolverError("SOLVER_CANCELLED");
  if (operation.state === "TIMED_OUT" || operation.expiresAt <= new Date()) throw new EscalaSolverError("SOLVER_TIMED_OUT");
}

function operationStateConflict() {
  return new EscalaError(409, "ESCALA_OPERATION_CHANGED", "O estado do cálculo mudou. Confira a revisão antes de gerar uma nova proposta.");
}

export async function runGenerationOperation(
  actor: EscalaActor,
  ownerKey: string,
  operationId: string,
  workspaceId: string,
  expectedRevision: number,
  signal: AbortSignal,
  comparisonReference?: unknown,
) {
  const operation = await owned(actor, ownerKey, operationId);
  assertOperationVersion(operation, workspaceId, expectedRevision);
  const scope = { id: operationId, tenantId: actor.tenantId, ownerKey, workspaceId, expectedRevision };
  const rejectLostTransition = async (): Promise<never> => {
    const current = await owned(actor, ownerKey, operationId);
    assertOperationVersion(current, workspaceId, expectedRevision);
    assertOperationActiveForDelivery(current);
    await recheckEscalaGeneration(actor, workspaceId, expectedRevision);
    throw operationStateConflict();
  };
  const rejectAborted = async (): Promise<never> => {
    await cancelGenerationOperation(actor, ownerKey, operationId).catch(() => undefined);
    throw new EscalaSolverError("SOLVER_CANCELLED");
  };
  if (signal.aborted) return rejectAborted();
  const startedAt = new Date();
  const claimed = await operations()
    .where({ ...scope, state: "CREATED" })
    .where(row => row.expiresAt.gt(startedAt))
    .updateAndCount({ state: "RUNNING", startedAt });
  if (!claimed) return rejectLostTransition();

  let proposal: Awaited<ReturnType<typeof generateEscala>>;
  try {
    proposal = await generateEscala(actor, workspaceId, expectedRevision, {
      ...capability(operation),
      signal,
      ...(comparisonReference === undefined ? {} : { comparisonReference }),
    });
  } catch (error) {
    if (signal.aborted || (error instanceof EscalaSolverError && error.code === "SOLVER_CANCELLED")) return rejectAborted();
    const finishedAt = new Date();
    const failed = await operations()
      .where({ ...scope, state: "RUNNING" })
      .where(row => row.expiresAt.gt(finishedAt))
      .updateAndCount({ state: error instanceof EscalaSolverError && error.code === "SOLVER_TIMED_OUT" ? "TIMED_OUT" : "FAILED", finishedAt });
    if (!failed) return rejectLostTransition();
    throw error;
  }

  if (signal.aborted) return rejectAborted();
  const finishedAt = new Date();
  const completed = await operations()
    .where({ ...scope, state: "RUNNING" })
    .where(row => row.expiresAt.gt(finishedAt))
    .updateAndCount({ state: "COMPLETED", finishedAt });
  if (!completed) return rejectLostTransition();
  const current = await owned(actor, ownerKey, operationId);
  assertOperationVersion(current, workspaceId, expectedRevision);
  assertOperationActiveForDelivery(current);
  if (current.state !== "COMPLETED") throw operationStateConflict();
  // COMPLETED records calculation lifecycle, not permission to deliver its result.
  await recheckEscalaGeneration(actor, workspaceId, expectedRevision);
  if (signal.aborted) return rejectAborted();
  assertOperationActiveForDelivery(current);
  return proposal;
}
