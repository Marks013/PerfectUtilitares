import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { codigoJornadaAliases, formatCodigoJornada } from "./code-format";
import { normalizarHorarios } from "./horario-normalizer";
import type { CodigoImportParseResult } from "./importer";

export type CodigoImportPersistResult = CodigoImportParseResult & {
  importados: number;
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
): Promise<CodigoImportPersistResult> {
  // A repeated clock keeps the last line's code and needs only one write.
  const lastByClock = new Map<string, (typeof parsed.importaveis)[number]>();
  for (const row of parsed.importaveis) lastByClock.set(row.horariosNormalizado, row);
  const rows = [...lastByClock.values()].sort((left, right) =>
    left.horariosNormalizado.localeCompare(right.horariosNormalizado)
  );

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

      return {
        ...parsed,
        importados: parsed.importaveis.length,
      };
    },
    {
      maxWait: 10_000,
      timeout: 120_000,
    },
  );
}
