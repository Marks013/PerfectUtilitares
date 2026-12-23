/**
 * Fronteira de segurança contra o banco real: login, revisão de sessão, aceite
 * de convite, recuperação de senha e retenção. As expectativas foram
 * registradas com o Prisma 7 e devem continuar iguais depois da conversão.
 */
import { createHash } from "node:crypto";
import { compare } from "bcryptjs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openSql } from "./db-test-support";
import {
  at,
  auditRows,
  cleanAccounts,
  DAY,
  insertInvitation,
  insertTenant,
  insertUser,
  invitationStates,
  iso,
  PASSWORD,
  readUser,
  request,
  type Sql,
  withFailingAudit,
} from "./db-auth-support";

type AuthConfig = {
  providers: Array<{ authorize(credentials: unknown, request: Request): Promise<Record<string, unknown> | null> }>;
  callbacks: { jwt(input: { token: Record<string, unknown>; user?: unknown }): Promise<Record<string, unknown> | null> };
};

const harness = vi.hoisted(() => {
  process.env.AUTH_SECRET = "authdb-secret-material-for-tests-only-0123";
  return { config: null as unknown, enqueued: [] as Array<Record<string, unknown>>, sent: [] as Array<Record<string, unknown>> };
});
vi.mock("next-auth", () => ({
  CredentialsSignin: class extends Error {},
  default: (config: unknown) => {
    harness.config = config;
    return { auth: async () => null, handlers: {}, signIn: vi.fn(), signOut: vi.fn() };
  },
}));
vi.mock("next-auth/providers/credentials", () => ({ default: (provider: unknown) => provider }));
vi.mock("@/lib/email/resend", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/email/resend")>()),
  sendPasswordResetEmail: async (input: Record<string, unknown>) => {
    harness.sent.push(input);
  },
}));
vi.mock("@/lib/auth/password-recovery", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/auth/password-recovery")>()),
  enqueuePasswordRecovery: async (input: Record<string, unknown>) => {
    harness.enqueued.push(input);
  },
}));

import "@/auth";
import { POST as acceptInvitation } from "@/app/api/invitations/accept/route";
import { POST as requestReset } from "@/app/api/password-reset/request/route";
import { cleanupExpiredAccountInvitations } from "@/lib/auth/invitation-retention";
import { PASSWORD_RECOVERY_TTL_MS, type RecoveryRequest } from "@/lib/auth/password-recovery";
import { processPasswordRecovery, recoveryToken } from "@/lib/auth/password-recovery-worker";
import { getSecurityStamp } from "@/lib/auth/security-stamp";
import { hashToken } from "@/lib/auth/token-hash";

const config = () => harness.config as AuthConfig;
const TENANT = "authdb-t1";
const OTHER_TENANT = "authdb-t2";
const NEW_PASSWORD = "Outra-Senha-Sintetica-2026!";
let sql: Sql;

beforeAll(async () => {
  sql = await openSql();
  process.env.APP_URL = "https://authdb.example.test";
  process.env.RESEND_API_KEY = "test-key";
  process.env.RESEND_FROM_EMAIL = "sender@example.test";
});

beforeEach(async () => {
  harness.enqueued.length = 0;
  harness.sent.length = 0;
  await cleanAccounts(sql);
  await insertTenant(sql, TENANT);
  await insertTenant(sql, OTHER_TENANT);
});

afterAll(async () => {
  await cleanAccounts(sql);
  await sql.close();
});

const login = (email: string, password: string, ip?: string) =>
  config().providers[0]!.authorize({ email, password }, request("/api/auth/callback/credentials", {}, "POST", ip));
const refresh = (token: Record<string, unknown>) => config().callbacks.jwt({ token: { ...token } });
const accept = (token: string, password = NEW_PASSWORD) => acceptInvitation(request("/api/invitations/accept", { token, password }));
const token = (letter: string) => letter.repeat(48);

