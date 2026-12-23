import { BigNumber } from "@prisma/orm-postgres/runtime";
import { type Mock, vi } from "vitest";
import contract from "@/generated/contract/contract.json" with { type: "json" };
import type { Database } from "@/lib/db";

/**
 * Dublê de `@/lib/db` que grava cada operação numa forma canônica, próxima dos
 * argumentos do Prisma 7:
 *
 *   vi.mock("@/lib/db", () => import("@/test/db-fake"));
 *   import { dbFake } from "@/test/db-fake";
 *   dbFake.models.SeoWebVital.all.mockResolvedValue([]);
 *
 * Ele recusa o que o Prisma 8 recusaria ou faria errado em silêncio (campo
 * inexistente, filtro `undefined`, `Date` em coluna `@db.Date`, número em
 * coluna `Decimal`, escrita em massa sem `where`, `updateFirst`/`deleteFirst`
 * sem a chave primária, `increment` dentro de `upsert`). Não valida SQL: isso é
 * papel dos testes contra um PostgreSQL descartável.
 */

const TERMINALS = [
  "all",
  "first",
  "firstOrThrow",
  "aggregate",
  "create",
  "createAll",
  "createAndCount",
  "upsert",
  "updateFirst",
  "updateAll",
  "updateAndCount",
  "deleteFirst",
  "deleteAll",
  "deleteAndCount",
] as const;

type Terminal = (typeof TERMINALS)[number];
export type ModelName = keyof Database["orm"]["public"];
type Spies = Record<Terminal, Mock>;
type Condition = Record<string, unknown>;
type Call = { model: ModelName; terminal: Terminal; args: Condition; inTransaction: boolean };

type ContractModel = {
  fields: Record<string, { type: { codecId?: string } }>;
  relations: Record<string, { to: { model: string } }>;
  storage: { table: string };
};
const models = contract.domain.namespaces.public.models as unknown as Record<string, ContractModel>;
const tables = contract.storage.namespaces.public.entries.table as unknown as Record<string, { primaryKey?: { columns: string[] } }>;

function modelOf(name: string) {
  const model = models[name];
  if (!model) throw new Error(`Modelo inexistente no contrato: ${name}`);
  return model;
}

function isPlainObject(value: unknown): value is Condition {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/** Junta dois filtros em um objeto só quando isso não muda o significado. */
function mergeConditions(left: Condition, right: Condition): Condition {
  const result: Condition = { ...left };
  // Um fragmento SQL (`RAW` + `values`) é indivisível.
  if ("RAW" in left && "RAW" in right) return { ...result, AND: [...((left.AND as Condition[] | undefined) ?? []), right] };
  const conflicts: Condition[] = [];
  for (const [key, value] of Object.entries(right)) {
    const current = result[key];
    if (!(key in result)) result[key] = value;
    else if (isPlainObject(current) && isPlainObject(value) && Object.keys(value).every(operator => !(operator in current)))
      result[key] = { ...current, ...value };
    else if (key === "AND") result[key] = [...(current as Condition[]), ...(value as Condition[])];
    else conflicts.push({ [key]: value });
  }
  if (conflicts.length) result.AND = [...((result.AND as Condition[] | undefined) ?? []), ...conflicts];
  return result;
}

function checkValue(model: string, field: string, value: unknown, context: string) {
  if (value === undefined) throw new Error(`ORM.ARGUMENT_INVALID: ${context} de ${model}.${field} é undefined`);
  const codec = modelOf(model).fields[field]?.type.codecId;
  const values = Array.isArray(value) && codec ? value : [value];
  for (const item of values) {
    if (codec === "pg/date-string@1" && item instanceof Date) throw new Error(`${model}.${field} é @db.Date: passe toDateOnly(data), não um Date`);
    if (codec?.startsWith("pg/numeric") && item !== null && !BigNumber.isBigNumber(item))
      throw new Error(`${model}.${field} é Decimal: passe toDbDecimal(valor)`);
  }
}

/** Coluna vira `{ column }` e `param(valor)` vira o próprio valor. */
function rawValue(value: unknown) {
  const node = value as { kind?: string; value?: unknown; column?: string } | null;
  if (node?.kind === "param-ref") return node.value;
  return node?.column ? { column: node.column } : value;
}

function rawFragment(strings: TemplateStringsArray, ...values: unknown[]) {
  const node = {
    RAW: strings.join("?").replace(/\s+/g, " ").trim(),
    values: values.map(rawValue),
  };
  // Ordenar pela coluna em SQL direto grava `{ coluna: "desc" }`, como `row.coluna.desc()`.
  const order = (direction: "asc" | "desc") => () => {
    const column = node.RAW === "?" ? (node.values[0] as { column?: string }).column : undefined;
    return column ? { [column]: direction } : { ...node, sort: direction };
  };
  // Não enumeráveis: assim o fragmento usado como filtro continua sendo só `RAW` e `values`.
  const sortableNode = () => Object.defineProperties({ ...node }, { asc: { value: order("asc") }, desc: { value: order("desc") } });
  return { ...node, returns: sortableNode };
}

const fns = { raw: rawFragment };

/** Acesso a campos dentro dos callbacks de `where`, `orderBy` e `update`. */
function fieldProxy(model: string): unknown {
  const definition = modelOf(model);
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== "string") return undefined;
        const relation = definition.relations[key];
        if (relation) return relationFilter(key, relation.to.model);
        if (!definition.fields[key]) throw new Error(`Campo inexistente: ${model}.${key}`);
        return columnExpression(model, key);
      },
    },
  );
}

