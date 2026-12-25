/**
 * A camada Prisma 8 (`src/lib/db*.ts`) contra o banco real, incluindo as
 * armadilhas que o dublê de testes não enxerga. Os valores "como no Prisma 7"
 * são literais, registrados enquanto os dois clientes conviviam.
 */
import Decimal from "decimal.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { all, and, createDatabase, type DatabaseExecutor, db, not, or, type Transaction } from "@/lib/db";
import {
  isConnectionTimeout,
  isForeignKeyViolation,
  isLockUnavailable,
  isRecordNotFound,
  isTransactionTimeout,
  isUniqueViolation,
  isWriteConflict,
  requireRecord,
  violatedConstraint,
} from "@/lib/db-errors";
import { jsonPathArrayContains, jsonPathEquals, textArray } from "@/lib/db-sql";
import { chunk, fromDateOnly, fromDbDecimal, fromDbList, toDateOnly, toDbDecimal } from "@/lib/db-values";
import { disposableDatabaseUrl, openSql } from "./db-test-support";
import { cuidV1 } from "@/lib/cuid-v1";

const orm = db.orm.public;
const run = `layer${Date.now().toString(36)}`;
const isCuid = (value: string) => cuidV1().safeParse(value).success;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let tenantId = "";
let userId = "";

async function cleanUp() {
  await orm.JornadaRule.where(rule => rule.nome.like("layer%")).deleteAndCount();
  await orm.SeoWebVital.where(vital => vital.path.like("/layer%")).deleteAndCount();
  await orm.User.where(user => user.email.like("layer%")).deleteAndCount();
  await orm.Tenant.where(tenant => tenant.slug.like("layer%")).deleteAndCount();
}

beforeAll(async () => {
  disposableDatabaseUrl();
  await cleanUp();
  tenantId = (await orm.Tenant.create({ name: "Camada", slug: run })).id;
  userId = (await orm.User.create({ tenantId, email: `${run}@layer.invalid`, name: "Camada", passwordHash: "x" })).id;
});

afterAll(async () => {
  await cleanUp();
  await db.close();
});

describe("identificadores", () => {
  it("gera cuid v1 em create, createAll, upsert e transação", async () => {
    const created = await orm.Tenant.create({ name: "a", slug: `${run}-a` });
    const many = await orm.Tenant.createAll([
      { name: "b", slug: `${run}-b` },
      { name: "c", slug: `${run}-c` },
    ]);
    const upserted = await orm.Tenant.upsert({ create: { name: "d", slug: `${run}-d` }, update: {}, conflictOn: ["slug"] });
    const inside = await db.transaction(async (tx: Transaction) => tx.orm.public.Tenant.create({ name: "e", slug: `${run}-e` }));
    for (const row of [created, ...many, upserted, inside]) expect(row.id.startsWith("c") && isCuid(row.id)).toBe(true);
    expect(created.updatedAt).toBeInstanceOf(Date);
  });

  it("aceita o cliente onde se espera um executor", () => {
    const executor: DatabaseExecutor = db;
    expect(executor.orm).toBe(db.orm);
  });
});

