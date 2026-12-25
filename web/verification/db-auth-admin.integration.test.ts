/**
 * Conta própria, administração de usuários, último administrador, convites,
 * empresas e uso contra o banco real. As expectativas foram registradas com o
 * Prisma 7 e devem continuar iguais depois da conversão.
 */
import { createHash, createHmac } from "node:crypto";
import { compare } from "bcryptjs";
import { isValidElement, type ReactNode } from "react";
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
  iso,
  PASSWORD,
  readUser,
  request,
  type Sql,
  withFailingAudit,
} from "./db-auth-support";

const harness = vi.hoisted(() => {
  process.env.AUTH_SECRET = "authdb-secret-material-for-tests-only-0123";
  return {
    actor: { id: "authdb-admin", role: "ADMIN", status: "ACTIVE" },
    sent: [] as unknown[][],
    send: null as null | (() => Promise<void>),
    afterHash: null as null | (() => Promise<unknown>),
    manager: function UsersManager() {
      return null;
    },
  };
});
vi.mock("@/auth", () => ({ auth: async () => ({ user: harness.actor }) }));
vi.mock("@/app/providers", () => ({ Providers: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/admin/users/users-manager", () => ({ UsersManager: harness.manager }));
vi.mock("@/components/admin/users/user-usage-panel", () => ({ UserUsagePanel: () => null }));
vi.mock("bcryptjs", async importOriginal => {
  const original = await importOriginal<typeof import("bcryptjs")>();
  return {
    ...original,
    hash: async (password: string, rounds: number) => {
      const result = await original.hash(password, rounds);
      await harness.afterHash?.();
      return result;
    },
  };
});
vi.mock("@/lib/email/resend", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/email/resend")>()),
  sendInvitationEmail: async (...args: unknown[]) => {
    harness.sent.push(args);
    await harness.send?.();
  },
}));

import UsuariosPage from "@/app/(app)/admin/usuarios/page";
import { DELETE as deleteAccount, PATCH as patchAccount } from "@/app/api/account/route";
import { GET as listInvitations, POST as createInvitation } from "@/app/api/admin/invitations/route";
import { GET as listTenants, POST as createTenant } from "@/app/api/admin/tenants/route";
import { GET as getUsage } from "@/app/api/admin/usage/route";
import { DELETE as deleteUser, GET as getUser, PATCH as patchUser } from "@/app/api/admin/users/[id]/route";
import { GET as listUsers } from "@/app/api/admin/users/route";
import { hashToken } from "@/lib/auth/token-hash";
import { getUsageDate } from "@/lib/usage/period";
import { deleteAccountWithAdminInvariant, updateUserWithAdminInvariant } from "@/lib/users/account-mutations";

const TENANT = "authdb-t1";
const OTHER_TENANT = "authdb-t2";
const ADMIN = "authdb-admin";
let sql: Sql;
let otherAdmins: string[] = [];

beforeAll(async () => {
  sql = await openSql();
  process.env.APP_URL = "http://localhost:3002";
  process.env.RESEND_API_KEY = "test-key";
  process.env.RESEND_FROM_EMAIL = "sender@example.test";
});

beforeEach(async () => {
  harness.actor = { id: ADMIN, role: "ADMIN", status: "ACTIVE" };
  harness.sent.length = 0;
  harness.send = null;
  harness.afterHash = null;
  await cleanAccounts(sql);
  await insertTenant(sql, TENANT);
  await insertTenant(sql, OTHER_TENANT);
  await insertUser(sql, ADMIN, { tenantId: TENANT, name: "Admin", role: "ADMIN" });
});

afterAll(async () => {
  await cleanAccounts(sql);
  await sql.close();
});

const context = (id: string) => ({ params: Promise.resolve({ id }) });
const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
const userPatch = (id: string, body: unknown) => patchUser(request(`/api/admin/users/${id}`, body, "PATCH"), context(id));
const userDelete = (id: string) => deleteUser(request(`/api/admin/users/${id}`, undefined, "DELETE"), context(id));
const accountPatch = (body: unknown) => patchAccount(request("/api/account", body, "PATCH"));
const accountDelete = () => deleteAccount(request("/api/account", undefined, "DELETE"));

/** Aprovação de escala válida o bastante para as restrições do banco. */
async function approvePolicy(userId: string, tenantId: string) {
  const approvedAt = "2026-09-01T12:00:00.000Z";
  const configuration = { branchCode: "01", startDate: "2026-09-07", endDate: "2026-09-13" };
  const snapshot = {
    schemaVersion: 1,
    configuration,
    seed: { employees: [{}], shifts: [], assignments: [] },
    regimeModels: [{}],
    provenance: { tenantId, approvedById: userId, approvedAt, origin: null },
  };
  await sql.rows(
    `INSERT INTO "EscalaBranchPolicyVersion" ("id","tenantId","branchCode","startDate","endDate","version","snapshotSchemaVersion","snapshot","snapshotHash","approvedById","approvedAt")
     VALUES ('authdb-policy',$1,'01','2026-09-07','2026-09-13',1,1,$2::jsonb,$3,$4,$5::timestamp)`,
    [tenantId, JSON.stringify(snapshot), "a".repeat(64), userId, approvedAt],
  );
}

describe("conta própria", () => {
  beforeEach(async () => {
    await insertUser(sql, "authdb-self", { tenantId: TENANT, name: "Próprio" });
    harness.actor = { id: "authdb-self", role: "OPERATOR", status: "ACTIVE" };
  });
  const updatedAt = async () => (await sql.rows<{ value: string }>(`SELECT "updatedAt"::text AS value FROM "User" WHERE "id" = 'authdb-self'`))[0]!.value;

  it("troca o nome sem revogar a sessão e audita", async () => {
    const before = await updatedAt();
    const response = await accountPatch({ name: "Novo Nome" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, name: "Novo Nome" });
    expect(await readUser(sql, "authdb-self")).toMatchObject({ name: "Novo Nome", securityVersion: 0 });
    expect((await updatedAt()) > before).toBe(true);
    expect(await auditRows(sql, "authdb-self")).toEqual([{ userId: "authdb-self", action: "SELF_UPDATE", entity: "User", metadata: { nameChanged: true } }]);
  });

  it("troca a senha somente com a senha atual e revoga a sessão", async () => {
    const wrong = await accountPatch({ currentPassword: "errada-2026", newPassword: "Senha-Nova-2026" });
    expect(wrong.status).toBe(403);
    expect((await readUser(sql, "authdb-self"))!.securityVersion).toBe(0);
    const response = await accountPatch({ currentPassword: PASSWORD, newPassword: "Senha-Nova-2026" });
    expect(response.status).toBe(200);
    const after = (await readUser(sql, "authdb-self"))!;
    expect(await compare("Senha-Nova-2026", after.passwordHash)).toBe(true);
    expect(after.securityVersion).toBe(1);
    expect(await auditRows(sql, "authdb-self")).toEqual([{ userId: "authdb-self", action: "SELF_UPDATE", entity: "User", metadata: { passwordChanged: true } }]);
  });

  it.each([
    `"status" = 'BLOCKED'`,
    `"passwordHash" = 'alterada'`,
    `"name" = 'Alterado', "updatedAt" = now() AT TIME ZONE 'UTC'`,
  ])("não grava sobre uma conta alterada no meio da operação (%s)", async change => {
    let concurrent: unknown;
    harness.afterHash = async () => {
      await sql.rows(`UPDATE "User" SET ${change} WHERE "id" = 'authdb-self'`);
      concurrent = await readUser(sql, "authdb-self");
    };
    const response = await accountPatch({ currentPassword: PASSWORD, newPassword: "Senha-Nova-2026" });
    expect(response.status).toBe(409);
    expect(await code(response)).toBe("ACCOUNT_CHANGED");
    expect(await readUser(sql, "authdb-self")).toEqual(concurrent);
    expect(await auditRows(sql, "authdb-self")).toEqual([]);
  });

  it("desfaz a troca quando a auditoria falha", async () => {
    const before = await readUser(sql, "authdb-self");
    await withFailingAudit(sql, () => expect(accountPatch({ name: "Novo Nome" })).rejects.toThrow());
    expect(await readUser(sql, "authdb-self")).toEqual(before);
  });

  it("exclui a própria conta mantendo a auditoria", async () => {
    const response = await accountDelete();
    expect(response.status).toBe(200);
    expect(await readUser(sql, "authdb-self")).toBeUndefined();
    expect(await auditRows(sql, "authdb-self")).toEqual([
      { userId: null, action: "SELF_DELETE", entity: "User", metadata: { email: "authdb-self@authdb.invalid", tenantId: TENANT, role: "OPERATOR", status: "ACTIVE" } },
    ]);
    expect((await accountDelete()).status).toBe(404);
  });
});

describe("último administrador ativo", () => {
  // A regra é global: os outros administradores do banco descartável ficam suspensos.
  beforeEach(async () => {
    otherAdmins = (await sql.rows<{ id: string }>(`UPDATE "User" SET "status" = 'BLOCKED' WHERE "role" = 'ADMIN' AND "status" = 'ACTIVE' AND "id" <> $1 RETURNING "id"`, [ADMIN])).map(
      row => row.id,
    );
  });
  async function restore() {
    await sql.rows(`UPDATE "User" SET "status" = 'ACTIVE' WHERE "id" = ANY($1)`, [otherAdmins]);
  }
  const activeAdmins = async () => (await sql.rows<{ total: number }>(`SELECT count(*)::int AS total FROM "User" WHERE "role" = 'ADMIN' AND "status" = 'ACTIVE'`))[0]!.total;

  it("não pode ser rebaixado, bloqueado, banido nem excluído", async () => {
    await insertUser(sql, "authdb-blocked-admin", { role: "ADMIN", status: "BLOCKED" });
    await insertUser(sql, "authdb-operator", {});
    for (const data of [{ role: "OPERATOR" as const }, { status: "BLOCKED" as const }, { status: "BANNED" as const }]) {
      expect(await updateUserWithAdminInvariant({ targetUserId: ADMIN, actorUserId: "authdb-operator", data })).toEqual({ ok: false, reason: "LAST_ACTIVE_ADMIN" });
    }
    expect(await deleteAccountWithAdminInvariant({ targetUserId: ADMIN, actorUserId: ADMIN, action: "SELF_DELETE" })).toEqual({ ok: false, reason: "LAST_ACTIVE_ADMIN" });
    const response = await accountDelete();
    expect(response.status).toBe(400);
    expect(await code(response)).toBe("LAST_ADMIN_DELETE_BLOCKED");
    expect(await readUser(sql, ADMIN)).toMatchObject({ role: "ADMIN", status: "ACTIVE", securityVersion: 0 });
    expect(await auditRows(sql, ADMIN)).toEqual([]);
    await restore();
  });

  it("permite remover um de dois, mas nunca os dois ao mesmo tempo", async () => {
    await insertUser(sql, "authdb-admin2", { role: "ADMIN" });
    const demotions = await Promise.all([
      updateUserWithAdminInvariant({ targetUserId: ADMIN, actorUserId: "authdb-admin2", data: { role: "OPERATOR" } }),
      updateUserWithAdminInvariant({ targetUserId: "authdb-admin2", actorUserId: ADMIN, data: { status: "BLOCKED" } }),
    ]);
    expect(demotions.map(result => result.ok).sort()).toEqual([false, true]);
    expect(await activeAdmins()).toBe(1);

    await sql.rows(`UPDATE "User" SET "role" = 'ADMIN', "status" = 'ACTIVE' WHERE "id" IN ($1, 'authdb-admin2')`, [ADMIN]);
    const deletions = await Promise.all([
      deleteAccountWithAdminInvariant({ targetUserId: ADMIN, actorUserId: ADMIN, action: "SELF_DELETE" }),
      deleteAccountWithAdminInvariant({ targetUserId: "authdb-admin2", actorUserId: "authdb-admin2", action: "SELF_DELETE" }),
    ]);
    expect(deletions.map(result => result.ok).sort()).toEqual([false, true]);
    expect(await activeAdmins()).toBe(1);
    await restore();
  });
});

describe("administração de usuários", () => {
  beforeEach(async () => {
    await insertUser(sql, "authdb-target", { tenantId: TENANT, name: "Alvo Sintético" });
  });
  const publicUser = (overrides: Record<string, unknown> = {}) => ({
    id: "authdb-target",
    tenantId: TENANT,
    tenant: { id: TENANT, name: `Empresa ${TENANT}`, slug: TENANT },
    email: "authdb-target@authdb.invalid",
    name: "Alvo Sintético",
    role: "OPERATOR",
    status: "ACTIVE",
    createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
    updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
    ...overrides,
  });

  it("lê um usuário sem expor o hash e com o instante em UTC", async () => {
    const response = await getUser(request("/api/admin/users/authdb-target", undefined, "GET"), context("authdb-target"));
    const body = (await response.json()) as { createdAt: string };
    expect(body).toStrictEqual(publicUser());
    const [row] = await sql.rows<{ createdAt: string }>(`SELECT ${iso("createdAt")} FROM "User" WHERE "id" = 'authdb-target'`);
    expect(body.createdAt).toBe(row!.createdAt);
    expect((await getUser(request("/api/admin/users/authdb-missing", undefined, "GET"), context("authdb-missing"))).status).toBe(404);
  });

  type UserPage = { users: Array<Record<string, unknown>>; nextCursor: string | null; previousCursor: string | null };
  const userList = async (query = "") => listUsers(request(`/api/admin/users${query}`, undefined, "GET"));
  const userPage = async (query = "") => (await (await userList(query)).json()) as UserPage;

  it("lista os campos públicos, com a empresa (ou nula)", async () => {
    await insertUser(sql, "authdb-zz", { name: "Zeta" });
    const page = await userPage("?q=authdb");
    expect(page.users.map(user => user.id)).toEqual(["authdb-admin", "authdb-target", "authdb-zz"]);
    expect(page.users[1]).toStrictEqual(publicUser());
    expect(page.users[2]).toMatchObject({ tenantId: null, tenant: null });
    expect(page).toMatchObject({ nextCursor: null, previousCursor: null });
  });

  it("pagina de 50 em 50 e busca por nome ou e-mail no servidor", async () => {
    for (let index = 0; index < 55; index += 1) {
      await insertUser(sql, `authdb-p${String(index).padStart(2, "0")}`, { name: index === 54 ? "Zuleica 100%_" : `Pessoa ${index}` });
    }
    const first = await userPage("?q=authdb-p");
    expect(first.users).toHaveLength(50);
    expect(first).toMatchObject({ previousCursor: null, nextCursor: "authdb-p49" });
    const second = await userPage(`?q=authdb-p&after=${first.nextCursor}`);
    expect(second.users.map(user => user.id)).toEqual(["authdb-p50", "authdb-p51", "authdb-p52", "authdb-p53", "authdb-p54"]);
    expect(second).toMatchObject({ previousCursor: "authdb-p50", nextCursor: null });
    const back = await userPage(`?q=authdb-p&before=${second.previousCursor}`);
    expect(back.users).toEqual(first.users);
    // Nome sem diferença de maiúsculas, com os curingas do LIKE tratados como texto.
    expect((await userPage(`?q=${encodeURIComponent("zuleica 100%_")}`)).users.map(user => user.id)).toEqual(["authdb-p54"]);
    expect((await userPage(`?q=${encodeURIComponent("AUTHDB-P07@")}`)).users.map(user => user.id)).toEqual(["authdb-p07"]);
  });

  it("recusa cursores inválidos ou os dois ao mesmo tempo", async () => {
    for (const query of ["?after=a&before=b", "?after=%20", `?q=${"a".repeat(121)}`]) {
      const response = await userList(query);
      expect(response.status).toBe(400);
      expect(await code(response)).toBe("VALIDATION_ERROR");
    }
  });

  it("atualiza, devolve o registro público e audita", async () => {
    const response = await userPatch("authdb-target", { name: "Renomeado", role: "ADMIN", tenantId: OTHER_TENANT });
    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual(
      publicUser({ name: "Renomeado", role: "ADMIN", tenantId: OTHER_TENANT, tenant: { id: OTHER_TENANT, name: `Empresa ${OTHER_TENANT}`, slug: OTHER_TENANT } }),
    );
    expect(await readUser(sql, "authdb-target")).toMatchObject({ securityVersion: 1, role: "ADMIN", tenantId: OTHER_TENANT });
    expect(await auditRows(sql, "authdb-target")).toEqual([
      { userId: ADMIN, action: "UPDATE", entity: "User", metadata: { email: "authdb-target@authdb.invalid", tenantId: OTHER_TENANT, role: "ADMIN", status: "ACTIVE" } },
    ]);
  });

  it("traduz e-mail repetido, empresa inexistente e usuário ausente", async () => {
    const before = await readUser(sql, "authdb-target");
    const duplicate = await userPatch("authdb-target", { email: "authdb-admin@authdb.invalid" });
    expect([duplicate.status, await code(duplicate)]).toEqual([409, "USER_EMAIL_EXISTS"]);
    const tenant = await userPatch("authdb-target", { tenantId: "authdb-no-tenant" });
    expect([tenant.status, await code(tenant)]).toEqual([404, "TENANT_NOT_FOUND"]);
    expect(await readUser(sql, "authdb-target")).toEqual(before);
    expect((await userPatch("authdb-missing", { name: "Ninguém" })).status).toBe(404);
    expect((await userDelete("authdb-missing")).status).toBe(404);
  });

  it("protege quem aprovou uma política de escala", async () => {
    await approvePolicy("authdb-target", TENANT);
    const removed = await userDelete("authdb-target");
    expect([removed.status, await code(removed)]).toEqual([409, "ESCALA_POLICY_APPROVER"]);
    const moved = await userPatch("authdb-target", { tenantId: OTHER_TENANT });
    expect([moved.status, await code(moved)]).toEqual([409, "ESCALA_POLICY_APPROVER"]);
    expect(await auditRows(sql, "authdb-target")).toEqual([]);
    expect((await userPatch("authdb-target", { status: "BLOCKED", tenantId: TENANT })).status).toBe(200);
  });

  it("exclui e audita na mesma transação", async () => {
    await withFailingAudit(sql, () => expect(userDelete("authdb-target")).rejects.toThrow());
    await withFailingAudit(sql, () => expect(userPatch("authdb-target", { name: "Perdido" })).rejects.toThrow());
    expect(await readUser(sql, "authdb-target")).toMatchObject({ name: "Alvo Sintético" });
    const response = await userDelete("authdb-target");
    expect(await response.json()).toEqual({ id: "authdb-target" });
    expect(await readUser(sql, "authdb-target")).toBeUndefined();
    expect(await auditRows(sql, "authdb-target")).toEqual([expect.objectContaining({ userId: ADMIN, action: "DELETE" })]);
  });
});

describe("convites", () => {
  const email = "authdb-new@authdb.invalid";
  const params = { tenantId: TENANT, email, name: "Pessoa Nova", role: "OPERATOR" };
  const create = async (body: unknown = params) => {
    const response = await createInvitation(request("/api/admin/invitations", body));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const stored = () =>
    sql.rows<Record<string, unknown>>(
      `SELECT "id", "tenantId", "invitedById", "role"::text AS "role", "purpose", "tokenHash", "invitationOrigin", "deliveryFingerprint",
              ${iso("expiresAt")}, ${iso("createdAt")}, "deliverySentAt" IS NOT NULL AS "sent" FROM "UserInvitation" WHERE "email" = $1 ORDER BY "createdAt", "id"`,
      [email],
    );

  it("cria o link derivado do segredo, envia e audita", async () => {
    const before = Date.now();
    const { status, body } = await create();
    expect(status).toBe(201);
    const id = String(body.id);
    const linkToken = createHmac("sha256", process.env.AUTH_SECRET!).update(`account-invitation:v1:${id}`).digest("base64url");
    const [row] = await stored();
    expect(row).toEqual({
      id,
      tenantId: TENANT,
      invitedById: ADMIN,
      role: "OPERATOR",
      purpose: "INVITATION",
      tokenHash: createHash("sha256").update(linkToken).digest("hex"),
      invitationOrigin: "http://localhost:3002",
      deliveryFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      expiresAt: body.expiresAt,
      createdAt: body.createdAt,
      sent: true,
    });
    expect(Date.parse(String(row!.expiresAt))).toBeGreaterThanOrEqual(before + 7 * DAY);
    expect(body).toStrictEqual({
      id,
      tenantId: TENANT,
      tenant: { name: `Empresa ${TENANT}`, slug: TENANT },
      email,
      name: "Pessoa Nova",
      role: "OPERATOR",
      expiresAt: expect.any(String),
      acceptedAt: null,
      createdAt: expect.any(String),
      inviteUrl: `http://localhost:3002/convite/${linkToken}`,
      deliveryStatus: "SENT",
    });
    expect(await auditRows(sql, id)).toEqual([{ userId: ADMIN, action: "INVITE", entity: "UserInvitation", metadata: { tenantId: TENANT, role: "OPERATOR" } }]);
  });

  it("reaproveita o mesmo pedido e separa por empresa, nome, perfil e administrador", async () => {
    harness.send = async () => {
      throw new Error("sem resposta");
    };
    const first = await create();
    expect([first.status, first.body.deliveryStatus]).toEqual([201, "PENDING"]);
    harness.send = null;
    const again = await create();
    expect([again.status, again.body.id, again.body.inviteUrl, again.body.deliveryStatus]).toEqual([200, first.body.id, first.body.inviteUrl, "SENT"]);
    expect(harness.sent[1]).toEqual(harness.sent[0]);
    const third = await create();
    expect([third.status, third.body.deliveryStatus]).toEqual([200, "SENT"]);
    expect(harness.sent).toHaveLength(2);

    expect((await create({ ...params, tenantId: OTHER_TENANT })).status).toBe(201);
    expect((await create({ ...params, name: "Outro Nome" })).status).toBe(201);
    expect((await create({ ...params, role: "ADMIN" })).status).toBe(201);
    await insertUser(sql, "authdb-admin2", { role: "ADMIN" });
    harness.actor = { id: "authdb-admin2", role: "ADMIN", status: "ACTIVE" };
    expect((await create()).status).toBe(201);
    expect(await stored()).toHaveLength(5);
  });

  it("não reaproveita convite aceito, vencido ou sem origem", async () => {
    const reusable = { tenantId: TENANT, email, name: "Pessoa Nova", invitedById: ADMIN };
    await insertInvitation(sql, { ...reusable, id: "authdb-old-1", tokenHash: "h1", acceptedAt: at(0) });
    await insertInvitation(sql, { ...reusable, id: "authdb-old-2", tokenHash: "h2", expiresAt: at(-60_000) });
    await insertInvitation(sql, { ...reusable, id: "authdb-old-3", tokenHash: "h3" });
    expect((await create()).status).toBe(201);
  });

  it("serializa pedidos simultâneos e recusa e-mail já cadastrado", async () => {
    const results = await Promise.all([create(), create(), create()]);
    expect(results.map(result => result.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(results.map(result => result.body.id)).size).toBe(1);
    expect(await stored()).toHaveLength(1);
    const existing = await create({ ...params, email: "authdb-admin@authdb.invalid" });
    expect(existing.status).toBe(409);
    expect(existing.body).toMatchObject({ error: { code: "USER_EMAIL_EXISTS" } });
  });

  it("não envia e não grava quando a auditoria falha", async () => {
    await withFailingAudit(sql, () => expect(create()).rejects.toThrow());
    expect(await stored()).toEqual([]);
    expect(harness.sent).toEqual([]);
  });

  it("lista o histórico sem redefinições nem convites antigos", async () => {
    const base = { tenantId: TENANT, email, name: "Histórico" };
    await insertInvitation(sql, { ...base, id: "authdb-h1", tokenHash: hashToken("h1"), invitedById: ADMIN, createdAt: at(-2_000) });
    await insertInvitation(sql, { ...base, id: "authdb-h2", tokenHash: hashToken("h2"), expiresAt: at(-29 * DAY), createdAt: at(-1_000) });
    await insertInvitation(sql, { ...base, id: "authdb-h3", tokenHash: hashToken("h3"), expiresAt: at(-31 * DAY) });
    await insertInvitation(sql, { ...base, id: "authdb-h4", tokenHash: hashToken("h4"), purpose: "PASSWORD_RESET", resetUserId: "x", resetStamp: "y" });
    const all = (await (await listInvitations()).json()) as Array<Record<string, unknown>>;
    const mine = all.filter(row => row.email === email);
    expect(mine.map(row => row.id)).toEqual(["authdb-h2", "authdb-h1"]);
    expect(mine[1]).toStrictEqual({
      id: "authdb-h1",
      tenantId: TENANT,
      tenant: { name: `Empresa ${TENANT}`, slug: TENANT },
      invitedBy: { name: "Admin", email: "authdb-admin@authdb.invalid" },
      email,
      name: "Histórico",
      role: "OPERATOR",
      expiresAt: expect.stringMatching(/Z$/),
      acceptedAt: null,
      createdAt: expect.stringMatching(/Z$/),
    });
    expect(mine[0]).toMatchObject({ invitedBy: null });
  });
});

describe("empresas", () => {
  it("cria com auditoria, recusa apelido repetido e conta os usuários", async () => {
    const data = { name: "Empresa Criada", slug: "authdb-created" };
    const response = await createTenant(request("/api/admin/tenants", data));
    expect(response.status).toBe(201);
    const created = (await response.json()) as { id: string };
    expect(created).toStrictEqual({ id: expect.stringMatching(/^c/), ...data, createdAt: expect.stringMatching(/Z$/), updatedAt: expect.stringMatching(/Z$/) });
    expect(await auditRows(sql, created.id)).toEqual([{ userId: ADMIN, action: "CREATE", entity: "Tenant", metadata: data }]);

    const duplicate = await createTenant(request("/api/admin/tenants", data));
    expect([duplicate.status, await code(duplicate)]).toEqual([409, "TENANT_SLUG_EXISTS"]);

    const tenants = (await (await listTenants()).json()) as Array<{ id: string }>;
    expect(tenants.find(tenant => tenant.id === TENANT)).toStrictEqual({
      id: TENANT,
      name: `Empresa ${TENANT}`,
      slug: TENANT,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      _count: { users: 1 },
    });
    expect(tenants.find(tenant => tenant.id === OTHER_TENANT)).toMatchObject({ _count: { users: 0 } });
  });

  it("não mantém a empresa se a auditoria falhar", async () => {
    await withFailingAudit(sql, () => expect(createTenant(request("/api/admin/tenants", { name: "Empresa Falha", slug: "authdb-fail" }))).rejects.toThrow());
    expect(await sql.rows(`SELECT "id" FROM "Tenant" WHERE "slug" = 'authdb-fail'`)).toEqual([]);
  });
});

type Usage = {
  nextCursor: string | null;
  previousCursor: string | null;
  users: Array<{ id: string; total: number; modules: Record<string, number>; inputBytes: string; outputBytes: string; tenant: unknown }>;
};

describe("uso por usuário", () => {
  const usage = async (query: string) => (await (await getUsage(request(`/api/admin/usage?${query}`, undefined, "GET"))).json()) as Usage;
  const day = (offset: number) => new Date(getUsageDate().getTime() + offset * DAY).toISOString().slice(0, 10);
  const add = (id: string, userId: string, date: string, module: string, count: number, input: string) =>
    sql.rows(
      `INSERT INTO "UserUsageDaily" ("id","userId","date","module","operation","count","inputBytes","outputBytes","updatedAt")
       VALUES ($1,$2,$3::date,$4::"UsageModule",$1,$5,$6::bigint,1,now())`,
      [id, userId, date, module, count, input],
    );

  beforeEach(async () => {
    await insertUser(sql, "authdb-u1", { tenantId: TENANT, name: "Uso a_b 1" });
    await insertUser(sql, "authdb-u2", { name: "Uso aXb 2" });
    await insertUser(sql, "authdb-u3", { name: "Uso 100% 3" });
  });

  it("soma por usuário e módulo só dentro do período, sem perder precisão", async () => {
    await add("authdb-d1", "authdb-u1", day(0), "PDF", 3, "9007199254740993");
    await add("authdb-d2", "authdb-u1", day(0), "PDF", 2, "9007199254740993");
    await add("authdb-d3", "authdb-u1", day(0), "FOTOS", 1, "5");
    await add("authdb-d4", "authdb-u1", day(-1), "PDF", 100, "1");
    await add("authdb-d5", "authdb-u1", day(1), "PDF", 100, "1");
    await add("authdb-d6", "authdb-u2", day(0), "JORNADA", 7, "2");
    const body = await usage("period=day&q=authdb-u");
    expect(body.users.map(({ id, total, modules, inputBytes, outputBytes }) => ({ id, total, modules, inputBytes, outputBytes }))).toStrictEqual([
      { id: "authdb-u1", total: 6, modules: { JORNADA: 0, FOTOS: 1, PDF: 5 }, inputBytes: "18014398509481991", outputBytes: "3" },
      { id: "authdb-u2", total: 7, modules: { JORNADA: 7, FOTOS: 0, PDF: 0 }, inputBytes: "2", outputBytes: "1" },
      { id: "authdb-u3", total: 0, modules: { JORNADA: 0, FOTOS: 0, PDF: 0 }, inputBytes: "0", outputBytes: "0" },
    ]);
    expect(body.users[0]).toMatchObject({ name: "Uso a_b 1", email: "authdb-u1@authdb.invalid", role: "OPERATOR", status: "ACTIVE", tenant: { name: `Empresa ${TENANT}` } });
    expect(body.users[1]!.tenant).toBeNull();
  });

  it("busca sem diferenciar maiúsculas, com curingas literais", async () => {
    const ids = async (q: string) => (await usage(`q=${encodeURIComponent(q)}`)).users.map(user => user.id);
    expect(await ids("A_B")).toEqual(["authdb-u1"]);
    expect(await ids("100%")).toEqual(["authdb-u3"]);
    expect(await ids("AUTHDB-U2@")).toEqual(["authdb-u2"]);
    expect(await ids("\\")).toEqual([]);
  });

  it("pagina por identificador nos dois sentidos, mantendo a busca", async () => {
    const after = await usage("q=Uso&after=authdb-u1");
    expect([after.users.map(user => user.id), after.previousCursor, after.nextCursor]).toEqual([["authdb-u2", "authdb-u3"], "authdb-u2", null]);
    const before = await usage("q=Uso&before=authdb-u3");
    expect([before.users.map(user => user.id), before.previousCursor, before.nextCursor]).toEqual([["authdb-u1", "authdb-u2"], null, "authdb-u2"]);
  });

  it("a página administrativa carrega a mesma busca, as empresas e os convites", async () => {
    await insertInvitation(sql, { id: "authdb-page", tenantId: TENANT, email: "authdb-page@authdb.invalid", tokenHash: hashToken("page") });
    const page = await UsuariosPage({ searchParams: Promise.resolve({ q: "a_b" }) });
    const find = (node: unknown): Record<string, unknown> | null => {
      if (Array.isArray(node)) return node.map(find).find(Boolean) ?? null;
      if (!isValidElement<{ children?: unknown }>(node)) return null;
      if (node.type === harness.manager) return node.props as Record<string, unknown>;
      return find(node.props.children);
    };
    const props = find(page) as {
      initialUsers: Array<{ id: string }>;
      initialTenants: Array<{ id: string }>;
      initialInvitations: Array<Record<string, unknown>>;
    };
    expect(props.initialUsers).toStrictEqual([
      {
        id: "authdb-u1",
        tenantId: TENANT,
        tenant: { id: TENANT, name: `Empresa ${TENANT}`, slug: TENANT },
        email: "authdb-u1@authdb.invalid",
        name: "Uso a_b 1",
        role: "OPERATOR",
        status: "ACTIVE",
        createdAt: expect.stringMatching(/Z$/),
        updatedAt: expect.stringMatching(/Z$/),
      },
    ]);
    expect(props.initialTenants.find(tenant => tenant.id === TENANT)).toStrictEqual({
      id: TENANT,
      name: `Empresa ${TENANT}`,
      slug: TENANT,
      createdAt: expect.stringMatching(/Z$/),
      updatedAt: expect.stringMatching(/Z$/),
    });
    expect(props.initialInvitations.find(row => row.id === "authdb-page")).toStrictEqual({
      id: "authdb-page",
      tenantId: TENANT,
      tenant: { name: `Empresa ${TENANT}`, slug: TENANT },
      email: "authdb-page@authdb.invalid",
      name: "Convidado",
      role: "OPERATOR",
      expiresAt: expect.stringMatching(/Z$/),
      acceptedAt: null,
      createdAt: expect.stringMatching(/Z$/),
    });
  });
});
