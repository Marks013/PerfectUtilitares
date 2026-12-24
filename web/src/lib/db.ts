import cuid from "@bugsnag/cuid";
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { Contract, FieldOutputTypes } from "@/generated/contract/contract.d.ts";
import contractJson from "@/generated/contract/contract.json" with { type: "json" };
import { createDatabaseConfig } from "@/lib/db-config";

// Importe os combinadores daqui: é o que permite ao dublê de testes interpretá-los.
export { all, and, not, or } from "@prisma/orm-postgres/orm-client";

/** O Prisma 7 encerrava a transação interativa após 5 s; o Prisma 8 não tem limite padrão. */
export const DEFAULT_TRANSACTION_TIMEOUT_MS = 5_000;

const CUID_GENERATOR_ID = "cuid1";

/**
 * O Prisma 8 trata `cuid()` como cuid2, cujos IDs não começam com `c`: eles
 * reprovariam `cuidV1()` e quebrariam a volta para a versão anterior da
 * aplicação. O contrato é reescrito na carga para usar o gerador `cuid1`.
 */
function withCuidV1<T>(contract: T): T {
  let replaced = 0;
  const patched = JSON.parse(JSON.stringify(contract), (_key, value) => {
    if (value?.kind !== "generator" || value.id !== "cuid2") return value;
    replaced += 1;
    return { ...value, id: CUID_GENERATOR_ID };
  }) as T;
  if (!replaced) throw new Error("O contrato não declara mais o gerador cuid2; revise a geração de IDs antes de continuar.");
  return patched;
}

/** Para `INSERT` em SQL direto, que não passa pelos geradores do cliente. */
export function createId() {
  return cuid();
}

const cuidExtension = {
  kind: "extension" as const,
  familyId: "sql" as const,
  targetId: "postgres" as const,
  id: "app-cuid1",
  version: "1.0.0",
  codecs: () => [],
  mutationDefaultGenerators: () => [{ id: CUID_GENERATOR_ID, generate: createId, stability: "field" as const }],
  create: () => ({ familyId: "sql" as const, targetId: "postgres" as const }),
};

function eventSummary(event: unknown) {
  const { code, message } = (event ?? {}) as { code?: unknown; message?: unknown };
  return { code, message };
}

// Somente código e mensagem: os eventos podem carregar parâmetros das consultas.
export const databaseLog = {
  info() {},
  warn(event: unknown) {
    // O banco pertence às migrações do Prisma 7 e nunca é assinado pelo Prisma 8.
    if (eventSummary(event).code === "CONTRACT.SIGNATURE_MISSING") return;
    console.warn("[db]", eventSummary(event));
  },
  error(event: unknown) {
    console.error("[db]", eventSummary(event));
  },
};

export function createDatabaseOptions(env: Parameters<typeof createDatabaseConfig>[0] = process.env as Parameters<typeof createDatabaseConfig>[0]) {
  const url = env?.DATABASE_URL?.trim() || (process.env.NODE_ENV === "test" ? "postgresql://test:test@127.0.0.1:5432/perfectutilitares_test" : undefined);
  const { pool, schema } = createDatabaseConfig({ ...env, DATABASE_URL: url });
  // O SQL do Prisma 8 usa o schema do contrato; outro `?schema=` seria ignorado em silêncio.
  if (schema !== "public") throw new Error("DATABASE_URL deve usar o schema public.");
  const { connectionString, max, connectionTimeoutMillis } = pool;
  const idleTimeoutMillis = pool.idleTimeoutMillis ?? undefined;

  return {
    url: connectionString as string,
    poolOptions: { max, connectionTimeoutMillis, idleTimeoutMillis },
    transactionOptions: { timeout: DEFAULT_TRANSACTION_TIMEOUT_MS },
    log: databaseLog,
  };
}

export function createDatabase(env?: Parameters<typeof createDatabaseOptions>[0]) {
  return postgres({
    contract: contractFromJson<Contract>(withCuidV1(contractJson)),
    extensions: [cuidExtension],
    ...createDatabaseOptions(env),
  });
}

export type Database = ReturnType<typeof createDatabase>;
/** Cliente de uma transação: substitui `Prisma.TransactionClient`. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
/** Aceita o cliente ou uma transação, para funções que funcionam com os dois. */
export type DatabaseExecutor = Pick<Transaction, "orm" | "raw" | "query" | "execute">;

/** Tipos das linhas como o cliente as devolve: substituem os tipos de modelo do Prisma 7. */
export type ModelFields = FieldOutputTypes["public"];

// No `next dev` o cliente sobrevive ao recarregamento, mas cada camada (páginas, rotas)
// carrega a sua própria cópia do Prisma, e um `param()` de outra cópia é recusado.
// Por isso o reaproveitamento é por cópia; em produção não há cache global.
const globalForDatabase = globalThis as unknown as { databases?: WeakMap<typeof postgres, Database> };
if (process.env.NODE_ENV !== "production") globalForDatabase.databases ??= new WeakMap();
const cache = globalForDatabase.databases;

export const db = cache?.get(postgres) ?? createDatabase();
cache?.set(postgres, db);