describe("login", () => {
  it("devolve apenas os campos da sessão, com o selo da conta, para uma conta ativa", async () => {
    await insertUser(sql, "authdb-login", { tenantId: TENANT, name: "Login", role: "ADMIN" });
    const row = (await readUser(sql, "authdb-login"))!;
    expect(await login("AuthDB-Login@AUTHDB.invalid", PASSWORD)).toStrictEqual({
      securityStamp: getSecurityStamp(row),
      id: row.id,
      tenantId: TENANT,
      email: row.email,
      name: "Login",
      role: "ADMIN",
      status: "ACTIVE",
    });
  });

  it("recusa senha errada, conta inexistente, bloqueada ou banida", async () => {
    await insertUser(sql, "authdb-login", { tenantId: TENANT });
    await insertUser(sql, "authdb-blocked", { status: "BLOCKED" });
    await insertUser(sql, "authdb-banned", { status: "BANNED" });
    expect(await login("authdb-login@authdb.invalid", "errada-2026")).toBeNull();
    expect(await login("ninguem@authdb.invalid", PASSWORD)).toBeNull();
    expect(await login("authdb-blocked@authdb.invalid", PASSWORD)).toBeNull();
    expect(await login("authdb-banned@authdb.invalid", PASSWORD)).toBeNull();
    // Curingas não casam: o e-mail é comparado por igualdade.
    expect(await login("authdb%@authdb.invalid", PASSWORD)).toBeNull();
  });
});

describe("revisão da sessão", () => {
  async function session() {
    await insertUser(sql, "authdb-session", { tenantId: TENANT, name: "Antes" });
    return { id: "authdb-session", securityStamp: getSecurityStamp((await readUser(sql, "authdb-session"))!) };
  }

  it("atualiza os campos cosméticos e mantém o token", async () => {
    const current = await session();
    await sql.rows(`UPDATE "User" SET "name" = 'Depois' WHERE "id" = 'authdb-session'`);
    expect(await refresh(current)).toMatchObject({
      id: "authdb-session",
      name: "Depois",
      email: "authdb-session@authdb.invalid",
      role: "OPERATOR",
      status: "ACTIVE",
      tenantId: TENANT,
      securityStamp: current.securityStamp,
    });
  });

  it.each([
    [`"status" = 'BLOCKED'`, `"status" = 'ACTIVE'`],
    [`"role" = 'ADMIN'`, `"role" = 'OPERATOR'`],
    [`"tenantId" = 'authdb-t2'`, `"tenantId" = 'authdb-t1'`],
    [`"tenantId" = NULL`, `"tenantId" = 'authdb-t1'`],
    [`"email" = 'authdb-moved@authdb.invalid'`, `"email" = 'authdb-session@authdb.invalid'`],
    [`"passwordHash" = 'x'`, `"passwordHash" = 'y'`],
  ])("invalida o token depois de %s e não o revive ao desfazer", async (change, restore) => {
    const current = await session();
    await sql.rows(`UPDATE "User" SET ${change} WHERE "id" = 'authdb-session'`);
    expect(await refresh(current)).toBeNull();
    await sql.rows(`UPDATE "User" SET ${restore} WHERE "id" = 'authdb-session'`);
    expect(await refresh(current)).toBeNull();
  });

  it("invalida o token de conta excluída, sem selo ou de outra conta", async () => {
    const current = await session();
    await insertUser(sql, "authdb-other", { tenantId: TENANT });
    expect(await refresh({ id: current.id })).toBeNull();
    expect(await refresh({ id: "authdb-other", securityStamp: current.securityStamp })).toBeNull();
    await sql.rows(`DELETE FROM "User" WHERE "id" = 'authdb-session'`);
    expect(await refresh(current)).toBeNull();
  });
});

