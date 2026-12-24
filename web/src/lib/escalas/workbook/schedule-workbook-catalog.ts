import { and, db, or, type DatabaseExecutor } from "@/lib/db";
import { EscalaError } from "../errors";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { clockMinutes, isValidatorIntegrationCode } from "../shift-catalog/domain";
import { payrollReferenceCutoverPaused } from "../shift-catalog/payroll-reference-cutover";

const batchSize = 125;
type Geometry = { firstIn: number; firstOut: number; secondIn: number; secondOut: number };
const geometryKey = ({ firstIn, firstOut, secondIn, secondOut }: Geometry) => `${firstIn}|${firstOut}|${secondIn}|${secondOut}`;

/** Match the same exact geometry before preview and under the catalog lock when applying. */
export async function readWorkbookCatalog(clocks: ReadonlyMap<string, TurnoClockMarks>, executor: DatabaseExecutor = db) {
  const catalog = new Map<string, { code: number; archived: boolean }>();
  const geometries = [...clocks].map(([key, markings]) => {
    const [firstIn, firstOut, secondIn, secondOut] = markings.map(clockMinutes);
    if (firstIn === null || firstOut === null || secondIn === null || secondOut === null) {
      throw new EscalaError(422, "ESCALA_WORKBOOK_CONTENT", "A planilha contém marcações de horário inválidas.");
    }
    return { key, geometry: { firstIn, firstOut, secondIn, secondOut } };
  });
  // A clock that already has a payroll code (1-1499, e.g. 0001 08:00-12:00 / 14:00-18:00 or a 05:50 journey)
  // keeps that permanent code, even if a 1500+ entry with the same marks was registered before the payroll list.
  if (!payrollReferenceCutoverPaused()) {
    const entries = [...clocks];
    for (let index = 0; index < entries.length; index += batchSize) {
      const batch = entries.slice(index, index + batchSize);
      const requested = new Map(batch.map(([key, markings]) => [markings.join(" "), key]));
      const rows = await executor.orm.public.EscalaPayrollShiftReference.where(row => row.markings.in([...requested.keys()]))
        .select("code", "markings")
        .all();
      for (const row of rows) {
        const key = requested.get(row.markings);
        if (key !== undefined && isValidatorIntegrationCode(row.code)) catalog.set(key, { code: row.code, archived: false });
      }
    }
  }
  const unmatched = geometries.filter(({ key }) => !catalog.has(key));
  for (let index = 0; index < unmatched.length; index += batchSize) {
    const batch = unmatched.slice(index, index + batchSize);
    const requested = new Map(batch.map(({ key, geometry }) => [geometryKey(geometry), key]));
    const rows = await executor.orm.public.GlobalShiftCatalogEntry.where(entry =>
      or(
        ...batch.map(({ geometry }) =>
          and(
            entry.firstIn.eq(geometry.firstIn),
            entry.firstOut.eq(geometry.firstOut),
            entry.secondIn.eq(geometry.secondIn),
            entry.secondOut.eq(geometry.secondOut),
          ),
        ),
      ),
    )
      .select("code", "firstIn", "firstOut", "secondIn", "secondOut", "archivedAt")
      .all();
    for (const row of rows) {
      const key = requested.get(geometryKey(row));
      if (key !== undefined) catalog.set(key, { code: row.code, archived: Boolean(row.archivedAt) });
    }
  }
  return catalog;
}
