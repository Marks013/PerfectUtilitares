/**
 * Caracterização do formato dos cookies de sessão dos três módulos (Escalas, Unimed e Reajuste).
 * Os valores são literais de propósito: se um deles mudar, quem está logado cai.
 */
import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

import {
  decodeEscalaSessionCookie,
  encodeEscalaSessionCookie,
  ESCALA_ACCESS_COOKIE,
  EscalaSessionConfigurationError,
  escalaSessionCookieOptions,
  escalaSessionTtlMinutes,
  hashEscalaSessionToken,
  revokeEscalaModuleSessionCookie,
} from "@/lib/escalas/access/module-session";
import {
  createReajusteModuleSession,
  decodeReajusteSessionCookie,
  encodeReajusteSessionCookie,
  REAJUSTE_ACCESS_COOKIE,
  reajusteSessionCookieOptions,
  revokeReajusteModuleSessionCookie,
  verifyReajusteModuleSessionCookie,
} from "@/lib/reajuste-salarial/access-session";
import {
  createUnimedModuleSession,
  decodeUnimedSessionCookie,
  encodeUnimedSessionCookie,
  revokeUnimedModuleSessionCookie,
  UNIMED_ACCESS_COOKIE,
  unimedSessionCookieOptions,
  verifyUnimedModuleSessionCookie,
} from "@/lib/unimed/module-session";
import { dbFake } from "@/test/db-fake";

const SECRET = "segredo-de-caracterizacao-com-32+chars";
const TOKEN = "0123456789_ABCDEFGHIJ-abcdefghijklmnopqrstu";
const NOW = new Date("2026-03-10T12:00:00.000Z");

const modules = [
  {
    name: "Escalas",
    cookie: ESCALA_ACCESS_COOKIE,
    cookieName: "perfectutilitares.escalas-access",
    secretVariable: "UNIMED_ACCESS_COOKIE_SECRET",
    prefix: "escalas:",
    signature: "FKYAqgivm_f0GuAGuLHv15JzPJnUcpHetMpcBnGVSxc",
    encode: encodeEscalaSessionCookie,
    decode: decodeEscalaSessionCookie,
    options: escalaSessionCookieOptions,
  },
  {
    name: "Unimed",
    cookie: UNIMED_ACCESS_COOKIE,
    cookieName: "perfectutilitares.unimed-access",
    secretVariable: "UNIMED_ACCESS_COOKIE_SECRET",
    prefix: "",
    signature: "GmCoMBH5yxGgQxTtnB-uUiKCUKQllgf119EOAAjwTik",
    encode: encodeUnimedSessionCookie,
    decode: decodeUnimedSessionCookie,
    options: unimedSessionCookieOptions,
  },
  {
    name: "Reajuste",
    cookie: REAJUSTE_ACCESS_COOKIE,
    cookieName: "perfectutilitares.reajuste-salarial-access",
    secretVariable: "REAJUSTE_ACCESS_COOKIE_SECRET",
    prefix: "reajuste-salarial:",
    signature: "-o68nUxgmaoF2WcP8-z0GBegwVBtzxa97JBcEjvNaHk",
    encode: encodeReajusteSessionCookie,
    decode: decodeReajusteSessionCookie,
    options: reajusteSessionCookieOptions,
  },
] as const;

