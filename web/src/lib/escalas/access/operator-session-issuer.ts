import { randomBytes } from "node:crypto";
import { and, db } from "@/lib/db";
import { fromDbList } from "@/lib/db-values";
import { encodeEscalaSessionCookie, escalaModuleTenantSlug, escalaSessionTtlMinutes, hashEscalaSessionToken } from "./module-session";
import { normalizeEscalaOperatorUsername } from "./operator-username";
import { resolveEscalaPermissionScope } from "./permission-scope";
import { lockEscalaAccess } from "./access";

const MAX_ACTIVE_SESSIONS = 20;
const REJECTION_LIMIT = 5;
const REJECTION_WINDOW_MS = 5 * 60_000;
const validVersion = (version: number) => Number.isInteger(version) && version > 0 && version <= 2_147_483_647;

export class EscalaLoginRejectionLimitError extends Error {
  constructor(readonly resetAt: Date) {
    super("Escalas login rejection limit reached");
  }
}

/**
 * Candidate username-only admission: identifies an existing operator, never creates an account.
 * The HTTP caller must enforce origin/rate limits and preserve authenticated-account precedence.
 * Admin changes must increment the operator/policy version in their transaction. Current readers
 * reject any session made obsolete by a change after this transaction's admission checks.
 */
export async function createEscalaScopedModuleSession(username: unknown, rejectedKey?: string) {
  const usernameNormalized = normalizeEscalaOperatorUsername(username);
  if (!usernameNormalized && !rejectedKey) return null;
  return db.transaction(
    async tx => {
      const orm = tx.orm.public;
      const tenant = await orm.Tenant.select("id").first({ slug: escalaModuleTenantSlug() });
      if (!tenant) return null;
      await lockEscalaAccess(tx, tenant.id);

      // Evaluate and record rejections under the same lock as nominal admission.
      // A streak of valid admissions never creates or resets this bucket.
      const attemptedAt = new Date();
      const bucket = rejectedKey ? await orm.ApiRateLimitBucket.select("count", "resetAt").first({ key: rejectedKey }) : null;
      const current = bucket && bucket.resetAt > attemptedAt ? bucket : null;
      if (current && current.count >= REJECTION_LIMIT) throw new EscalaLoginRejectionLimitError(current.resetAt);
      const reject = async () => {
        if (rejectedKey) {
          const data = {
            count: (current?.count ?? 0) + 1,
            resetAt: current?.resetAt ?? new Date(attemptedAt.getTime() + REJECTION_WINDOW_MS),
            updatedAt: attemptedAt,
          };
          await orm.ApiRateLimitBucket.upsert({ create: { key: rejectedKey, ...data }, update: data, conflictOn: ["key"] });
        }
        return null;
      };
      if (!usernameNormalized) return reject();

      // Serializes admissions for this operator only. ReadCommitted lets a waiter see sessions
      // committed by its predecessor before it chooses which 19 existing sessions to retain.
      const locked = await tx.query(
        tx.raw.sql`
      SELECT "id" FROM "EscalaOperator"
      WHERE "tenantId" = ${tenant.id} AND "usernameNormalized" = ${usernameNormalized}
      FOR UPDATE
    `
          .returnsRow({ id: "pg/text@1" })
          .build(),
      );
      if (locked.length !== 1) return reject();
      const operator = await orm.EscalaOperator.where({ tenantId: tenant.id, id: locked[0].id })
        .select("id", "tenantId", "usernameNormalized", "active", "permissionVersion")
        .include("branchGrants", grants => grants.select("tenantId", "operatorId", "branchCode", "active", "capabilities"))
        .first();
      if (
        !operator ||
        operator.id !== locked[0].id ||
        operator.tenantId !== tenant.id ||
        operator.usernameNormalized !== usernameNormalized ||
        !operator.active ||
        !validVersion(operator.permissionVersion) ||
        operator.branchGrants.some(grant => grant.tenantId !== tenant.id || grant.operatorId !== operator.id)
      )
        return reject();
      const policy = await orm.EscalaModuleAccessPolicy.select("tenantId", "mode", "version").first({ tenantId: tenant.id });
      if (!policy || policy.tenantId !== tenant.id || policy.mode !== "SCOPED" || !validVersion(policy.version)) return reject();
      const branchGrants = operator.branchGrants.map(grant => ({ ...grant, capabilities: fromDbList(grant.capabilities) }));
      const scope = resolveEscalaPermissionScope(
        {
          tenantId: tenant.id,
          mode: policy.mode,
          principal: { kind: "operator", id: operator.id, tenantId: tenant.id, active: operator.active, branchGrants },
        },
        "workspace.read",
      );
      if (scope.kind !== "branches" || scope.branchCodes.length === 0) return reject();

      const now = new Date(),
        ttl = escalaSessionTtlMinutes(),
        expiresAt = new Date(now.getTime() + ttl * 60_000);
      const token = randomBytes(32).toString("base64url");
      const value = encodeEscalaSessionCookie(token); // Configuration failure precedes every write.
      const activeSessions = orm.EscalaModuleSession.where(session =>
        and(session.tenantId.eq(tenant.id), session.operatorId.eq(operator.id), session.revokedAt.isNull(), session.expiresAt.gt(now)),
      );
      const retained = await activeSessions
        .select("id")
        .orderBy([session => session.createdAt.desc(), session => session.id.desc()])
        .limit(MAX_ACTIVE_SESSIONS - 1)
        .all();
      await activeSessions.where(session => session.id.notIn(retained.map(item => item.id))).updateAndCount({ revokedAt: now });
      const session = await orm.EscalaModuleSession.select("id").create({
        tenantId: tenant.id,
        operatorId: operator.id,
        tokenHash: hashEscalaSessionToken(token),
        permissionVersion: operator.permissionVersion,
        accessPolicyVersion: policy.version,
        createdAt: now,
        expiresAt,
      });
      await orm.AuditLog.create({
        action: "LOGIN",
        entity: "EscalaModuleSession",
        entityId: session.id,
        metadata: {
          accessChannel: "ESCALAS_USERNAME_ONLY",
          tenantId: tenant.id,
          operatorId: operator.id,
          permissionVersion: operator.permissionVersion,
          accessPolicyVersion: policy.version,
        },
      });
      return { id: session.id, value, expiresAt, maxAgeSeconds: ttl * 60 };
    },
    { isolationLevel: "ReadCommitted", timeout: 5_000 },
  );
}
