import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { codigoJornadaAliases, formatCodigoJornada } from "./code-format";
import { normalizarHorarios } from "./horario-normalizer";
import type { CodigoImportParseResult } from "./importer";

export type CodigoImportPersistResult = CodigoImportParseResult & {
  importados: number;
  repetidos: number;
  conflitantes: number;
};

const IMPORT_BATCH_SIZE = 50;
const CODE_PAGE_SIZE = 50;

export async function listCodigoJornadaPage(prisma: PrismaClient, page = 1, query = "") {
  // In PostgreSQL, LIKE treats percent and underscore as wildcards.
  const literal = (text: string) => text.replace(/[\\%_]/g, "\\$&");
  const aliases = /^0\d{3}$/.test(query) ? codigoJornadaAliases(query) : [];
  const where: Prisma.CodigoJornadaWhereInput = query
    ? {
      OR: [
        { codigo: { contains: literal(query), mode: "insensitive" } },
        ...(aliases.length ? [{ codigo: { in: aliases } }] : []),
        { horariosNormalizado: { contains: literal(normalizarHorarios(query)) } },
      ],
    }
    : {};
  const total = await prisma.codigoJornada.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / CODE_PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const codigos = await prisma.codigoJornada.findMany({
    where,
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    select: { id: true, codigo: true, horariosOriginal: true, horariosNormalizado: true, origem: true },
    skip: (currentPage - 1) * CODE_PAGE_SIZE,
    take: CODE_PAGE_SIZE,
  });
  return { codigos: codigos.map(row => ({ ...row, codigo: formatCodigoJornada(row.codigo) })), page: currentPage, pageCount, total };
}

export async function persistCodigoImport(
  prisma: PrismaClient,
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
    const conflict = others.find((row) => formatCodigoJornada(row.codigo) !== code);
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
  const rows = accepted.sort((left, right) =>
    left.horariosNormalizado.localeCompare(right.horariosNormalizado)
  );

  const result = {
    ...parsed,
    importaveis: rows,
    erros: errors.sort((left, right) => left.linha - right.linha),
    importados: rows.length,
    repetidos,
    conflitantes,
  };
  if (!rows.length) return result;
  return prisma.$transaction(
    async (transaction) => {
      for (let offset = 0; offset < rows.length; offset += IMPORT_BATCH_SIZE) {
        const batch = rows.slice(offset, offset + IMPORT_BATCH_SIZE);
        await Promise.all(
          batch.map((row) =>
            transaction.codigoJornada.upsert({
              where: {
                horariosNormalizado: row.horariosNormalizado,
              },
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
            }),
          ),
        );
      }

      await transaction.auditLog.create({
        data: {
          userId: actorUserId,
          action: "IMPORT",
          entity: "CodigoJornada",
          metadata: {
            importados: result.importados,
            repetidos,
            conflitantes,
            erros: result.erros.length,
            codigos: rows.map((row) => row.codigo),
          },
        },
      });

      return result;
    },
    {
      maxWait: 10_000,
      timeout: 120_000,
    },
  );
}