describe("índices", () => {
  // A lista de revisões do Escalas procura o histórico por (entity, entityId).
  it("o registro de auditoria tem índice por entidade e identificador", async () => {
    const sql = await openSql();
    const indexes = await sql.rows<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE tablename = 'AuditLog'`);
    await sql.close();
    expect(indexes.map(index => index.indexdef)).toContainEqual(expect.stringContaining('(entity, "entityId")'));
  });
});

describe("escritas condicionais", () => {
  it("updateAndCount com guarda tem um único vencedor", async () => {
    const { id } = await orm.SeoWebVital.create({ path: `/${run}`, metric: "CLS", value: 0, rating: "good" });
    const results = await Promise.all(Array.from({ length: 6 }, () => orm.SeoWebVital.where({ id, value: 0 }).updateAndCount({ value: 1 })));
    expect(results.sort()).toEqual([0, 0, 0, 0, 0, 1]);
  });

  it("escrita sem linha devolve null ou zero, e requireRecord restaura o erro", async () => {
    expect(await orm.User.where({ id: "inexistente" }).updateFirst({ name: "x" })).toBeNull();
    expect(await orm.User.where({ id: "inexistente" }).updateAndCount({ name: "x" })).toBe(0);
    let caught: unknown;
    try {
      requireRecord(await orm.User.where({ id: "inexistente" }).deleteFirst());
    } catch (error) {
      caught = error;
    }
    expect(isRecordNotFound(caught)).toBe(true);
    await expect(orm.User.where({ id: "inexistente" }).firstOrThrow()).rejects.toSatisfy(isRecordNotFound);
  });
});

describe("diferenças que o dublê reproduz", () => {
  it("o segundo select substitui o primeiro", async () => {
    const row = await orm.User.where({ id: userId }).select("id").select("name").first();
    expect(Object.keys(row ?? {})).toEqual(["name"]);
  });

  it("updateAndCount sem campos devolve 0, mesmo com a linha casando", async () => {
    expect(await orm.User.where({ id: userId }).updateAndCount({})).toBe(0);
    expect(await orm.User.where({ id: userId }).aggregate(aggregate => ({ total: aggregate.count() }))).toEqual({ total: 1 });
  });
});

describe("tipos", () => {
  it("grava o dia UTC em @db.Date, como o Prisma 7, em fuso negativo", async () => {
    const instant = new Date("2026-03-16T02:30:00.000Z");
    await orm.UserUsageDaily.create({ userId, date: toDateOnly(instant), module: "PDF", operation: "v8", inputBytes: 9_007_199_254_740_993n });
    const rows = await orm.UserUsageDaily.where({ userId }).all();
    expect(rows.map(row => row.date)).toEqual(["2026-03-16"]);
    expect(rows[0]!.inputBytes).toBe(9_007_199_254_740_993n);
    expect(fromDateOnly(rows[0]!.date)).toEqual(new Date("2026-03-16T00:00:00.000Z"));
    const stored = await db.query(
      db.raw.sql`SELECT "date"::text AS "date", "inputBytes"::text AS "bytes" FROM "UserUsageDaily" WHERE "userId" = ${userId}`
        .returnsRow({ date: "pg/text@1", bytes: "pg/text@1" })
        .build(),
    );
    expect(stored).toEqual([{ date: "2026-03-16", bytes: "9007199254740993" }]);
  });

  it("escreve e lê dinheiro sem perder casas", async () => {
    const bracket = await orm.UnimedAgeBracket.create({ tenantId, code: "A", label: "A", minAge: 0, maxAge: 9, sortOrder: 1 });
    const price = await orm.UnimedPlanPriceVersion.create({
      tenantId,
      ageBracketId: bracket.id,
      planCode: "P",
      employeeAmount: toDbDecimal(new Decimal("0.1").plus("0.2")),
      companyAmount: toDbDecimal("123456789012.34"),
      validFrom: "2026-01-01",
    });
    const stored = await db.query(
      db.raw.sql`SELECT "employeeAmount"::text AS "employee", "companyAmount"::text AS "company" FROM "UnimedPlanPriceVersion" WHERE "id" = ${price.id}`
        .returnsRow({ employee: "pg/text@1", company: "pg/text@1" })
        .build(),
    );
    expect(stored).toEqual([{ employee: "0.30", company: "123456789012.34" }]);
    expect(fromDbDecimal(price.companyAmount).plus("0.01").toFixed(2)).toBe("123456789012.35");
    // A forma que as respostas JSON já tinham com o `Prisma.Decimal`: texto sem zeros à direita.
    expect(JSON.stringify(price.employeeAmount)).toBe('"0.3"');
  });

  it("calcula em decimal.js com a precisão e o arredondamento que o Prisma.Decimal usava", () => {
    expect([Decimal.precision, Decimal.rounding]).toEqual([20, Decimal.ROUND_HALF_UP]);
  });

  it("lê lista omitida como vazia e divide inserções grandes", async () => {
    const base = { duracaoMinutos: 1, horasSemanais: 1, horasMensais: 1, intervaloMin: 1, intervaloMax: 2 };
    const rows = Array.from({ length: 9_000 }, (_, index) => ({ ...base, nome: `${run}-${index}` }));
    const total = await db.transaction(
      async tx => {
        let count = 0;
        for (const batch of chunk(rows)) count += await tx.orm.public.JornadaRule.createAndCount(batch);
        return count;
      },
      { timeout: 30_000 },
    );
    expect(total).toBe(9_000);
    const [first] = await orm.JornadaRule.where({ nome: `${run}-0` }).all();
    expect(fromDbList(first!.diasValidos)).toEqual([]);
  });
});

describe("erros", () => {
  it("reconhece unicidade, chave estrangeira e bloqueio", async () => {
    const duplicate = () => orm.Tenant.create({ name: "x", slug: run });
    const error = await db.transaction(async tx => tx.orm.public.Tenant.create({ name: "x", slug: run })).catch(caught => caught);
    await expect(duplicate()).rejects.toSatisfy(isUniqueViolation);
    expect([isUniqueViolation(error, "Tenant_slug_key"), isUniqueViolation(error, "outra"), violatedConstraint(error)]).toEqual([true, false, "Tenant_slug_key"]);
    await expect(orm.User.create({ tenantId: "inexistente", email: `${run}-fk@layer.invalid`, name: "x", passwordHash: "x" })).rejects.toSatisfy(
      isForeignKeyViolation,
    );
    const locked = db.transaction(async tx => {
      await tx.execute(tx.raw.sql`LOCK TABLE "JornadaRule" IN ACCESS EXCLUSIVE MODE`.affectedCount().build());
      await db.transaction(async other => other.execute(other.raw.sql`LOCK TABLE "JornadaRule" IN SHARE MODE NOWAIT`.affectedCount().build()));
    });
    await expect(locked).rejects.toSatisfy(isLockUnavailable);
  });

  it("reconhece conflito detectado no COMMIT", async () => {
    const attempt = (slug: string) =>
      db.transaction(
        async tx => {
          await tx.orm.public.Tenant.where(tenant => tenant.slug.like("layer-skew%")).all();
          await pause(100);
          await tx.orm.public.Tenant.create({ name: "skew", slug });
          await pause(100);
        },
        { isolationLevel: "Serializable" },
      );
    const results = await Promise.allSettled([attempt(`layer-skew1-${run}`), attempt(`layer-skew2-${run}`)]);
    const failures = results.filter(result => result.status === "rejected");
    expect(failures).toHaveLength(1);
    expect(isWriteConflict(failures[0]!.reason)).toBe(true);
  });

  it("limita a transação e a espera por conexão", async () => {
    await expect(db.transaction(async () => pause(300), { timeout: 50 })).rejects.toSatisfy(isTransactionTimeout);
    const small = createDatabase({ DATABASE_URL: process.env.DATABASE_URL, DATABASE_POOL_MAX: "1", DATABASE_CONNECTION_TIMEOUT_MS: "200" });
    try {
      const blocked = small.transaction(async tx => {
        await tx.orm.public.Tenant.first();
        await small.orm.public.Tenant.first();
      });
      await expect(blocked).rejects.toSatisfy(isConnectionTimeout);
    } finally {
      await small.close();
    }
  });
});

describe("filtros em SQL direto, com a semântica do Prisma 7", () => {
  it("casa as mesmas linhas em path equals (inclusive negado) e array_contains", async () => {
    const samples = [{ a: { b: 2 }, list: [{ id: "1", x: 1 }] }, { a: { b: "2" }, list: { id: "1" } }, { list: [] }, {}];
    const ids: string[] = [];
    for (const [index, metadata] of samples.entries()) {
      ids.push((await orm.AuditLog.create({ userId, action: "CREATE", entity: `${run}-json`, entityId: String(index), metadata: metadata as never })).id);
    }
    ids.push((await orm.AuditLog.create({ userId, action: "CREATE", entity: `${run}-json`, entityId: "null" })).id);
    const scope = orm.AuditLog.where({ entity: `${run}-json` }).orderBy(row => row.entityId.asc()).select("entityId");
    const current = async (query: typeof scope) => (await query.all()).map(row => row.entityId);

    expect(await current(scope.where((row, { fns }) => jsonPathEquals(fns, row.metadata, ["a", "b"], 2)))).toEqual(["0"]);
    // Caminho ausente ou coluna NULL ficam de fora também da negação.
    expect(await current(scope.where((row, { fns }) => not(jsonPathEquals(fns, row.metadata, ["a", "b"], 2))))).toEqual(["1"]);
    // Só casa quando o valor no caminho é um array: a linha "1" tem um objeto em `list`.
    expect(await current(scope.where((row, { fns }) => jsonPathArrayContains(fns, row.metadata, ["list"], [{ id: "1" }])))).toEqual(["0"]);
  });

  it("passa listas como um único parâmetro e combina filtros", async () => {
    const found = await db.query(
      db.raw.sql`SELECT "id" FROM "User" WHERE "id" = ANY(${textArray([userId, 'com,vírgula"'])}::text[])`.returnsRow({ id: "pg/text@1" }).build(),
    );
    expect(found).toEqual([{ id: userId }]);
    expect(await db.query(db.raw.sql`SELECT "id" FROM "User" WHERE "id" = ANY(${textArray([])}::text[])`.returnsRow({ id: "pg/text@1" }).build())).toEqual([]);
    const combined = await orm.User.where(user => and(user.id.eq(userId), or(user.name.eq("nada"), user.email.ilike("%LAYER%"))))
      .select("id")
      .all();
    expect(combined).toEqual([{ id: userId }]);
    expect(await orm.User.where(all()).aggregate(aggregate => ({ total: aggregate.count() }))).toEqual({ total: expect.any(Number) });
  });
});
