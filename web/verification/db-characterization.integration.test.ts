/**
 * Comportamento da aplicação contra o banco real nos fluxos mais sujeitos a
 * mudar na troca do cliente. As expectativas são literais: foram registradas
 * com o Prisma 7 e devem continuar iguais depois de cada conversão.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { disposableDatabaseUrl, jsonRequest, openSql } from "./db-test-support";

const actor = vi.hoisted(() => ({ id: "characterization-admin" }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: actor.id, role: "ADMIN", status: "ACTIVE" } })) }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { POST as acceptInvitation } from "@/app/api/invitations/accept/route";
import { POST as createCode } from "@/app/api/jornada/codigos/route";
import { checkSharedRateLimit } from "@/lib/api/rate-limit";
import { hashToken } from "@/lib/auth/token-hash";
import { readFeriasSnapshot } from "@/lib/ferias/repository";
import { createReajusteModuleSession, encodeReajusteSessionCookie, verifyReajusteModuleSessionCookie } from "@/lib/reajuste-salarial/access-session";
import { recordUserUsage } from "@/lib/usage/record";
import { getUsageDate } from "@/lib/usage/period";
import { cuidV1 } from "@/lib/cuid-v1";

const TENANT = "char-tenant";
const INVITE_EMAIL = "convite@characterization.invalid";
const HORARIOS = "03:17 07:17 08:19 12:19";
let sql: Awaited<ReturnType<typeof openSql>>;

async function cleanUp() {
  await sql.rows(`DELETE FROM "AuditLog" WHERE "userId" = $1 OR "userId" IN (SELECT "id" FROM "User" WHERE "email" = $2)`, [actor.id, INVITE_EMAIL]);
  await sql.rows(`DELETE FROM "AuditLog" WHERE "entity" = 'ReajusteSalarialSession' AND "entityId" IN (SELECT "id" FROM "ReajusteSalarialSession" WHERE "tenantId" = $1)`, [TENANT]);
  await sql.rows(`DELETE FROM "CodigoJornada" WHERE "horariosOriginal" = $1`, [HORARIOS]);
  await sql.rows(`DELETE FROM "User" WHERE "id" = $1 OR "email" = $2`, [actor.id, INVITE_EMAIL]);
  for (const table of ["UnimedPayrollLoan", "UnimedInvoiceItem", "UnimedBeneficiary", "UnimedBranch"]) {
    await sql.rows(`DELETE FROM "${table}" WHERE "tenantId" = $1`, [TENANT]);
  }
  await sql.rows(`DELETE FROM "Tenant" WHERE "id" = $1`, [TENANT]);
  await sql.rows(`DELETE FROM "ApiRateLimitBucket"`);
}

beforeAll(async () => {
  disposableDatabaseUrl();
  process.env.DEFAULT_TENANT_SLUG = "characterization";
  process.env.REAJUSTE_ACCESS_COOKIE_SECRET = "c".repeat(48);
  sql = await openSql();
  await cleanUp();
  await sql.rows(`INSERT INTO "Tenant" ("id", "name", "slug", "updatedAt") VALUES ($1, 'Caracterização', 'characterization', now())`, [TENANT]);
  await sql.rows(
    `INSERT INTO "User" ("id", "tenantId", "email", "name", "passwordHash", "role", "updatedAt")
     VALUES ($1, $2, 'admin@characterization.invalid', 'Admin', 'x', 'ADMIN', now())`,
    [actor.id, TENANT],
  );
});

afterAll(async () => {
  await cleanUp();
  await sql.close();
});

describe("ambiente", () => {
  it("roda em fuso negativo", () => {
    expect(new Date("2026-03-01T00:00:00Z").getTimezoneOffset()).toBe(180);
  });
});

describe("limite de tentativas compartilhado", () => {
  it("soma dentro da janela e reinicia quando ela vence, sem deslocar o horário pelo fuso", async () => {
    const options = { limit: 2, windowMs: 60_000 };
    const before = Date.now();
    const first = await checkSharedRateLimit("characterization:rate", options);
    expect(first).toMatchObject({ limited: false, remaining: 1 });
    expect(first.resetAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(first.resetAt).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(await checkSharedRateLimit("characterization:rate", options)).toEqual({ limited: false, remaining: 0, resetAt: first.resetAt });
    expect((await checkSharedRateLimit("characterization:rate", options)).limited).toBe(true);

    await sql.rows(`UPDATE "ApiRateLimitBucket" SET "resetAt" = "resetAt" - interval '2 minutes' WHERE "key" = 'characterization:rate'`);
    expect(await checkSharedRateLimit("characterization:rate", options)).toMatchObject({ limited: false, remaining: 1 });
  });
});

describe("identificadores e unicidade", () => {
  it("cria com cuid v1, grava a auditoria e responde 409 à duplicata", async () => {
    const created = await createCode(jsonRequest("/api/jornada/codigos", { horariosOriginal: HORARIOS, codigo: "0987" }));
    const body = (await created.json()) as { id: string };
    expect(created.status).toBe(201);
    expect(cuidV1().safeParse(body.id).success).toBe(true);
    const audit = await sql.rows(`SELECT "userId", "action", "metadata" FROM "AuditLog" WHERE "entity" = 'CodigoJornada' AND "entityId" = $1`, [body.id]);
    expect(audit).toEqual([{ userId: actor.id, action: "CREATE", metadata: expect.objectContaining({ horariosOriginal: HORARIOS }) }]);

    const duplicate = await createCode(jsonRequest("/api/jornada/codigos", { horariosOriginal: HORARIOS, codigo: "0986" }));
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: { code: "CODIGO_HORARIO_EXISTS" } });
  });
});

describe("atualização condicional", () => {
  it("aceita um convite uma única vez mesmo com pedidos concorrentes", async () => {
    const token = "t".repeat(48);
    await sql.rows(
      `INSERT INTO "UserInvitation" ("id", "tenantId", "email", "name", "role", "tokenHash", "expiresAt", "purpose")
       VALUES ('char-invite', $1, $2, 'Convidado', 'OPERATOR', $3, (now() AT TIME ZONE 'UTC') + interval '1 day', 'INVITATION')`,
      [TENANT, INVITE_EMAIL, hashToken(token)],
    );
    const password = "Senha-Caracterizacao-2026!";
    // Segura a linha do convite até os quatro pedidos o terem lido e estarem parados na gravação:
    // sem isso o resultado depende do relógio, e quem chega depois recebe 404 em vez de 410.
    const holder = await openSql();
    let responses: Response[];
    try {
      await holder.rows("BEGIN");
      await holder.rows(`SELECT "id" FROM "UserInvitation" WHERE "id" = 'char-invite' FOR UPDATE`);
      const pending = Array.from({ length: 4 }, () => acceptInvitation(jsonRequest("/api/invitations/accept", { token, password, confirmPassword: password })));
      await vi.waitFor(
        async () => {
          const [waiting] = await sql.rows<{ total: number }>(
            `SELECT count(*)::int AS total FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          expect(waiting?.total).toBe(4);
        },
        { timeout: 20_000, interval: 50 },
      );
      await holder.rows("COMMIT");
      responses = await Promise.all(pending);
    } finally {
      await holder.close();
    }
    expect(responses.map(response => response.status).sort()).toEqual([201, 410, 410, 410]);
    expect(await sql.rows(`SELECT count(*)::int AS total FROM "User" WHERE "email" = $1`, [INVITE_EMAIL])).toEqual([{ total: 1 }]);
    expect(await sql.rows(`SELECT "acceptedAt" IS NOT NULL AS accepted FROM "UserInvitation" WHERE "id" = 'char-invite'`)).toEqual([{ accepted: true }]);
  });
});

describe("datas e somas", () => {
  it("grava o dia de uso em @db.Date e soma de forma atômica", async () => {
    const usage = { userId: actor.id, module: "PDF" as const, operation: "caracterizacao", inputBytes: 9_007_199_254_740_993n, outputBytes: 2 };
    await Promise.all(Array.from({ length: 5 }, () => recordUserUsage(usage)));
    const rows = await sql.rows(
      `SELECT "id", "date"::text AS date, "operation", "count", "inputBytes"::text AS input, "outputBytes"::text AS output,
              abs(extract(epoch FROM ("createdAt" - (now() AT TIME ZONE 'UTC')))) < 60 AS "createdUtc"
       FROM "UserUsageDaily" WHERE "userId" = $1`,
      [actor.id],
    );
    expect(rows).toEqual([
      {
        id: expect.any(String),
        date: getUsageDate().toISOString().slice(0, 10),
        operation: "CARACTERIZACAO",
        count: 5,
        input: "45035996273704965",
        output: "10",
        createdUtc: true,
      },
    ]);
    expect(cuidV1().safeParse(rows[0]!.id).success).toBe(true);
  });
});

describe("sessão de módulo", () => {
  it("cria, audita e revalida a sessão com instantes em UTC", async () => {
    const created = await createReajusteModuleSession();
    const session = await verifyReajusteModuleSessionCookie(created.value);
    expect(session).toEqual({ id: created.id, tenantId: TENANT, operatorName: "Dp Planalto", expiresAt: created.expiresAt, role: "STANDARD" });
    expect(await sql.rows(`SELECT "expiresAt"::text AS expires FROM "ReajusteSalarialSession" WHERE "id" = $1`, [created.id])).toEqual([
      { expires: created.expiresAt.toISOString().replace("T", " ").replace("Z", "").replace(/\.?0+$/, "") },
    ]);
    expect(await verifyReajusteModuleSessionCookie(encodeReajusteSessionCookie("z".repeat(43)))).toBeNull();
    expect(await sql.rows(`SELECT "metadata" ->> 'accessChannel' AS channel FROM "AuditLog" WHERE "entityId" = $1`, [created.id])).toEqual([
      { channel: "REAJUSTE_SALARIAL_MODULE_PASSWORD" },
    ]);
  });
});

describe("dinheiro e datas lidos da base Unimed", () => {
  it("entrega valores com duas casas, dias sem deslocamento e a mesma revisão", async () => {
    const at = "2026-09-02 12:00:00";
    const run = (text: string) => sql.rows(text.replaceAll("$T", `'${TENANT}'`).replaceAll("$AT", `'${at}'`));
    await run(`INSERT INTO "UnimedCompetency" ("id","tenantId","year","month","status","updatedAt") VALUES ('char-comp',$T,2026,9,'ACTIVE',$AT)`);
    await run(`INSERT INTO "UnimedImportBatch" ("id","tenantId","competencyId","idempotencyKey","status","publishedAt","updatedAt")
               VALUES ('char-batch',$T,'char-comp','char','PUBLISHED',$AT,$AT)`);
    await run(`INSERT INTO "UnimedImportSourceResult" ("id","batchId","source","fileCount","rowCount","checksum")
               VALUES ('char-source-b','char-batch','BENEFICIARIES',1,1,'b'), ('char-source-i','char-batch','INVOICES',1,1,'i')`);
    await run(`INSERT INTO "UnimedImportSnapshot" ("id","tenantId","competencyId","source","checksum","rowCount","payload","updatedAt")
               VALUES ('char-snap-b',$T,'char-comp','BENEFICIARIES','b',1,'{}',$AT), ('char-snap-i',$T,'char-comp','INVOICES','i',1,'{}',$AT)`);
    await run(`INSERT INTO "UnimedBranch" ("id","tenantId","code","name","cnpj","updatedAt") VALUES ('char-branch',$T,'01','Matriz','00000000000100',$AT)`);
    await run(`INSERT INTO "UnimedBeneficiary" ("id","tenantId","competencyId","branchId","sourceKey","fullName","cpf","category","birthDate","planCode","updatedAt")
               VALUES ('char-person',$T,'char-comp','char-branch','p1','Pessoa Sintética','00000000000','HOLDER','1990-01-01','P1',$AT)`);
    await run(`INSERT INTO "UnimedInvoiceItem" ("id","tenantId","competencyId","beneficiaryId","sourceKey","beneficiaryName","category","itemDescription","amount")
               VALUES ('char-invoice',$T,'char-comp','char-person','i1','Pessoa Sintética','HOLDER','Mensalidade',1234.50)`);
    await run(`INSERT INTO "UnimedAgeBracket" ("id","tenantId","code","label","minAge","maxAge","sortOrder","updatedAt") VALUES ('char-age',$T,'A','Faixa A',0,99,1,$AT)`);
    await run(`INSERT INTO "UnimedPlanPriceVersion" ("id","tenantId","ageBracketId","planCode","employeeAmount","companyAmount","validFrom","updatedAt")
               VALUES ('char-price',$T,'char-age','P1',0.10,1000.00,'2026-09-01',$AT)`);

    const snapshot = await readFeriasSnapshot(TENANT, "2026-09");
    expect(snapshot.beneficiaries).toEqual([expect.objectContaining({ birthDate: "1990-01-01", branchLabel: "01 - Matriz" })]);
    expect(snapshot.invoices).toEqual([expect.objectContaining({ amount: "1234.50" })]);
    expect(snapshot.prices).toEqual([expect.objectContaining({ employeeAmount: "0.10", companyAmount: "1000.00", validFrom: "2026-09-01", validTo: null })]);
    expect(snapshot.sources.map(source => [source.ready, source.competency])).toEqual([
      [true, "2026-09"],
      [true, "2026-09"],
      [false, "2026-09"],
    ]);
    // A revisão é o hash do JSON das linhas: muda se um tipo mudar de forma (data, decimal, nulo).
    expect(snapshot.revision).toMatchInlineSnapshot(`"b474163265269a9e9572399303ed8cb99cfb8bc0c44eb6fe3686b091047d4b2e"`);
  });
});