/** Como no cliente real, colunas booleanas não têm `asc()` nem `desc()`. */
function columnExpression(model: string, field: string) {
  const sortable = modelOf(model).fields[field]?.type.codecId !== "pg/bool@1";
  const compare = (operator: string) => (value: unknown) => {
    checkValue(model, field, value, operator);
    return { [field]: { [operator]: value } };
  };
  return {
    column: field,
    toString: () => field,
    eq: (value: unknown) => {
      checkValue(model, field, value, "eq");
      return { [field]: value };
    },
    neq: compare("not"),
    in: compare("in"),
    notIn: compare("notIn"),
    gt: compare("gt"),
    gte: compare("gte"),
    lt: compare("lt"),
    lte: compare("lte"),
    like: compare("like"),
    ilike: compare("ilike"),
    isNull: () => ({ [field]: null }),
    isNotNull: () => ({ [field]: { not: null } }),
    ...(sortable
      ? {
          asc: (options?: { nulls?: string }) => ({ [field]: options ? { sort: "asc", ...options } : "asc" }),
          desc: (options?: { nulls?: string }) => ({ [field]: options ? { sort: "desc", ...options } : "desc" }),
        }
      : {}),
  };
}

function relationFilter(name: string, target: string) {
  const filter = (operator: string) => (input?: unknown) => ({ [name]: { [operator]: input === undefined ? {} : conditionFrom(target, input) } });
  const operators = {
    some: filter("some"),
    none: filter("none"),
    every: filter("every"),
    // `orderBy` por relação: `row.rel.count().desc()`.
    count: () => ({ desc: () => ({ [name]: { _count: "desc" } }), asc: () => ({ [name]: { _count: "asc" } }) }),
  };
  return new Proxy(operators as Record<string, unknown>, {
    get(known, key) {
      if (typeof key !== "string") return undefined;
      if (key in known) return known[key];
      // `orderBy` por campo da relação: `row.rel.campo.asc()`.
      const definition = modelOf(target).fields[key];
      if (!definition) throw new Error(`Campo inexistente: ${target}.${key}`);
      if (definition.type.codecId === "pg/bool@1") return {};
      const direction = (value: "asc" | "desc") => () => ({ [name]: { [key]: value } });
      return { asc: direction("asc"), desc: direction("desc") };
    },
  });
}

function conditionFrom(model: string, input: unknown): Condition {
  if (typeof input === "function") {
    const result = (input as (row: unknown, helpers: unknown) => unknown)(fieldProxy(model), { fns });
    return result as Condition;
  }
  const condition: Condition = {};
  for (const [field, value] of Object.entries(input as Condition)) {
    if (!modelOf(model).fields[field]) throw new Error(`Campo inexistente: ${model}.${field}`);
    checkValue(model, field, value, "filtro");
    condition[field] = value;
  }
  return condition;
}

