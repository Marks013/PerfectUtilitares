/**
 * Semente e leitura dos testes de contas (`db-auth*.integration.test.ts`), só
 * pelo `pg`: as expectativas valem igualmente antes e depois da troca do cliente.
 */
import { hash } from "bcryptjs";
import { openSql } from "./db-test-support";

export type Sql = Awaited<ReturnType<typeof openSql>>;

export const ORIGIN = "http://localhost:3002";
export const PASSWORD = "Senha-Sintetica-2026!";

export function request(path: string, body?: unknown, method = "POST", ip = "198.51.100.7") {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { origin: ORIGIN, "content-type": "application/json", "x-real-ip": ip },
    body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
  });
}

/** Instante UTC como o PostgreSQL guarda em `timestamp` sem fuso. */
export const at = (offsetMs: number, now = Date.now()) => new Date(now + offsetMs).toISOString();
export const DAY = 24 * 60 * 60_000;

/** Coluna `timestamp` lida como texto de volta para ISO UTC. */
export const iso = (column: string, alias = column) => `to_char("${column}", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${alias}"`;

export async function insertTenant(sql: Sql, id: string) {
  await sql.rows(`INSERT INTO "Tenant" ("id", "name", "slug", "updatedAt") VALUES ($1, $2, $1, now() AT TIME ZONE 'UTC')`, [id, `Empresa ${id}`]);
}

let passwordHash: string | undefined;

export async function insertUser(
  sql: Sql,
  id: string,
  { tenantId = null as string | null, email = `${id}@authdb.invalid`, name = id, role = "OPERATOR", status = "ACTIVE" } = {},
) {
  passwordHash ??= await hash(PASSWORD, 4);
  await sql.rows(
    `INSERT INTO "User" ("id", "tenantId", "email", "name", "passwordHash", "role", "status", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6::"UserRole", $7::"UserStatus", (now() AT TIME ZONE 'UTC') - interval '1 hour', (now() AT TIME ZONE 'UTC') - interval '1 hour')`,
    [id, tenantId, email, name, passwordHash, role, status],
  );
}

export type UserRow = {
  id: string;
  tenantId: string | null;
  email: string;
  name: string;
  passwordHash: string;
  securityVersion: number;
  role: string;
  status: string;
};

export async function readUser(sql: Sql, idOrEmail: string) {
  const rows = await sql.rows<UserRow>(
    `SELECT "id", "tenantId", "email", "name", "passwordHash", "securityVersion", "role"::text AS "role", "status"::text AS "status"
     FROM "User" WHERE "id" = $1 OR "email" = $1`,
    [idOrEmail],
  );
  return rows[0];
}

export async function insertInvitation(
  sql: Sql,
  input: {
    id: string;
    tenantId: string;
    email: string;
    tokenHash: string;
    name?: string;
    role?: string;
    purpose?: string;
    resetUserId?: string | null;
    resetStamp?: string | null;
    invitedById?: string | null;
    expiresAt?: string;
    acceptedAt?: string | null;
    createdAt?: string;
  },
) {
  const { name = "Convidado", role = "OPERATOR", purpose = "INVITATION", resetUserId = null, resetStamp = null, invitedById = null } = input;
  await sql.rows(
    `INSERT INTO "UserInvitation" ("id", "tenantId", "email", "name", "role", "tokenHash", "purpose", "resetUserId", "resetStamp", "invitedById", "expiresAt", "acceptedAt", "createdAt")
     VALUES ($1, $2, $3, $4, $5::"UserRole", $6, $7, $8, $9, $10, $11::timestamp, $12::timestamp, $13::timestamp)`,
    [
      input.id,
      input.tenantId,
      input.email,
      name,
      role,
      input.tokenHash,
      purpose,
      resetUserId,
      resetStamp,
      invitedById,
      input.expiresAt ?? at(DAY),
      input.acceptedAt ?? null,
      input.createdAt ?? at(0),
    ],
  );
}

export async function invitationStates(sql: Sql, email: string) {
  return sql.rows<{ id: string; accepted: boolean }>(`SELECT "id", "acceptedAt" IS NOT NULL AS "accepted" FROM "UserInvitation" WHERE "email" = $1 ORDER BY "id"`, [email]);
}

export async function auditRows(sql: Sql, entityId: string) {
  return sql.rows(`SELECT "userId", "action", "entity", "metadata" FROM "AuditLog" WHERE "entityId" = $1 ORDER BY "createdAt", "id"`, [entityId]);
}

/** Faz toda gravação de auditoria falhar: o que estiver na mesma transação precisa desaparecer. */
export async function withFailingAudit<Result>(sql: Sql, run: () => Promise<Result>) {
  await sql.rows(`CREATE OR REPLACE FUNCTION authdb_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'authdb audit failure'; END $$`);
  await sql.rows(`CREATE TRIGGER authdb_fail_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION authdb_fail_audit()`);
  try {
    return await run();
  } finally {
    await sql.rows(`DROP TRIGGER authdb_fail_audit ON "AuditLog"`);
    await sql.rows(`DROP FUNCTION authdb_fail_audit()`);
  }
}

/** Apaga o que os testes de contas criam, inclusive aprovações (que o banco protege contra exclusão). */
export async function cleanAccounts(sql: Sql) {
  const users = `SELECT "id" FROM "User" WHERE "email" LIKE '%@authdb.invalid' OR "id" LIKE 'authdb%'`;
  await sql.rows(`SET session_replication_role = replica`);
  await sql.rows(`DELETE FROM "EscalaBranchPolicyVersion" WHERE "tenantId" LIKE 'authdb%'`);
  await sql.rows(`SET session_replication_role = DEFAULT`);
  await sql.rows(`DELETE FROM "AuditLog" WHERE "userId" IN (${users}) OR "entityId" LIKE 'authdb%' OR "metadata"->>'email' LIKE '%@authdb.invalid' OR "metadata"->>'slug' LIKE 'authdb%'`);
  await sql.rows(`DELETE FROM "UserInvitation" WHERE "email" LIKE '%@authdb.invalid'`);
  await sql.rows(`DELETE FROM "User" WHERE "email" LIKE '%@authdb.invalid' OR "id" LIKE 'authdb%'`);
  await sql.rows(`DELETE FROM "Tenant" WHERE "id" LIKE 'authdb%' OR "slug" LIKE 'authdb%'`);
  await sql.rows(`DELETE FROM "ApiRateLimitBucket"`);
}
