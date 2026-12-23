import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { and, db, or } from "@/lib/db";

export const REAJUSTE_ACCESS_COOKIE = "perfectutilitares.reajuste-salarial-access";
const DEFAULT_TTL_MINUTES = 480;
const MIN_COOKIE_SECRET_LENGTH = 32;
const REAJUSTE_STANDARD_OPERATOR = "Dp Planalto";

export type ReajusteModuleSessionContext = {
  id: string;
  tenantId: string;
  role: "STANDARD";
  operatorName: string;
  expiresAt: Date;
};

function cookieSecret() {
  const value = process.env.REAJUSTE_ACCESS_COOKIE_SECRET?.trim();
  if (!value || value.length < MIN_COOKIE_SECRET_LENGTH) {
    throw new Error("REAJUSTE_ACCESS_COOKIE_SECRET is not configured securely");
  }
  return value;
}

function sessionTtlMinutes() {
  const parsed = Number(process.env.REAJUSTE_ACCESS_SESSION_TTL_MINUTES);
  return Number.isInteger(parsed) && parsed >= 15 && parsed <= 24 * 60 ? parsed : DEFAULT_TTL_MINUTES;
}

function signToken(token: string) {
  return createHmac("sha256", cookieSecret()).update(`reajuste-salarial:${token}`).digest("base64url");
}

function tokenHash(token: string) {
  return createHash("sha256").update(`reajuste-salarial:${token}`).digest("hex");
}

export function encodeReajusteSessionCookie(token: string) {
  return `${token}.${signToken(token)}`;
}

export function decodeReajusteSessionCookie(value: string | null | undefined) {
  if (!value) return null;
  const [token, signature, extra] = value.split(".");
  if (extra || !token || !signature || token.length < 32) return null;

  const expected = Buffer.from(signToken(token));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    return null;
  }
  return token;
}

export function reajusteSessionCookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    maxAge: maxAgeSeconds,
    path: "/",
    sameSite: "strict" as const,
    secure: process.env.NODE_ENV === "production",
  };
}

export async function createReajusteModuleSession() {
  const tenant = await db.orm.public.Tenant.select("id").first({ slug: process.env.DEFAULT_TENANT_SLUG?.trim() || "principal" });
  if (!tenant) throw new Error("Default tenant was not found");

  const now = new Date();
  const ttlMinutes = sessionTtlMinutes();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000);
  const token = randomBytes(32).toString("base64url");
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
      tokenHash: tokenHash(token),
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
    maxAgeSeconds: ttlMinutes * 60,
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

  const hash = tokenHash(token);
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

  await db.orm.public.ReajusteSalarialSession.where({ tokenHash: tokenHash(token), revokedAt: null }).updateAndCount({ revokedAt: new Date() });
}