function stubSecrets() {
  vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", `  ${SECRET}  `);
  vi.stubEnv("REAJUSTE_ACCESS_COOKIE_SECRET", `  ${SECRET}  `);
  vi.stubEnv("DEFAULT_TENANT_SLUG", "");
}

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  stubSecrets();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe.each(modules)("cookie de sessão de $name", module => {
  const value = `${TOKEN}.${module.signature}`;

  it("mantém nome, formato e assinatura", () => {
    expect(module.cookie).toBe(module.cookieName);
    expect(module.encode(TOKEN)).toBe(value);
    expect(module.decode(value)).toBe(TOKEN);
  });

  it("recusa adulteração e assinatura de outro módulo", () => {
    for (const other of modules.filter(item => item.signature !== module.signature)) expect(module.decode(`${TOKEN}.${other.signature}`)).toBeNull();
    for (const invalid of [null, undefined, "", TOKEN, `${TOKEN}.`, `.${module.signature}`, `${value}x`, `x${value}`, `${value}.extra`, value.slice(0, -1)]) {
      expect(module.decode(invalid)).toBeNull();
    }
  });

  it("exige segredo com 32 caracteres sem contar espaços das pontas", () => {
    vi.stubEnv(module.secretVariable, ` ${"x".repeat(31)} `);
    expect(() => module.encode(TOKEN)).toThrow("is not configured securely");
    expect(() => module.decode(value)).toThrow("is not configured securely");
    // Cookie fora do formato é recusado antes de o segredo ser lido.
    expect(module.decode("curto.assinatura")).toBeNull();
    vi.stubEnv(module.secretVariable, "x".repeat(32));
    expect(module.encode(TOKEN)).toContain(`${TOKEN}.`);
  });

  it("mantém os atributos do cookie", () => {
    const expected = { httpOnly: true, maxAge: 60, path: "/", sameSite: "strict" };
    expect(module.options(60)).toEqual({ ...expected, secure: false });
    vi.stubEnv("NODE_ENV", "production");
    expect(module.options(60)).toEqual({ ...expected, secure: true });
  });
});

describe("regras de formato que diferem entre os módulos", () => {
  const sign = (prefix: string, token: string) => createHmac("sha256", SECRET).update(`${prefix}${token}`).digest("base64url");

  it("Escalas aceita somente token de 43 caracteres base64url", () => {
    for (const token of ["a".repeat(32), "a".repeat(44), `${"a".repeat(42)}!`]) {
      expect(decodeEscalaSessionCookie(`${token}.${sign("escalas:", token)}`)).toBeNull();
    }
  });

  it.each([
    ["Unimed", "", decodeUnimedSessionCookie],
    ["Reajuste", "reajuste-salarial:", decodeReajusteSessionCookie],
  ])("%s aceita token a partir de 32 caracteres e ignora um terceiro campo vazio", (_name, prefix, decode) => {
    const token = "!".repeat(32);
    expect(decode(`${token}.${sign(prefix, token)}`)).toBe(token);
    expect(decode(`${token}.${sign(prefix, token)}.`)).toBe(token);
    expect(decode(`${token}.${sign(prefix, token)}..resto`)).toBe(token);
    expect(decode(`${token.slice(1)}.${sign(prefix, token.slice(1))}`)).toBeNull();
  });

  it("guarda no banco o hash com o prefixo do módulo", () => {
    expect(hashEscalaSessionToken(TOKEN)).toBe("8ca388dec9888a1d2643cc0fed351f4646e2c898576a6a4cc7c3bcb7bde2a73a");
  });

  it.each([
    ["Unimed", revokeUnimedModuleSessionCookie, encodeUnimedSessionCookie, "975947a8ce85410e430df6c57ad14601c63c5c1410bd252f4114385f7ff48e19"],
    ["Reajuste", revokeReajusteModuleSessionCookie, encodeReajusteSessionCookie, "af83f6f23a7b2c817ca5170a4a3c83e4e541a971a0b2d53287742746f3f9858b"],
  ])("%s revoga pelo mesmo hash e ignora segredo ausente", async (name, revoke, encode, hash) => {
    const sessions = name === "Unimed" ? dbFake.models.UnimedModuleSession : dbFake.models.ReajusteSalarialSession;
    const value = encode(TOKEN);
    await revoke(value);
    expect(sessions.updateAndCount).toHaveBeenCalledWith({ where: { tokenHash: hash, revokedAt: null }, data: { revokedAt: expect.any(Date) } });
    sessions.updateAndCount.mockClear();
    vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", "");
    vi.stubEnv("REAJUSTE_ACCESS_COOKIE_SECRET", "");
    await expect(revoke(value)).resolves.toBeUndefined();
    expect(sessions.updateAndCount).not.toHaveBeenCalled();
  });

  it("sem segredo, a verificação nega e o Escalas propaga o erro de configuração", async () => {
    const unimed = encodeUnimedSessionCookie(TOKEN);
    const reajuste = encodeReajusteSessionCookie(TOKEN);
    const escala = encodeEscalaSessionCookie(TOKEN);
    vi.stubEnv("UNIMED_ACCESS_COOKIE_SECRET", "");
    vi.stubEnv("REAJUSTE_ACCESS_COOKIE_SECRET", "");
    await expect(verifyUnimedModuleSessionCookie(unimed)).resolves.toBeNull();
    await expect(verifyReajusteModuleSessionCookie(reajuste)).resolves.toBeNull();
    await expect(revokeEscalaModuleSessionCookie(escala)).rejects.toBeInstanceOf(EscalaSessionConfigurationError);
    expect(() => encodeEscalaSessionCookie(TOKEN)).toThrow("Operational cookie secret is not configured securely");
    expect(() => encodeUnimedSessionCookie(TOKEN)).toThrow("UNIMED_ACCESS_COOKIE_SECRET is not configured securely");
    expect(() => encodeReajusteSessionCookie(TOKEN)).toThrow("REAJUSTE_ACCESS_COOKIE_SECRET is not configured securely");
  });
});

