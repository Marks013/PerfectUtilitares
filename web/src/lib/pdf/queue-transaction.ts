import type { Db } from "pg-boss";
import type { Transaction } from "@/lib/db";

/**
 * Faz o pg-boss gravar a entrega dentro da transação do Prisma 8 (o `fromPrisma`
 * dele só conhece a API do Prisma 7). Serve ao `send`, a única operação usada
 * aqui: um comando, parâmetros `$n` de texto e a coluna `id` de volta.
 */
export function fromTransaction(tx: Transaction): Db {
  return {
    async executeSql(text, values = []) {
      // Nas posições pares fica o SQL; nas ímpares, o número do parâmetro.
      const parts = text.split(/\$(\d+)/);
      const sql = parts.filter((_, index) => index % 2 === 0);
      const params = parts.filter((_, index) => index % 2 === 1).map(position => values[Number(position) - 1] as string);
      const statement = tx.raw
        .sql(sql as unknown as TemplateStringsArray, ...params)
        .returnsRow({ id: "pg/text@1" })
        .build();
      return { rows: await tx.query(statement) };
    },
  };
}