describe("aceite de convite", () => {
  const email = "authdb-guest@authdb.invalid";

  async function invite(id: string, overrides: Partial<Parameters<typeof insertInvitation>[1]> = {}) {
    await insertInvitation(sql, { id, tenantId: TENANT, email, tokenHash: hashToken(token(id.at(-1)!)), ...overrides });
  }

  it("cria a conta na empresa do convite, consome os irmãos e audita", async () => {
    await invite("authdb-inv-a", { role: "ADMIN", name: "Pessoa Convidada" });
    await invite("authdb-inv-b", { tenantId: OTHER_TENANT });
    await invite("authdb-inv-c", { email: "authdb-unrelated@authdb.invalid" });

    const response = await accept(token("a"));
    expect(response.status).toBe(201);
    const body = (await response.json()) as { id: string };
    const user = (await readUser(sql, email))!;
    expect(body).toStrictEqual({ id: user.id, email, name: "Pessoa Convidada", role: "ADMIN", tenantId: TENANT });
    expect(user).toMatchObject({ tenantId: TENANT, role: "ADMIN", status: "ACTIVE", securityVersion: 0 });
    expect(await compare(NEW_PASSWORD, user.passwordHash)).toBe(true);
    expect(await invitationStates(sql, email)).toEqual([
      { id: "authdb-inv-a", accepted: true },
      { id: "authdb-inv-b", accepted: true },
    ]);
    expect(await invitationStates(sql, "authdb-unrelated@authdb.invalid")).toEqual([{ id: "authdb-inv-c", accepted: false }]);
    expect(await auditRows(sql, "authdb-inv-a")).toEqual([
      { userId: user.id, action: "ACCEPT_INVITATION", entity: "UserInvitation", metadata: { email, tenantId: TENANT, role: "ADMIN" } },
    ]);
    expect((await accept(token("a"))).status).toBe(404);
    expect((await accept(token("b"))).status).toBe(404);
  });

  it("recusa token desconhecido, usado ou vencido sem escrever", async () => {
    await invite("authdb-inv-a", { acceptedAt: at(-1_000) });
    await invite("authdb-inv-b", { expiresAt: at(-60_000) });
    expect((await accept(token("z"))).status).toBe(404);
    expect((await accept(token("a"))).status).toBe(404);
    expect((await accept(token("b"))).status).toBe(410);
    expect(await readUser(sql, email)).toBeUndefined();
  });

  it("aceita um prazo que ainda não venceu em UTC", async () => {
    await invite("authdb-inv-a", { expiresAt: at(60_000) });
    expect((await accept(token("a"))).status).toBe(201);
  });

  it("não sobrescreve uma conta existente nem consome o convite", async () => {
    await insertUser(sql, "authdb-existing", { tenantId: OTHER_TENANT, email });
    const before = await readUser(sql, email);
    await invite("authdb-inv-a", { role: "ADMIN" });
    const response = await accept(token("a"));
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({ error: { code: "TOKEN_INVALIDATED" } });
    expect(await readUser(sql, email)).toEqual(before);
    expect(await invitationStates(sql, email)).toEqual([{ id: "authdb-inv-a", accepted: false }]);
  });

  it("cria uma única conta com links irmãos usados ao mesmo tempo", async () => {
    await invite("authdb-inv-a");
    await invite("authdb-inv-b");
    // Sem conta ainda não há linha para bloquear: o perdedor pode receber 409/410
    // ou ser a vítima de um impasse (erro propagado), como já acontecia no Prisma 7.
    const results = await Promise.allSettled([accept(token("a")), accept(token("b"))]);
    const statuses = results.map(result => (result.status === "fulfilled" ? result.value.status : "erro"));
    expect(statuses.filter(status => status === 201)).toHaveLength(1);
    expect([409, 410, "erro"]).toContain(statuses.find(status => status !== 201));
    expect(await sql.rows(`SELECT count(*)::int AS total FROM "User" WHERE "email" = $1`, [email])).toEqual([{ total: 1 }]);
  });

  it("desfaz a conta e o consumo quando a auditoria falha", async () => {
    await invite("authdb-inv-a");
    await withFailingAudit(sql, () => expect(accept(token("a"))).rejects.toThrow());
    expect(await readUser(sql, email)).toBeUndefined();
    expect(await invitationStates(sql, email)).toEqual([{ id: "authdb-inv-a", accepted: false }]);
  });
});

