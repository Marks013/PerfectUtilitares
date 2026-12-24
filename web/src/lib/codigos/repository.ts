import { all, type Database, type DatabaseExecutor, or } from "@/lib/db";
import { codigoJornadaAliases, formatCodigoJornada } from "./code-format";
import { normalizarHorarios } from "./horario-normalizer";
import type { CodigoImportParseResult } from "./importer";

export type CodigoImportPersistResult = CodigoImportParseResult & {
  importados: number;
  repetidos: number;
  conflitantes: number;
};

const CODE_PAGE_SIZE = 50;

export async function listCodigoJornadaPage(executor: DatabaseExecutor, page = 1, query = "") {
  // In PostgreSQL, LIKE treats percent and underscore as wildcards.
  const literal = (text: string) => text.replace(/[\\%_]/g, "\\$&");
  const aliases = /^0\d{3}$/.test(query) ? codigoJornadaAliases(query) : [];
  const table = executor.orm.public.CodigoJornada;
  const matching = query
    ? table.where(row =>
        or(
          row.codigo.ilike(`%${literal(query)}%`),
          ...(aliases.length ? [row.codigo.in(aliases)] : []),
          row.horariosNormalizado.like(`%${literal(normalizarHorarios(query))}%`),
        ),
      )
    : table.where(all());
  const { n: total } = await matching.aggregate(aggregate => ({ n: aggregate.count() }));
  const pageCount = Math.max(1, Math.ceil(total / CODE_PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const codigos = await matching
    .select("id", "codigo", "horariosOriginal", "horariosNormalizado", "origem")
    .orderBy([row => row.updatedAt.desc(), row => row.id.desc()])
    .offset((currentPage - 1) * CODE_PAGE_SIZE)
    .limit(CODE_PAGE_SIZE)
    .all();
  return { codigos: codigos.map(row => ({ ...row, codigo: formatCodigoJornada(row.codigo) })), page: currentPage, pageCount, total };
}

export async function persistCodigoImport(
  database: Pick<Database, "transaction">,
  parsed: CodigoImportParseResult,
  actorUserId: string,
): Promise<CodigoImportPersistResult> {
  const byClock = new Map<string, typeof parsed.importaveis>();
  for (const row of parsed.importaveis) {
    const group = byClock.get(row.horariosNormalizado);
    if (group) group.push(row);
    else byClock.set(row.horariosNormalizado, [row]);
  }
  const accepted: typeof parsed.importaveis = [];
  const errors = [...parsed.erros];
  let repetidos = 0;
  let conflitantes = 0;
  for (const [first, ...others] of byClock.values()) {
    const code = formatCodigoJornada(first.codigo);
    const conflict = others.find(row => formatCodigoJornada(row.codigo) !== code);
    if (!conflict) {
      accepted.push(first);
      repetidos += others.length;
      continue;
    }
    for (const row of [first, ...others]) {
      const other = formatCodigoJornada(row.codigo) === code ? conflict : first;
      errors.push({
        linha: row.linha,
        mensagem: `O código ${row.codigo} diverge do código ${other.codigo} da linha ${other.linha} para o mesmo horário. Confirme o código correto antes de reenviar.`,
      });
      conflitantes += 1;
    }
  }
  const rows = accepted.sort((left, right) => left.horariosNormalizado.localeCompare(right.horariosNormalizado));

  const result = {
    ...parsed,
    importaveis: rows,
    erros: errors.sort((left, right) => left.linha - right.linha),
    importados: rows.length,
    repetidos,
    conflitantes,
  };
  if (!rows.length) return result;
  return database.transaction(
    async tx => {
      // Uma de cada vez e em ordem de horário: importações concorrentes bloqueiam as linhas na mesma sequência.
      for (const row of rows) {
        await tx.orm.public.CodigoJornada.upsert({
          create: {
            codigo: row.codigo,
            horariosOriginal: row.horariosOriginal,
            horariosNormalizado: row.horariosNormalizado,
            origem: row.origem,
            linha: row.linha,
          },
          update: {
            codigo: row.codigo,
            horariosOriginal: row.horariosOriginal,
            origem: row.origem,
            linha: row.linha,
          },
          conflictOn: ["horariosNormalizado"],
        });
      }

      await tx.orm.public.AuditLog.create({
        userId: actorUserId,
        action: "IMPORT",
        entity: "CodigoJornada",
        metadata: {
          importados: result.importados,
          repetidos,
          conflitantes,
          erros: result.erros.length,
          codigos: rows.map(row => row.codigo),
        },
      });

      return result;
    },
    { timeout: 120_000 },
  );
}
