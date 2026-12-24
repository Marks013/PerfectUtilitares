import { BigNumber } from "@prisma/orm-postgres/runtime";
import Decimal from "decimal.js";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Colunas `@db.Date` são `YYYY-MM-DD` no Prisma 8. Passar um `Date` grava o dia
 * no fuso local do processo; use esta função, que grava o dia UTC como o
 * Prisma 7 gravava.
 */
export function toDateOnly(value: Date) {
  const text = value.toISOString().slice(0, 10);
  if (!DATE_ONLY.test(text)) throw new RangeError("Data fora do intervalo aceito pelo banco.");
  return text;
}

/** Meia-noite UTC do dia, o mesmo `Date` que o Prisma 7 devolvia para `@db.Date`. */
export function fromDateOnly(value: string) {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!DATE_ONLY.test(value) || Number.isNaN(date.getTime())) throw new RangeError("Data inválida recebida do banco.");
  return date;
}

export function toNullableDateOnly(value: Date | null | undefined) {
  return value ? toDateOnly(value) : null;
}

export function fromNullableDateOnly(value: string | null | undefined) {
  return value ? fromDateOnly(value) : null;
}

/** Escritas em colunas `Decimal` só aceitam `BigNumber`. */
export function toDbDecimal(value: string | number | { toString(): string }) {
  const text = String(value).trim();
  // `decimal.js` aceita a mesma notação e não lança erro próprio para valores não finitos.
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) throw new RangeError("Valor decimal inválido.");
  return new BigNumber(text);
}

/** As contas de dinheiro continuam em `decimal.js`, como com `Prisma.Decimal`. */
export function fromDbDecimal(value: { toString(): string }) {
  return new Decimal(String(value));
}

/** Lista omitida é gravada como NULL; o Prisma 7 a lia como `[]`. */
export function fromDbList<Item>(value: readonly (Item | null)[] | null | undefined): Item[] {
  return (value ?? []).filter((item): item is Item => item !== null);
}

/**
 * O Prisma 8 não divide `createAndCount` nem `in` grandes, e o protocolo aceita
 * no máximo 65.535 parâmetros por consulta. Execute os lotes na mesma transação.
 */
const DEFAULT_CHUNK_SIZE = 2_000;

export function chunk<Item>(items: readonly Item[], size = DEFAULT_CHUNK_SIZE) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError("Tamanho de lote inválido.");
  const batches: Item[][] = [];
  for (let index = 0; index < items.length; index += size) batches.push(items.slice(index, index + size));
  return batches;
}