export const and = (...conditions: unknown[]) => (conditions as Condition[]).reduce(mergeConditions, {});
export const or = (...conditions: unknown[]) => ({ OR: conditions });
export const not = (condition: unknown) => ({ NOT: condition });
export const all = () => ({});

/** Dados de escrita: aplica as mutações aninhadas e confere os tipos das colunas. */
function dataFrom(model: string, input: unknown): Condition {
  if (typeof input === "function") {
    return (input as (row: unknown, helpers: unknown) => Condition)(fieldProxy(model), { fns });
  }
  const definition = modelOf(model);
  const data: Condition = {};
  for (const [field, value] of Object.entries(input as Condition)) {
    const relation = definition.relations[field];
    if (relation && typeof value === "function") {
      data[field] = (value as (mutator: unknown) => unknown)({
        create: (rows: unknown) => ({ create: Array.isArray(rows) ? rows.map(row => dataFrom(relation.to.model, row)) : dataFrom(relation.to.model, rows) }),
        connect: (target: unknown) => ({ connect: target }),
      });
      continue;
    }
    if (!definition.fields[field]) throw new Error(`Campo inexistente: ${model}.${field}`);
    if (value === undefined) continue;
    if (value !== null) checkValue(model, field, value, "valor");
    data[field] = value;
  }
  return data;
}

type State = {
  where?: Condition;
  select?: Condition;
  include?: Condition;
  orderBy?: Condition[];
  take?: number;
  skip?: number;
  cursor?: unknown;
  distinct?: string[];
  forUpdate?: boolean;
};

function canonical(state: State): Condition {
  const { select, include, orderBy, ...rest } = state;
  return {
    ...rest,
    ...(select ? { select: { ...select, ...include } } : include ? { include } : {}),
    ...(orderBy ? { orderBy: orderBy.length === 1 ? orderBy[0] : orderBy } : {}),
  };
}

function aggregateSpec(builder: (aggregate: unknown) => Condition) {
  const operation = (name: string) => (field?: string) => (field === undefined ? name : { [name]: field });
  return builder(Object.fromEntries(["count", "sum", "sumBigInt", "avg", "min", "max"].map(name => [name, operation(name)])));
}

type Executor = (terminal: Terminal, args: Condition) => unknown;
type Terminals = { first(): unknown; firstOrThrow(): unknown };

