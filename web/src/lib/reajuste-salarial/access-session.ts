import { cookies } from "next/headers";
import { moduleSessionCookie, newSessionToken, sessionCookieOptions, sessionExpiry, sessionTtlMinutes } from "@/lib/auth/module-session-cookie";
import { and, db, or } from "@/lib/db";

export const REAJUSTE_ACCESS_COOKIE = "perfectutilitares.reajuste-salarial-access";
const REAJUSTE_STANDARD_OPERATOR = "Dp Planalto";

export type ReajusteModuleSessionContext = {
  id: string;
  tenantId: string;
  role: "STANDARD";
  operatorName: string;
  expiresAt: Date;
};

const reajusteCookie = moduleSessionCookie({ secretVariable: "REAJUSTE_ACCESS_COOKIE_SECRET", namespace: "reajuste-salarial:" });

export const encodeReajusteSessionCookie = reajusteCookie.encode;
export const decodeReajusteSessionCookie = reajusteCookie.decode;
export const reajusteSessionCookieOptions = sessionCookieOptions;

export async function createReajusteModuleSession() {
  const tenant = await db.orm.public.Tenant.select("id").first({ slug: process.env.DEFAULT_TENANT_SLUG?.trim() || "principal" });
  if (!tenant) throw new Error("Default tenant was not found");

  const now = new Date();
  const { expiresAt, maxAgeSeconds } = sessionExpiry(now, sessionTtlMinutes(process.env.REAJUSTE_ACCESS_SESSION_TTL_MINUTES));
  const token = newSessionToken();
  const excessActiveSessions = await db.orm.public.ReajusteSalarialSession.where(session =>
    and(session.tenantId.eq(tenant.id), session.revokedAt.isNull(), session.expiresAt.gt(now)),
  )
    .select("id")
    .orderBy(session => session.createdAt.desc())
    .offset(19)
    .limit(1_000)
    .all();

  const session = await db.transaction(async tx => {
    const revokedBefore = new Date(now.getTime() - 24 * 60 * 60_000);
    await tx.orm.public.ReajusteSalarialSession.where(session => or(session.expiresAt.lt(now), session.revokedAt.lt(revokedBefore))).deleteAndCount();
    const excessIds = excessActiveSessions.map(({ id }) => id);
    await tx.orm.public.ReajusteSalarialSession.where(session => session.id.in(excessIds)).deleteAndCount();
    const created = await tx.orm.public.ReajusteSalarialSession.select("id").create({
      tenantId: tenant.id,
      tokenHash: reajusteCookie.hashToken(token),
      operatorName: REAJUSTE_STANDARD_OPERATOR,
      expiresAt,
    });
    await tx.orm.public.AuditLog.create({
      action: "LOGIN",
      entity: "ReajusteSalarialSession",
      entityId: created.id,
      metadata: {
        accessChannel: "REAJUSTE_SALARIAL_MODULE_PASSWORD",
        accessLevel: "STANDARD",
        operatorName: REAJUSTE_STANDARD_OPERATOR,
      },
    });
    return created;
  });

  return {
    id: session.id,
    value: encodeReajusteSessionCookie(token),
    expiresAt,
    maxAgeSeconds,
    operatorName: REAJUSTE_STANDARD_OPERATOR,
    role: "STANDARD" as const,
  };
}

export async function verifyReajusteModuleSessionCookie(cookieValue: string | null | undefined): Promise<ReajusteModuleSessionContext | null> {
  let token: string | null;
  try {
    token = decodeReajusteSessionCookie(cookieValue);
  } catch {
    return null;
  }
  if (!token) return null;

  const hash = reajusteCookie.hashToken(token);
  const session = await db.orm.public.ReajusteSalarialSession.where(row => and(row.tokenHash.eq(hash), row.revokedAt.isNull(), row.expiresAt.gt(new Date())))
    .select("id", "tenantId", "operatorName", "expiresAt")
    .first();
  return session ? { ...session, role: "STANDARD" } : null;
}

export async function getReajusteModuleSession() {
  const cookieStore = await cookies();
  return verifyReajusteModuleSessionCookie(cookieStore.get(REAJUSTE_ACCESS_COOKIE)?.value);
}

export async function revokeReajusteModuleSessionCookie(cookieValue: string | null | undefined) {
  let token: string | null;
  try {
    token = decodeReajusteSessionCookie(cookieValue);
  } catch {
    return;
  }
  if (!token) return;

  await db.orm.public.ReajusteSalarialSession.where({ tokenHash: reajusteCookie.hashToken(token), revokedAt: null }).updateAndCount({ revokedAt: new Date() });
}