describe("redefinição de senha por link", () => {
  const email = "authdb-reset@authdb.invalid";

  async function prepare() {
    await insertUser(sql, "authdb-reset", { tenantId: TENANT, email, name: "Nome Atual", role: "ADMIN" });
    return (await readUser(sql, email))!;
  }
  async function link(id: string, resetStamp: string, resetUserId = "authdb-reset") {
    await insertInvitation(sql, {
      id,
      tenantId: TENANT,
      email,
      name: "Nome Antigo",
      role: "OPERATOR",
      purpose: "PASSWORD_RESET",
      resetUserId,
      resetStamp,
      tokenHash: hashToken(token(id.at(-1)!)),
    });
  }

  it("troca somente a senha, avança a revisão e consome os irmãos", async () => {
    const before = await prepare();
    await link("authdb-rst-a", getSecurityStamp(before));
    await link("authdb-rst-b", getSecurityStamp(before));
    const response = await accept(token("a"));
    expect(response.status).toBe(201);
    expect(await response.json()).toStrictEqual({ id: before.id, email, name: "Nome Atual", role: "ADMIN", tenantId: TENANT });
    const after = (await readUser(sql, email))!;
    expect({ ...after, passwordHash: before.passwordHash, securityVersion: 0 }).toEqual(before);
    expect(after.securityVersion).toBe(1);
    expect(await compare(NEW_PASSWORD, after.passwordHash)).toBe(true);
    expect(await invitationStates(sql, email)).toEqual([
      { id: "authdb-rst-a", accepted: true },
      { id: "authdb-rst-b", accepted: true },
    ]);
    expect(await auditRows(sql, "authdb-rst-a")).toEqual([
      { userId: before.id, action: "RESET_PASSWORD", entity: "UserInvitation", metadata: { email, tenantId: TENANT, role: "OPERATOR" } },
    ]);
  });

  it("recusa o link depois de mudança de segurança, mesmo desfeita, ou de outra conta", async () => {
    const before = await prepare();
    await link("authdb-rst-a", getSecurityStamp(before));
    await link("authdb-rst-b", getSecurityStamp(before), "authdb-someone-else");
    expect((await accept(token("b"))).status).toBe(410);
    await sql.rows(`UPDATE "User" SET "status" = 'BLOCKED' WHERE "id" = 'authdb-reset'`);
    expect((await accept(token("a"))).status).toBe(410);
    await sql.rows(`UPDATE "User" SET "status" = 'ACTIVE' WHERE "id" = 'authdb-reset'`);
    expect((await accept(token("a"))).status).toBe(410);
    expect((await readUser(sql, email))!.passwordHash).toBe(before.passwordHash);
    expect((await invitationStates(sql, email)).map(row => row.accepted)).toEqual([false, false]);
  });

  it("permite uma única troca com links irmãos concorrentes (bloqueio da conta)", async () => {
    const before = await prepare();
    for (const letter of ["a", "b", "c", "d"]) await link(`authdb-rst-${letter}`, getSecurityStamp(before));
    const responses = await Promise.all(["a", "b", "c", "d"].map(letter => accept(token(letter))));
    expect(responses.map(response => response.status).sort()).toEqual([201, 410, 410, 410]);
    expect((await readUser(sql, email))!.securityVersion).toBe(1);
  });

  it("desfaz a troca de senha quando a auditoria falha", async () => {
    const before = await prepare();
    await link("authdb-rst-a", getSecurityStamp(before));
    await withFailingAudit(sql, () => expect(accept(token("a"))).rejects.toThrow());
    expect(await readUser(sql, email)).toEqual(before);
    expect(await invitationStates(sql, email)).toEqual([{ id: "authdb-rst-a", accepted: false }]);
  });
});

