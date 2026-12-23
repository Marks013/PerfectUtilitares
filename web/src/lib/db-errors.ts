/**
 * Classificação de erros de banco. O Prisma 8 não tem códigos P-xxxx: os erros
 * trazem o SQLSTATE do PostgreSQL ou um código `RUNTIME.*`/`ORM.*`, e podem vir
 * embrulhados (falha no COMMIT ou no ROLLBACK), por isso a cadeia de `cause` é
 * percorrida.
 *
 * Os códigos do Prisma 7 são reconhecidos enquanto os dois clientes convivem:
 * assim um `catch` já convertido continua valendo para uma função que ainda não
 * foi. Remover junto com o `@prisma/client`.
 */

type ErrorLike = {
  cause?: unknown;
  code?: unknown;
  constraint?: unknown;
  kind?: unknown;
  message?: unknown;
  meta?: { code?: unknown; target?: unknown };
  severity?: unknown;
  sqlState?: unknown;
};

const SQLSTATE = /^[0-9A-Z]{5}$/;

function errorChain(error: unknown) {
  const chain: ErrorLike[] = [];
  for (let current = error; typeof current === "object" && current !== null && chain.length < 8; current = (current as ErrorLike).cause) {
    chain.push(current as ErrorLike);
  }
  return chain;
}

function sqlStateOf(error: ErrorLike) {
  if (typeof error.sqlState === "string") return error.sqlState;
  // Erro do `pg` sem normalização; `severity` separa de códigos do Node como EPIPE.
  if (typeof error.severity === "string" && typeof error.code === "string" && SQLSTATE.test(error.code)) return error.code;
  // Consulta SQL direta no Prisma 7.
  if (error.code === "P2010" && typeof error.meta?.code === "string") return error.meta.code;
  return undefined;
}

function hasCode(error: unknown, ...codes: string[]) {
  return errorChain(error).some(item => typeof item.code === "string" && codes.includes(item.code));
}

function hasSqlState(error: unknown, ...states: string[]) {
  return errorChain(error).some(item => {
    const state = sqlStateOf(item);
    return state !== undefined && states.includes(state);
  });
}

/** Nome da restrição ou índice violado (substitui `meta.target`, que era a lista de campos). */
export function violatedConstraint(error: unknown) {
  for (const item of errorChain(error)) {
    if (typeof item.constraint === "string") return item.constraint;
  }
  return undefined;
}

/** Violação de unicidade. Com `constraint`, só quando for uma das informadas. */
export function isUniqueViolation(error: unknown, ...constraints: string[]) {
  if (!hasSqlState(error, "23505") && !hasCode(error, "P2002")) return false;
  if (!constraints.length) return true;
  const constraint = violatedConstraint(error);
  return constraint !== undefined && constraints.includes(constraint);
}

export function isForeignKeyViolation(error: unknown) {
  return hasSqlState(error, "23503") || hasCode(error, "P2003");
}

/** Conflito de serialização ou impasse: a transação inteira pode ser repetida. */
export function isWriteConflict(error: unknown) {
  return hasSqlState(error, "40001", "40P01") || hasCode(error, "P2034");
}

/** `NOWAIT` ou `lock_timeout` sem conseguir o bloqueio. */
export function isLockUnavailable(error: unknown) {
  return hasSqlState(error, "55P03");
}

export function isTransactionTimeout(error: unknown) {
  return hasCode(error, "RUNTIME.TRANSACTION_TIMEOUT", "P2028");
}

/** Pool sem conexão livre dentro do prazo (antes `maxWait`/P2024). */
export function isConnectionTimeout(error: unknown) {
  return hasCode(error, "P2024") || errorChain(error).some(item => item.kind === "sql_connection" && /timeout/i.test(String(item.message)));
}

export class RecordNotFoundError extends Error {
  readonly code = "DB.RECORD_NOT_FOUND";

  constructor(message = "Registro não encontrado.") {
    super(message);
    this.name = "RecordNotFoundError";
  }
}

/** Registro exigido por uma escrita ou leitura não existe (antes P2025). */
export function isRecordNotFound(error: unknown) {
  return hasCode(error, "DB.RECORD_NOT_FOUND", "RUNTIME.NO_ROWS", "ORM.RELATION_ROW_MISSING", "P2025");
}

/**
 * `updateFirst`/`deleteFirst` devolvem `null` quando nada casa, sem erro. Onde o
 * Prisma 7 lançava P2025, envolva o resultado com esta função.
 */
export function requireRecord<Row>(row: Row | null | undefined, message?: string): Row {
  if (row === null || row === undefined) throw new RecordNotFoundError(message);
  return row;
}
