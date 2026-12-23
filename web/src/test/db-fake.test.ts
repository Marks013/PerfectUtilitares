import { beforeEach, describe, expect, it, vi } from "vitest";
import { all, and, db, not, or } from "@/lib/db";
import { jsonPathArrayContains, jsonPathEquals, textArray } from "@/lib/db-sql";
import { toDbDecimal } from "@/lib/db-values";
import { dbFake, uniqueViolation } from "@/test/db-fake";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

const orm = db.orm.public;

beforeEach(() => dbFake.reset());

describe("dublê de banco: forma canônica", () => {
  it("grava filtros, ordenação, paginação e relações como no Prisma 7", async () => {
    const since = new Date("2026-01-01T00:00:00Z");
    await orm.User.where({ status: "ACTIVE" })
      .where(user => and(user.createdAt.gte(since), user.createdAt.lt(since), or(user.name.ilike("%a%"), not(user.tenantId.isNull()))))
      .where(user => user.auditLogs.some(log => log.action.eq("LOGIN")))
      .select("id", "email")
      .include("tenant", tenant => tenant.select("slug"))
      .orderBy([user => user.createdAt.desc(), user => user.id.asc()])
      .offset(5)
      .limit(10)
      .all();

    expect(dbFake.models.User.all).toHaveBeenCalledWith({
      where: {
        status: "ACTIVE",
        createdAt: { gte: since, lt: since },
        OR: [{ name: { ilike: "%a%" } }, { NOT: { tenantId: null } }],
        auditLogs: { some: { action: "LOGIN" } },
      },
      select: { id: true, email: true, tenant: { select: { slug: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: 5,
      take: 10,
    });
  });

  it("grava a ordenação por campo de relação e recusa campo inexistente", async () => {
    await orm.UnimedPlanPriceVersion.orderBy([price => price.planCode.asc(), price => price.ageBracket.sortOrder.asc()]).all();

    expect(dbFake.models.UnimedPlanPriceVersion.all).toHaveBeenCalledWith({ orderBy: [{ planCode: "asc" }, { ageBracket: { sortOrder: "asc" } }] });
    expect(() => orm.UnimedPlanPriceVersion.orderBy(price => (price.ageBracket as unknown as Record<string, { asc(): never }>).inexistente?.asc())).toThrow(
      "Campo inexistente",
    );
    expect(() => orm.UnimedInvoiceItem.orderBy(item => (item.beneficiary as unknown as Record<string, { asc(): never }>).hasAddon?.asc())).toThrow(TypeError);
  });

  it("registra escritas aninhadas, agregações, SQL direto e transação", async () => {
    await db.transaction(async tx => {
      await tx.orm.public.AuditLog.where(all()).aggregate(aggregate => ({ total: aggregate.count() }));
    });
    await orm.User.create({ email: "a@b.invalid", name: "a", passwordHash: "x", tenant: tenant => tenant.connect({ id: "t" }) });
    await orm.AuditLog.where((row, { fns }) => and(jsonPathEquals(fns, row.metadata, ["a"], 1), jsonPathArrayContains(fns, row.metadata, ["b"], [2]))).all();
    await db.query(db.raw.sql`SELECT ${textArray(["a"])}`.returnsRow({ id: "pg/text@1" }).build());

    expect(dbFake.calls[0]).toMatchObject({ model: "AuditLog", terminal: "aggregate", inTransaction: true, args: { aggregate: { total: "count" } } });
    expect(dbFake.models.User.create).toHaveBeenCalledWith({ data: expect.objectContaining({ tenant: { connect: { id: "t" } } }) });
    expect(dbFake.calls[2]?.args.where).toMatchObject({
      RAW: "(? #> ?::text[] = ?::jsonb)",
      values: [{ column: "metadata" }, "{a}", "1"],
      AND: [{ RAW: expect.stringContaining("jsonb_typeof") }],
    });
    expect(dbFake.query).toHaveBeenCalledWith({ sql: "SELECT ?", values: [["a"]] });
  });

  it("ordena coluna booleana somente por SQL direto, como o cliente real", async () => {
    await orm.JornadaRule.orderBy([(rule, { fns }) => fns.raw`${rule.active}`.returns("pg/bool@1").desc(), rule => rule.duracaoMinutos.asc()]).all();

    expect(dbFake.models.JornadaRule.all).toHaveBeenCalledWith({ orderBy: [{ active: "desc" }, { duracaoMinutos: "asc" }] });
    expect(() => orm.JornadaRule.orderBy(rule => (rule.active as unknown as { desc(): never }).desc())).toThrow(TypeError);
  });

  it("não mistura a ordenação no filtro em SQL direto", async () => {
    await orm.AuditLog.where((row, { fns }) => jsonPathEquals(fns, row.metadata, ["a"], 1)).all();

    expect(dbFake.models.AuditLog.all).toHaveBeenCalledWith({ where: { RAW: "(? #> ?::text[] = ?::jsonb)", values: [{ column: "metadata" }, "{a}", "1"] } });
    expect(Object.keys(dbFake.calls[0]?.args.where as object)).toEqual(["RAW", "values"]);
  });

  it("substitui o select anterior e mantém as relações incluídas", async () => {
    await orm.User.select("id").include("tenant").select("email").first();

    expect(dbFake.models.User.first).toHaveBeenCalledWith({ select: { email: true, tenant: true } });
  });

  it("devolve padrões neutros e simula falhas", async () => {
    await expect(orm.User.where({ id: "u" }).first()).resolves.toBeNull();
    await expect(orm.User.where({ id: "u" }).updateAndCount({ name: "x" })).resolves.toBe(0);
    dbFake.models.Tenant.create.mockRejectedValueOnce(uniqueViolation("Tenant_slug_key"));
    await expect(orm.Tenant.create({ name: "a", slug: "a" })).rejects.toMatchObject({ sqlState: "23505", constraint: "Tenant_slug_key" });
  });
});

describe("dublê de banco: recusa o que o Prisma 8 erraria", () => {
  it.each([
    ["filtro undefined", () => orm.User.where({ tenantId: undefined as never }), "undefined"],
    ["campo inexistente", () => orm.User.where({ nope: 1 } as never), "inexistente"],
    ["Date em @db.Date", () => orm.UserUsageDaily.where({ date: new Date() as never }), "toDateOnly"],
    ["número em Decimal", () => orm.UnimedInvoiceItem.where({ amount: 1 as never }), "toDbDecimal"],
    ["massa sem where", () => (orm.User as unknown as { deleteAndCount(): unknown }).deleteAndCount(), "exige .where()"],
    ["updateFirst sem chave primária", () => orm.User.where({ email: "a", name: "b" }).updateFirst({ name: "c" }), "chave primária"],
    ["deleteFirst sem chave primária", () => orm.User.where({ email: "a" }).deleteFirst(), "chave primária"],
    ["updateAndCount sem campos", () => orm.User.where({ id: "u" }).updateAndCount({ name: undefined as never }), "não grava"],
    ["callback em upsert", () => orm.SeoWebVital.upsert({ create: {} as never, update: (() => ({})) as never }), "SQL direto"],
  ])("%s", (_label, operation, message) => {
    expect(operation).toThrow(message);
  });

  it("aceita Decimal convertido e updateFirst pela chave primária", async () => {
    await expect(
      orm.UnimedInvoiceItem.where({ amount: toDbDecimal("1.5") })
        .all()
        .then(rows => rows),
    ).resolves.toEqual([]);
    await expect(orm.User.where({ id: "u" }).updateFirst({ name: "c" })).resolves.toBeNull();
  });
});
