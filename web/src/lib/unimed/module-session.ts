import { cookies } from "next/headers";
import { moduleSessionCookie, newSessionToken, sessionCookieOptions, sessionExpiry, sessionTtlMinutes } from "@/lib/auth/module-session-cookie";
import { and, db, or } from "@/lib/db";
import type { UnimedAccessLevel } from "@/lib/unimed/types";

export const UNIMED_ACCESS_COOKIE = "perfectutilitares.unimed-access";

export type UnimedModuleRole = "STANDARD" | "ADMIN";

export type UnimedModuleSessionContext = {
  id: string;
  tenantId: string;
  level: UnimedAccessLevel;
  role: UnimedModuleRole;
  operatorName: string;
  expiresAt: Date;
};

type ModuleSessionAudit = {
  accessChannel: string;
  auditEntity: string;
};

const UNIMED_SESSION_AUDIT: ModuleSessionAudit = {
  accessChannel: "UNIMED_MODULE_PASSWORD",
  auditEntity: "UnimedModuleSession",
};

const unimedCookie = moduleSessionCookie({ secretVariable: "UNIMED_ACCESS_COOKIE_SECRET", namespace: "" });

export const encodeUnimedSessionCookie = unimedCookie.encode;
export const decodeUnimedSessionCookie = unimedCookie.decode;
export const unimedSessionCookieOptions = sessionCookieOptions;

export async function createUnimedModuleSession(role: UnimedModuleRole, operatorName: string, audit: ModuleSessionAudit = UNIMED_SESSION_AUDIT) {
  const tenant = await db.orm.public.Tenant.select("id").first({ slug: process.env.DEFAULT_TENANT_SLUG?.trim() || "principal" });
  if (!tenant) {
    throw new Error("Default tenant was not found");
  }

  const now = new Date();
  const { expiresAt, maxAgeSeconds } = sessionExpiry(now, sessionTtlMinutes(process.env.UNIMED_ACCESS_SESSION_TTL_MINUTES));
  const token = newSessionToken();
  const level: UnimedAccessLevel = role === "ADMIN" ? "ADMIN" : "OPERATOR";
  const normalizedOperatorName = operatorName.trim().replace(/\s+/g, " ");
  const excessActiveSessions = await db.orm.public.UnimedModuleSession.where(session =>
    and(session.tenantId.eq(tenant.id), session.level.eq(level), session.revokedAt.isNull(), session.expiresAt.gt(now)),
  )
    .select("id")
    .orderBy(session => session.createdAt.desc())
    .offset(19)
    .limit(1_000)
    .all();

  const session = await db.transaction(async tx => {
    const revokedBefore = new Date(now.getTime() - 24 * 60 * 60_000);
    await tx.orm.public.UnimedModuleSession.where(row => or(row.expiresAt.lt(now), row.revokedAt.lt(revokedBefore))).deleteAndCount();
    const excessIds = excessActiveSessions.map(({ id }) => id);
    await tx.orm.public.UnimedModuleSession.where(row => row.id.in(excessIds)).deleteAndCount();
    const created = await tx.orm.public.UnimedModuleSession.select("id").create({
      tenantId: tenant.id,
      tokenHash: unimedCookie.hashToken(token),
      level,
      operatorName: normalizedOperatorName,
      expiresAt,
    });
    await tx.orm.public.AuditLog.create({
      action: "LOGIN",
      entity: audit.auditEntity,
      entityId: created.id,
      metadata: {
        accessChannel: audit.accessChannel,
        accessLevel: level,
        operatorName: normalizedOperatorName,
      },
    });
    return created;
  });

  return {
    id: session.id,
    value: encodeUnimedSessionCookie(token),
    expiresAt,
    maxAgeSeconds,
    operatorName: normalizedOperatorName,
    role,
  };
}

export async function verifyUnimedModuleSessionCookie(cookieValue: string | null | undefined): Promise<UnimedModuleSessionContext | null> {
  let token: string | null;
  try {
    token = decodeUnimedSessionCookie(cookieValue);
  } catch {
    return null;
  }
  if (!token) return null;

  const hash = unimedCookie.hashToken(token);
  const session = await db.orm.public.UnimedModuleSession.where(row => and(row.tokenHash.eq(hash), row.revokedAt.isNull(), row.expiresAt.gt(new Date())))
    .select("id", "tenantId", "level", "operatorName", "expiresAt")
    .first();
  if (!session) return null;

  return {
    ...session,
    role: session.level === "ADMIN" ? "ADMIN" : "STANDARD",
  };
}

export async function getUnimedModuleSession() {
  const cookieStore = await cookies();
  return verifyUnimedModuleSessionCookie(cookieStore.get(UNIMED_ACCESS_COOKIE)?.value);
}

export async function revokeUnimedModuleSessionCookie(cookieValue: string | null | undefined) {
  let token: string | null;
  try {
    token = decodeUnimedSessionCookie(cookieValue);
  } catch {
    return;
  }
  if (!token) return;
  await db.orm.public.UnimedModuleSession.where({ tokenHash: unimedCookie.hashToken(token), revokedAt: null }).updateAndCount({ revokedAt: new Date() });
}
