import { moduleSessionCookie, sessionCookieOptions, sessionTtlMinutes } from "@/lib/auth/module-session-cookie";
import { db } from "@/lib/db";
import { lockEscalaAccess } from "./access";

export const ESCALA_ACCESS_COOKIE = "perfectutilitares.escalas-access";

export class EscalaSessionConfigurationError extends Error {
  constructor() {
    super("Operational cookie secret is not configured securely");
    this.name = "EscalaSessionConfigurationError";
  }
}

export function escalaModuleTenantSlug() {
  return process.env.DEFAULT_TENANT_SLUG?.trim() || "principal";
}
/** Só aceita o formato exato emitido: token e assinatura de 32 bytes em Base64url sem preenchimento. */
function splitEscalaCookie(value: string) {
  const parts = value.split(".");
  if (parts.length !== 2) return null;
  const [token, signed] = parts;
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  // A 32-byte HMAC uses 43 unpadded Base64url characters with two zero bits at the end.
  if (!signed || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(signed)) return null;
  return [token, signed] as const;
}

// O segredo é o mesmo da Unimed; o prefixo separa as assinaturas e os hashes.
const escalaCookie = moduleSessionCookie({
  secretVariable: "UNIMED_ACCESS_COOKIE_SECRET",
  namespace: "escalas:",
  split: splitEscalaCookie,
  configurationError: () => new EscalaSessionConfigurationError(),
});

export function escalaSessionTtlMinutes() {
  return sessionTtlMinutes(process.env.ESCALAS_ACCESS_SESSION_TTL_MINUTES?.trim() || process.env.UNIMED_ACCESS_SESSION_TTL_MINUTES);
}
export const hashEscalaSessionToken = escalaCookie.hashToken;
export const encodeEscalaSessionCookie = escalaCookie.encode;
export const decodeEscalaSessionCookie = escalaCookie.decode;
export const escalaSessionCookieOptions = sessionCookieOptions;

export async function revokeEscalaModuleSessionCookie(value: string | null | undefined) {
  let token: string | null;
  try {
    token = decodeEscalaSessionCookie(value);
  } catch (error) {
    if (error instanceof EscalaSessionConfigurationError) throw error;
    return;
  }
  if (!token) return;
  const tokenHash = hashEscalaSessionToken(token);
  await db.transaction(async tx => {
    const session = await tx.orm.public.EscalaModuleSession.select("id", "tenantId").first({ tokenHash });
    if (!session) return;
    await lockEscalaAccess(tx, session.tenantId);
    await tx.orm.public.EscalaModuleSession.where({ id: session.id, tenantId: session.tenantId, tokenHash, revokedAt: null }).updateAndCount({
      revokedAt: new Date(),
    });
  });
}
