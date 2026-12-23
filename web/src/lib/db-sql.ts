import type { Expression } from "@prisma/orm-family-sql/relational-core/expression";
import { param } from "@prisma/orm-postgres/runtime";

/**
 * Fragmentos de SQL para o que o ORM do Prisma 8 não expressa. Valores sempre
 * vão como parâmetros; só o nome do codec é literal.
 */

// `many` é lido em tempo de execução, mas a assinatura pública de `param` não o declara.
const TEXT_ARRAY_CODEC = { codecId: "pg/text@1", many: { elementNullable: false } } as const;

// Estrutural, para aceitar o `fns` de qualquer modelo e o do dublê de testes.
type RawFns = { raw: (strings: TemplateStringsArray, ...values: never[]) => { returns(codecId: "pg/bool@1"): unknown } };
/** O que o `where` do ORM aceita como condição. */
type Condition = Expression<{ codecId: "pg/bool@1"; nullable: boolean }>;

function pathLiteral(path: readonly string[]) {
  if (!path.length || path.some(key => !/^[A-Za-z0-9_-]+$/.test(key))) throw new RangeError("Caminho JSON inválido.");
  return `{${path.join(",")}}`;
}

/**
 * Equivalente de `{ path, equals }`:
 * `.where((row, { fns }) => jsonPathEquals(fns, row.input, ["a", "b"], valor))`
 */
export function jsonPathEquals(fns: RawFns, column: unknown, path: readonly string[], value: unknown) {
  return fns.raw`(${column as never} #> ${pathLiteral(path) as never}::text[] = ${JSON.stringify(value) as never}::jsonb)`.returns("pg/bool@1") as Condition;
}

/**
 * Equivalente de `{ path, array_contains }`: só casa quando o valor no caminho é
 * um array. Não envolva em `not(...)`: o `NOT` do Prisma 7 continuava exigindo um
 * array (não há uso negado no código hoje).
 */
export function jsonPathArrayContains(fns: RawFns, column: unknown, path: readonly string[], items: readonly unknown[]) {
  const target = pathLiteral(path) as never;
  const field = column as never;
  return fns.raw`(${field} #> ${target}::text[] @> ${JSON.stringify(items) as never}::jsonb AND jsonb_typeof(${field} #> ${target}::text[]) = 'array')`.returns(
    "pg/bool@1",
  ) as Condition;
}

/** Lista de textos em SQL direto: `"id" = ANY(${textArray(ids)}::text[])` (substitui `Prisma.join`). */
export function textArray(values: readonly string[]) {
  return param([...values], TEXT_ARRAY_CODEC);
}

/** `Date`, `null` e arrays não podem ser interpolados diretamente em SQL direto. */
export function timestampParam(value: Date) {
  return param(value, { codecId: "pg/timestamp-date@1" });
}
