import { recoveryScope } from "./recovery-scope.server";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { fromDbList } from "@/lib/db-values";
import {
  decodeEscalaSessionCookie,
  ESCALA_ACCESS_COOKIE,
  escalaModuleTenantSlug,
  EscalaSessionConfigurationError,
  hashEscalaSessionToken,
} from "./module-session";
import { resolveEscalaOperatorSession, type EscalaOperatorSessionResolution } from "./operator-session-policy";
import { decideEscalaPermission, ESCALA_CAPABILITIES } from "./permissions";
import { canonicalBranchCode } from "../branch/branch-code";
import type { EscalaClientAccess } from "./access-view";

export type EscalaScopedSessionContext = Extract<EscalaOperatorSessionResolution, { kind: "resolved" }>;

export function escalaScopedClientAccess(session: EscalaScopedSessionContext): EscalaClientAccess {
  const principal = session.principal;
  const codes = [...new Set(principal.branchGrants.map(grant => canonicalBranchCode(grant.branchCode)))].sort();
  return {
    channel: "USERNAME",
    recoveryScope: recoveryScope("USERNAME", principal.tenantId, principal.id),
    roleLabel: "Operador",
    administrator: false,
    allBranches: false,
    expiresAt: new Date(session.expiresAtMs).toISOString(),
    branches: codes.flatMap(code => {
      const capabilities = ESCALA_CAPABILITIES.filter(
        capability => decideEscalaPermission({ principal, tenantId: principal.tenantId, mode: "SCOPED", branchCode: code }, capability).allowed,
      );
      return capabilities.length ? [{ code, label: `Filial ${code}`, capabilities }] : [];
    }),
  };
}

/**
 * Candidate persisted-session adapter. No password-session fallback or permission cache.
 * Account precedence and branch/action authorization belong to the caller; this reader must
 * be called again before exposing the result of a long-running operation.
 * Database failures propagate so the HTTP guard can report unavailability, not successful access.
 */
export async function verifyEscalaScopedSessionCookie(value: string | null | undefined): Promise<EscalaScopedSessionContext | null> {
  let token: string | null;
  try {
    token = decodeEscalaSessionCookie(value);
  } catch (error) {
    if (error instanceof EscalaSessionConfigurationError) throw error;
    return null;
  }
  if (!token) return null;
  const tenantSlug = escalaModuleTenantSlug();
  const tokenHash = hashEscalaSessionToken(token);
  return db.transaction(
    async tx => {
      // A repeatable snapshot keeps policy, operator version and grants coherent even if the ORM
      // loads relations with multiple queries. It does not replace reauthorization before delivery.
      const stored = await tx.orm.public.EscalaModuleSession.where({ tokenHash })
        .where(session => session.tenant.some(tenant => tenant.slug.eq(tenantSlug)))
        .select("id", "tenantId", "operatorId", "permissionVersion", "accessPolicyVersion", "createdAt", "expiresAt", "revokedAt")
        .include("tenant", tenant => tenant.select("id").include("escalaModuleAccessPolicy", policy => policy.select("tenantId", "mode", "version")))
        .include("operator", operator =>
          operator
            .select("id", "tenantId", "active", "permissionVersion")
            .include("branchGrants", grants => grants.select("tenantId", "operatorId", "branchCode", "active", "capabilities")),
        )
        .first();
      if (!stored?.tenant) return null;
      const tenant = stored.tenant;
      const operator = stored.operator
        ? { ...stored.operator, branchGrants: stored.operator.branchGrants.map(grant => ({ ...grant, capabilities: fromDbList(grant.capabilities) })) }
        : null;
      if (operator?.branchGrants.some(grant => grant.tenantId !== tenant.id || grant.operatorId !== operator.id)) return null;
      const resolved = resolveEscalaOperatorSession({
        tenantId: tenant.id,
        now: new Date(), // Check expiry after the database read, not before a potentially slow query.
        policy: tenant.escalaModuleAccessPolicy,
        session: stored,
        operator,
      });
      return resolved.kind === "resolved" ? resolved : null;
    },
    { isolationLevel: "RepeatableRead", timeout: 5_000 },
  );
}

export async function getEscalaScopedModuleSession(): Promise<EscalaScopedSessionContext | null> {
  const jar = await cookies();
  return verifyEscalaScopedSessionCookie(jar.get(ESCALA_ACCESS_COOKIE)?.value);
}