describe("prazo das sessões", () => {
  const cases = [
    ["15", 15],
    [" 60 ", 60],
    ["1440", 1440],
    ["14", 480],
    ["1441", 480],
    ["60.5", 480],
    ["", 480],
    ["abc", 480],
  ] as const;

  const creators = [
    ["Unimed", "UNIMED_ACCESS_SESSION_TTL_MINUTES", "", () => createUnimedModuleSession("STANDARD", "Operador"), dbFake.models.UnimedModuleSession],
    ["Reajuste", "REAJUSTE_ACCESS_SESSION_TTL_MINUTES", "reajuste-salarial:", () => createReajusteModuleSession(), dbFake.models.ReajusteSalarialSession],
  ] as const;

  describe.each(creators)("%s", (_name, variable, prefix, create, sessions) => {
    it.each(cases)("usa %j como %i minutos", async (configured, minutes) => {
      vi.useFakeTimers({ toFake: ["Date"], now: NOW });
      vi.stubEnv(variable, configured);
      dbFake.models.Tenant.first.mockResolvedValue({ id: "tenant-1" });
      sessions.create.mockResolvedValue({ id: "session-1" });

      const created = await create();

      expect(created.maxAgeSeconds).toBe(minutes * 60);
      expect(created.expiresAt).toEqual(new Date(NOW.getTime() + minutes * 60_000));
      const [token, signature] = created.value.split(".");
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(signature).toBe(createHmac("sha256", SECRET).update(`${prefix}${token}`).digest("base64url"));
      expect(sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ tokenHash: createHash("sha256").update(`${prefix}${token}`).digest("hex"), expiresAt: created.expiresAt }),
        }),
      );
    });
  });

  it.each(cases)("Escalas usa %j como %i minutos, com o valor da Unimed quando não houver o próprio", (configured, minutes) => {
    vi.stubEnv("ESCALAS_ACCESS_SESSION_TTL_MINUTES", configured);
    vi.stubEnv("UNIMED_ACCESS_SESSION_TTL_MINUTES", "");
    expect(escalaSessionTtlMinutes()).toBe(minutes);
    vi.stubEnv("ESCALAS_ACCESS_SESSION_TTL_MINUTES", "  ");
    vi.stubEnv("UNIMED_ACCESS_SESSION_TTL_MINUTES", configured);
    expect(escalaSessionTtlMinutes()).toBe(minutes);
  });
});
