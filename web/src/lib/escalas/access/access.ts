import type { AppSession } from "@/auth";
import { db, type DatabaseExecutor, type Transaction } from "@/lib/db";
import { fromDbList } from "@/lib/db-values";
import { canonicalBranchCode } from "../branch/branch-code";

import { EscalaError } from "../errors";
import { decideEscalaPermission, ESCALA_CAPABILITY_LABELS, type EscalaCapability, type EscalaPermissionContext } from "./permissions";
import { resolveEscalaPermissionScope } from "./permission-scope";
import { resolveEscalaOperatorSession } from "./operator-session-policy";
export { EscalaError } from "../errors";

export type EscalaActor = {
  userId: string | null;
  tenantId: string;
  admin: boolean;
  moduleSessionId?: string;
  accountSessionId?: string;
  accountSecurityVersion?: number;
};
export type EscalaPermission = { canEdit: boolean; canPublish: boolean };

/** Serializes module policy/grant/session changes and final writes in the same tenant. */
export async function lockEscalaAccess(tx: Transaction, tenantId: string) {
  const key = `escala-access:${tenantId}`;
  await tx.execute(tx.raw.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.affectedCount().build());
}

async function currentEscalaPermissionContext(actor: EscalaActor, executor: DatabaseExecutor = db): Promise<EscalaPermissionContext> {
  const orm = executor.orm.public;
  const policy = await orm.EscalaModuleAccessPolicy.first({ tenantId: actor.tenantId });
  if (actor.userId) {
    if (executor !== db) {
      await executor.execute(
        executor.raw.sql`SELECT "id" FROM "User" WHERE "id" = ${actor.userId} AND "tenantId" = ${actor.tenantId} FOR SHARE`.affectedCount().build(),
      );
    }
    const user = await orm.User.where({ id: actor.userId, tenantId: actor.tenantId }).select("id", "tenantId", "status", "role", "securityVersion").first();
    if (
      !user ||
      user.id !== actor.userId ||
      user.tenantId !== actor.tenantId ||
      user.status !== "ACTIVE" ||
      (actor.admin && user.role !== "ADMIN") ||
      (actor.accountSecurityVersion !== undefined && actor.accountSecurityVersion !== user.securityVersion)
    ) {
      throw new EscalaError(403, "ESCALA_ACCESS_REQUIRED", "O acesso da conta mudou. Entre novamente.");
    }
    actor.accountSecurityVersion = user.securityVersion;
    const grants =
      user.role === "ADMIN"
        ? []
        : await orm.EscalaBranchAccess.where({ tenantId: actor.tenantId, userId: user.id }).select("tenantId", "userId", "branchCode", "role").all();
    return {
      tenantId: actor.tenantId,
      mode: policy?.mode ?? "ADMIN_ONLY",
      principal: { kind: "account", id: user.id, tenantId: actor.tenantId, status: user.status, role: user.role, branchGrants: grants },
    };
  }
  if (actor.moduleSessionId) {
    const session = await orm.EscalaModuleSession.where({ id: actor.moduleSessionId, tenantId: actor.tenantId })
      .include("operator", operator => operator.include("branchGrants"))
      .first();
    const operator = session?.operator
      ? { ...session.operator, branchGrants: session.operator.branchGrants.map(grant => ({ ...grant, capabilities: fromDbList(grant.capabilities) })) }
      : null;
    const resolved = resolveEscalaOperatorSession({ tenantId: actor.tenantId, now: new Date(), policy, session, operator });
    if (resolved.kind === "resolved") return { tenantId: actor.tenantId, mode: "SCOPED", principal: resolved.principal };
  }
  throw new EscalaError(401, "ESCALA_ACCESS_REQUIRED", "O acesso expirou ou foi revogado. Entre novamente.");
}

export async function requireEscalaCapability(actor: EscalaActor, capability: EscalaCapability, branchCode?: string, executor: DatabaseExecutor = db) {
  const context = { ...(await currentEscalaPermissionContext(actor, executor)), branchCode };
  if (!decideEscalaPermission(context, capability).allowed)
    throw new EscalaError(
      403,
      "ESCALA_ACTION_FORBIDDEN",
      `Este acesso não permite realizar esta ação nesta filial. Falta a permissão para ${ESCALA_CAPABILITY_LABELS[capability] ?? capability}; peça-a à administração.`,
    );
  return context;
}

export function escalaActor(session: AppSession): EscalaActor {
  if (session.user.status !== "ACTIVE" || !session.user.tenantId) {
    throw new EscalaError(403, "ESCALA_TENANT_REQUIRED", "É necessário um usuário ativo vinculado a uma empresa para acessar Escalas.");
  }
  return {
    userId: session.user.id,
    tenantId: session.user.tenantId,
    admin: session.user.role === "ADMIN",
    ...(session.escalaSessionId ? { accountSessionId: session.escalaSessionId } : {}),
  };
}

export async function branchPermission(actor: EscalaActor, branchCode: string): Promise<EscalaPermission> {
  const context = { ...(await currentEscalaPermissionContext(actor)), branchCode: canonicalBranchCode(branchCode) };
  if (!decideEscalaPermission(context, "workspace.read").allowed)
    throw new EscalaError(403, "ESCALA_BRANCH_FORBIDDEN", "Você não possui acesso a esta filial.");
  return { canEdit: decideEscalaPermission(context, "workspace.save").allowed, canPublish: decideEscalaPermission(context, "workspace.publish").allowed };
}

export async function allowedBranches(actor: EscalaActor, capability: EscalaCapability = "workspace.read"): Promise<string[] | null> {
  const scope = resolveEscalaPermissionScope(await currentEscalaPermissionContext(actor), capability);
  return scope.kind === "all" ? null : scope.kind === "branches" ? [...scope.branchCodes] : [];
}

export function requireEscalaPermission(permission: EscalaPermission, action: "edit" | "publish") {
  if (!(action === "publish" ? permission.canPublish : permission.canEdit)) {
    throw new EscalaError(
      403,
      "ESCALA_ACTION_FORBIDDEN",
      action === "publish" ? "Você não possui permissão para publicar escalas desta filial." : "Você não possui permissão para alterar escalas desta filial.",
    );
  }
}