function chain(model: string, state: State, run: Executor, refinement = false): Record<string, unknown> {
  const next = (patch: Partial<State>) => chain(model, { ...state, ...patch }, run, refinement);
  const where = (input: unknown) => next({ where: mergeConditions(state.where ?? {}, conditionFrom(model, input)) });
  const requireWhere = (terminal: Terminal) => {
    if (!state.where) throw new Error(`${model}.${terminal} exige .where(); para todas as linhas use .where(all())`);
  };
  const requirePrimaryKey = (terminal: Terminal) => {
    requireWhere(terminal);
    const columns = tables[modelOf(model).storage.table]?.primaryKey?.columns ?? [];
    const guarded = columns.every(column => column in (state.where as Condition) && !isPlainObject((state.where as Condition)[column]));
    if (!guarded)
      throw new Error(
        `${model}.${terminal} sem a chave primária não é atômico no Prisma 8: use ${terminal === "deleteFirst" ? "deleteAll/deleteAndCount" : "updateAll/updateAndCount"}`,
      );
  };

  const terminals: Record<string, unknown> = {
    all: () => run("all", canonical(state)),
    first: (input?: unknown) => (input === undefined ? run("first", canonical(state)) : (where(input) as unknown as Terminals).first()),
    firstOrThrow: (input?: unknown) => (input === undefined ? run("firstOrThrow", canonical(state)) : (where(input) as unknown as Terminals).firstOrThrow()),
    aggregate: (builder: (aggregate: unknown) => Condition) => run("aggregate", { ...canonical(state), aggregate: aggregateSpec(builder) }),
    create: (data: unknown) => run("create", { ...canonical(state), data: dataFrom(model, data) }),
    createAll: (rows: unknown[], options?: { onConflict?: string }) =>
      run("createAll", {
        ...canonical(state),
        data: rows.map(row => dataFrom(model, row)),
        ...(options?.onConflict === "skip" ? { skipDuplicates: true } : {}),
      }),
    createAndCount: (rows: unknown[], options?: { onConflict?: string }) =>
      run("createAndCount", { data: rows.map(row => dataFrom(model, row)), ...(options?.onConflict === "skip" ? { skipDuplicates: true } : {}) }),
    upsert: ({ create, update, conflictOn }: { create: unknown; update: unknown; conflictOn?: unknown }) => {
      if (typeof update === "function") throw new Error("upsert não aceita callback em `update` (é ignorado em silêncio); use SQL direto");
      return run("upsert", { ...canonical(state), create: dataFrom(model, create), update: dataFrom(model, update), conflictOn });
    },
    updateFirst: (data: unknown) => {
      requirePrimaryKey("updateFirst");
      return run("updateFirst", { ...canonical(state), data: dataFrom(model, data) });
    },
    updateAll: (data: unknown) => {
      requireWhere("updateAll");
      return run("updateAll", { ...canonical(state), data: dataFrom(model, data) });
    },
    updateAndCount: (data: unknown) => {
      requireWhere("updateAndCount");
      const changes = dataFrom(model, data);
      if (!Object.keys(changes).length)
        throw new Error(`${model}.updateAndCount sem nenhum campo não grava e devolve 0 no Prisma 8; o Prisma 7 devolvia a contagem das linhas`);
      return run("updateAndCount", { ...canonical(state), data: changes });
    },
    deleteFirst: () => {
      requirePrimaryKey("deleteFirst");
      return run("deleteFirst", canonical(state));
    },
    deleteAll: () => {
      requireWhere("deleteAll");
      return run("deleteAll", canonical(state));
    },
    deleteAndCount: () => {
      requireWhere("deleteAndCount");
      return run("deleteAndCount", canonical(state));
    },
  };

  return {
    ...terminals,
    state: () => canonical(state),
    where,
    select: (...fields: string[]) => {
      for (const field of fields) if (!modelOf(model).fields[field]) throw new Error(`Campo inexistente: ${model}.${field}`);
      // Como no Prisma 8, um segundo `select` substitui o primeiro; os `include` permanecem.
      return next({ select: Object.fromEntries(fields.map(field => [field, true])) });
    },
    include: (name: string, refine?: (related: Record<string, unknown>) => unknown) => {
      const relation = modelOf(model).relations[name];
      if (!relation) throw new Error(`Relação inexistente: ${model}.${name}`);
      const base = chain(relation.to.model, {}, run, true);
      const refined = (refine ? refine(base) : base) as { state?: () => Condition };
      const spec = typeof refined.state === "function" ? refined.state() : (refined as Condition);
      return next({ include: { ...state.include, [name]: Object.keys(spec).length ? spec : true } });
    },
    orderBy: (input: unknown) => {
      const entries = (Array.isArray(input) ? input : [input]).map(entry =>
        (entry as (row: unknown, helpers: unknown) => Condition)(fieldProxy(model), { fns }),
      );
      return next({ orderBy: [...(state.orderBy ?? []), ...entries] });
    },
    limit: (take: number) => next({ take }),
    offset: (skip: number) => next({ skip }),
    cursor: (cursor: unknown) => next({ cursor }),
    distinct: (...fields: string[]) => next({ distinct: fields }),
    distinctOn: (...fields: string[]) => next({ distinct: fields }),
    forUpdate: () => next({ forUpdate: true }),
    forShare: () => next({ forUpdate: true }),
    groupBy: (...by: string[]) => ({
      aggregate: (builder: (aggregate: unknown) => Condition) => run("aggregate", { ...canonical(state), by, aggregate: aggregateSpec(builder) }),
    }),
    ...(refinement
      ? {
          count: () => ({ _count: true }),
          combine: (branches: Record<string, { state?: () => Condition }>) =>
            Object.fromEntries(Object.entries(branches).map(([key, branch]) => [key, typeof branch.state === "function" ? branch.state() : branch])),
        }
      : {}),
  };
}