describe("pedido de recuperação", () => {
  it("enfileira a identidade só para conta ativa com empresa", async () => {
    await insertUser(sql, "authdb-ok", { tenantId: TENANT });
    await insertUser(sql, "authdb-blocked", { tenantId: TENANT, status: "BLOCKED" });
    await insertUser(sql, "authdb-orphan");
    const row = (await readUser(sql, "authdb-ok"))!;
    for (const id of ["authdb-ok", "authdb-blocked", "authdb-orphan", "authdb-nobody"]) {
      const response = await requestReset(request("/api/password-reset/request", { email: `${id}@authdb.invalid` }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
    const base = { baseUrl: "https://authdb.example.test", from: "sender@example.test" };
    const nothing = { ...base, userId: null, tenantId: null, securityVersion: null, resetStamp: null };
    expect(harness.enqueued).toStrictEqual([
      { ...base, userId: row.id, tenantId: TENANT, securityVersion: 0, resetStamp: getSecurityStamp(row) },
      nothing,
      nothing,
      nothing,
    ]);
  });
});

describe("consumidor da recuperação", () => {
  const secret = Buffer.alloc(32, 7);
  const email = "authdb-worker@authdb.invalid";

  async function job(overrides: Partial<RecoveryRequest> = {}) {
    await insertUser(sql, "authdb-worker", { tenantId: TENANT, email, name: "Fila", role: "ADMIN" });
    const issuedAt = Date.now() - 1_000;
    return {
      version: 1,
      requestId: "10a27464-6836-4c27-b2f2-1841c6bec389",
      userId: "authdb-worker",
      tenantId: TENANT,
      securityVersion: 0,
      resetStamp: getSecurityStamp((await readUser(sql, email))!),
      issuedAt,
      expiresAt: issuedAt + PASSWORD_RECOVERY_TTL_MS,
      baseUrl: "https://authdb.example.test",
      from: "sender@example.test",
      ...overrides,
    } satisfies RecoveryRequest;
  }
  const stored = () =>
    sql.rows(
      `SELECT "id", "tenantId", "email", "name", "role"::text AS "role", "purpose", "resetUserId", "resetStamp", "tokenHash",
              ${iso("expiresAt")}, "acceptedAt", "invitedById" FROM "UserInvitation" WHERE "email" = $1`,
      [email],
    );

  it("grava um único link mesmo com entregas repetidas e simultâneas", async () => {
    const payload = await job();
    const linkToken = recoveryToken(payload, secret);
    await processPasswordRecovery(payload, secret);
    const [first] = await stored();
    await Promise.all([processPasswordRecovery(payload, secret), processPasswordRecovery(payload, secret)]);
    expect(await stored()).toStrictEqual([first]);
    expect(first).toEqual({
      id: expect.stringMatching(/^c[a-z0-9]{20,}$/),
      tenantId: TENANT,
      email,
      name: "Fila",
      role: "ADMIN",
      purpose: "PASSWORD_RESET",
      resetUserId: "authdb-worker",
      resetStamp: payload.resetStamp,
      tokenHash: createHash("sha256").update(linkToken).digest("hex"),
      expiresAt: new Date(payload.expiresAt).toISOString(),
      acceptedAt: null,
      invitedById: null,
    });
    expect(harness.sent).toHaveLength(3);
    expect(harness.sent[0]).toEqual({
      to: email,
      name: "Fila",
      resetUrl: `${payload.baseUrl}/convite/${linkToken}`,
      from: payload.from,
      idempotencyKey: `password-recovery/${payload.requestId}`,
    });
    expect((await accept(linkToken)).status).toBe(201);
    harness.sent.length = 0;
    await processPasswordRecovery(payload, secret);
    expect(harness.sent).toEqual([]);
  });

  // Com o Prisma 7 o upsert era leitura seguida de inserção e a segunda entrega
  // simultânea falhava por unicidade (a fila repetia); o ON CONFLICT resolve na hora.
  it("aceita duas primeiras entregas simultâneas", async () => {
    const payload = await job();
    await Promise.all([processPasswordRecovery(payload, secret), processPasswordRecovery(payload, secret)]);
    expect(await stored()).toHaveLength(1);
    expect(harness.sent).toHaveLength(2);
  });

  it.each([{ tenantId: OTHER_TENANT }, { securityVersion: 1 }, { userId: "authdb-nobody" }])("não cria link quando a conta não corresponde: %j", async change => {
    await processPasswordRecovery(await job(change), secret);
    expect(await stored()).toEqual([]);
    expect(harness.sent).toEqual([]);
  });
});

describe("retenção de convites", () => {
  it("apaga convites vencidos há mais de 30 dias e redefinições há mais de 1", async () => {
    const now = new Date();
    const email = "authdb-old@authdb.invalid";
    const add = (id: string, age: number, purpose: string) =>
      insertInvitation(sql, {
        id,
        tenantId: TENANT,
        email,
        tokenHash: hashToken(id),
        purpose,
        ...(purpose === "PASSWORD_RESET" ? { resetUserId: "x", resetStamp: "y" } : {}),
        expiresAt: at(-age, now.getTime()),
      });
    await add("authdb-ret-1", 30 * DAY + 1_000, "INVITATION");
    await add("authdb-ret-2", 30 * DAY - 60_000, "INVITATION");
    await add("authdb-ret-3", DAY + 1_000, "PASSWORD_RESET");
    await add("authdb-ret-4", DAY - 60_000, "PASSWORD_RESET");
    await add("authdb-ret-5", 2 * DAY, "INVITATION");
    expect(await cleanupExpiredAccountInvitations(now)).toEqual({ count: 2 });
    expect((await invitationStates(sql, email)).map(row => row.id)).toEqual(["authdb-ret-2", "authdb-ret-4", "authdb-ret-5"]);
  });
});
