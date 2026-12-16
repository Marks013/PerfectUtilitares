import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { EscalaError } from "./errors";
import type { TurnoClockMarks } from "./shift-catalog/contracts";
import { clockMinutes } from "./shift-catalog/domain";

const batchSize = 125;
type WorkbookCatalogDatabase = Pick<Prisma.TransactionClient, "globalShiftCatalogEntry">;
type Geometry = { firstIn: number; firstOut: number; secondIn: number; secondOut: number };
const geometryKey = ({ firstIn, firstOut, secondIn, secondOut }: Geometry) => `${firstIn}|${firstOut}|${secondIn}|${secondOut}`;

/** Match the same exact geometry before preview and under the catalog lock when applying. */
export async function readWorkbookCatalog(clocks: ReadonlyMap<string, TurnoClockMarks>,
  db: WorkbookCatalogDatabase = prisma) {
  const catalog = new Map<string, { code: number; archived: boolean }>();
  const geometries = [...clocks].map(([key, markings]) => {
    const [firstIn, firstOut, secondIn, secondOut] = markings.map(clockMinutes);
    if (firstIn === null || firstOut === null || secondIn === null || secondOut === null) {
      throw new EscalaError(422, "ESCALA_WORKBOOK_CONTENT", "A planilha contém marcações de horário inválidas.");
    }
    return { key, geometry: { firstIn, firstOut, secondIn, secondOut } };
  });
  for (let index = 0; index < geometries.length; index += batchSize) {
    const batch = geometries.slice(index, index + batchSize);
    const requested = new Map(batch.map(({ key, geometry }) => [geometryKey(geometry), key]));
    const rows = await db.globalShiftCatalogEntry.findMany({
      where: { OR: batch.map(({ geometry }) => geometry) },
      select: { code: true, firstIn: true, firstOut: true, secondIn: true, secondOut: true, archivedAt: true },
    });
    for (const row of rows) {
      const key = requested.get(geometryKey(row));
      if (key !== undefined) catalog.set(key, { code: row.code, archived: Boolean(row.archivedAt) });
    }
  }
  return catalog;
}