const DEFAULT_RESULTS: Record<Terminal, (args: Condition) => unknown> = {
  all: () => [],
  first: () => null,
  firstOrThrow: () => undefined,
  aggregate: () => ({}),
  create: args => args.data,
  createAll: args => args.data,
  createAndCount: args => (args.data as unknown[]).length,
  upsert: args => args.create,
  updateFirst: () => null,
  updateAll: () => [],
  updateAndCount: () => 0,
  deleteFirst: () => null,
  deleteAll: () => [],
  deleteAndCount: () => 0,
};

function createDbFake() {
  const spies = new Map<string, Spies>();
  const calls: Call[] = [];
  let depth = 0;

  const spiesFor = (model: string) => {
    modelOf(model);
    let entry = spies.get(model);
    if (!entry) {
      entry = Object.fromEntries(TERMINALS.map(terminal => [terminal, vi.fn(async (args: Condition) => DEFAULT_RESULTS[terminal](args))])) as Spies;
      spies.set(model, entry);
    }
    return entry;
  };
  const lazy = <Value>(create: (key: string) => Value) =>
    new Proxy({} as Record<string, Value>, { get: (_target, key) => (typeof key === "string" ? create(key) : undefined) });

  const publicModels = lazy(model =>
    chain(model, {}, (terminal, args) => {
      calls.push({ model: model as ModelName, terminal, args, inTransaction: depth > 0 });
      return spiesFor(model)[terminal](args);
    }),
  );

  /** Recebem `{ sql, values }`, com `?` no lugar de cada parâmetro. */
  const query = vi.fn(async (_statement: { sql: string; values: unknown[] }): Promise<unknown> => []);
  const execute = vi.fn(async (_statement: { sql: string; values: unknown[] }): Promise<unknown> => ({ affectedRows: 0 }));
  const statement = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const fragment = rawFragment(strings, ...values);
    const plan = { sql: fragment.RAW, values: fragment.values };
    return { returnsRow: () => ({ build: () => plan }), affectedCount: () => ({ build: () => plan }) };
  };

  const executor = { orm: { public: publicModels }, raw: { sql: statement }, query, execute };
  const transaction = vi.fn(async (run: (tx: unknown) => unknown, _options?: { isolationLevel?: string; timeout?: number }) => {
    depth += 1;
    try {
      return await run({ ...executor, transaction: (nested: (tx: unknown) => unknown) => transaction(nested) });
    } finally {
      depth -= 1;
    }
  });
  const close = vi.fn(async () => undefined);

  return {
    db: { ...executor, transaction, close },
    /** `dbFake.models.User.first.mockResolvedValue(...)` */
    models: lazy(model => spiesFor(model)) as unknown as Record<ModelName, Spies>,
    calls,
    query,
    execute,
    transaction,
    close,
    /** Esquece chamadas e resultados programados. As referências aos espiões continuam válidas. */
    reset() {
      calls.length = 0;
      for (const entry of spies.values()) for (const spy of Object.values(entry)) spy.mockReset();
      query.mockReset();
      execute.mockReset();
      transaction.mockReset();
    },
  };
}

export const dbFake = createDbFake();
export const db = dbFake.db;
export const DEFAULT_TRANSACTION_TIMEOUT_MS = 5_000;

let sequence = 0;
export function createId() {
  sequence += 1;
  return `cfake${String(sequence).padStart(20, "0")}`;
}

/** Erros como o Prisma 8 os lança, para simular falhas do banco. */
export function sqlError(sqlState: string, constraint?: string) {
  return Object.assign(new Error(`SQLSTATE ${sqlState}`), { name: "SqlQueryError", kind: "sql_query", sqlState, constraint });
}

export const uniqueViolation = (constraint?: string) => sqlError("23505", constraint);
export const foreignKeyViolation = (constraint?: string) => sqlError("23503", constraint);
export const writeConflict = () => sqlError("40001");
