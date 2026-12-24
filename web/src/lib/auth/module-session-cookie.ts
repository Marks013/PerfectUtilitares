/**
 * Mecânica comum dos cookies de sessão dos módulos: assinatura, verificação, hash guardado no banco,
 * atributos e prazo. Quem pode entrar e o que é gravado continua em cada módulo.
 * Mudar qualquer formato aqui derruba quem está logado.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const MIN_COOKIE_SECRET_LENGTH = 32;
const DEFAULT_TTL_MINUTES = 480;
const MIN_TTL_MINUTES = 15;
const MAX_TTL_MINUTES = 24 * 60;

/** Separa o valor em token e assinatura; `null` recusa o formato antes de o segredo ser lido. */
type CookieSplitter = (value: string) => readonly [token: string, signature: string] | null;

/** Token com 32 caracteres ou mais; um terceiro campo vazio é ignorado. */
const splitSessionCookie: CookieSplitter = value => {
  const [token, signature, extra] = value.split(".");
  if (extra || !token || !signature || token.length < 32) return null;
  return [token, signature];
};

type ModuleSessionCookieSettings = {
  /** Variável de ambiente com o segredo da assinatura. */
  secretVariable: string;
  /** Prefixo que impede usar o cookie ou o hash de um módulo em outro. */
  namespace: string;
  split?: CookieSplitter;
  configurationError?: () => Error;
};

export function moduleSessionCookie({
  secretVariable,
  namespace,
  split = splitSessionCookie,
  configurationError = () => new Error(`${secretVariable} is not configured securely`),
}: ModuleSessionCookieSettings) {
  function secret() {
    const value = process.env[secretVariable]?.trim();
    if (!value || value.length < MIN_COOKIE_SECRET_LENGTH) throw configurationError();
    return value;
  }

  const signature = (token: string) => createHmac("sha256", secret()).update(`${namespace}${token}`).digest("base64url");

  return {
    hashToken: (token: string) => createHash("sha256").update(`${namespace}${token}`).digest("hex"),
    encode: (token: string) => `${token}.${signature(token)}`,
    /** Devolve o token somente quando a assinatura confere; lança se o segredo não estiver configurado. */
    decode(value: string | null | undefined) {
      if (!value) return null;
      const parts = split(value);
      if (!parts) return null;
      const [token, signed] = parts;
      const expected = Buffer.from(signature(token));
      const received = Buffer.from(signed);
      return expected.length === received.length && timingSafeEqual(expected, received) ? token : null;
    },
  };
}

export function newSessionToken() {
  return randomBytes(32).toString("base64url");
}

export function sessionTtlMinutes(configured: string | undefined) {
  const minutes = Number(configured);
  return Number.isInteger(minutes) && minutes >= MIN_TTL_MINUTES && minutes <= MAX_TTL_MINUTES ? minutes : DEFAULT_TTL_MINUTES;
}

export function sessionExpiry(now: Date, ttlMinutes: number) {
  return { expiresAt: new Date(now.getTime() + ttlMinutes * 60_000), maxAgeSeconds: ttlMinutes * 60 };
}

export function sessionCookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    maxAge: maxAgeSeconds,
    path: "/",
    sameSite: "strict" as const,
    secure: process.env.NODE_ENV === "production",
  };
}
