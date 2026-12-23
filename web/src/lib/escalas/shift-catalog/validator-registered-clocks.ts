import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { EscalaError } from "../errors";
import { FORTY_HOUR_DAY_MINUTES } from "../reduced-clock";
import type { TurnoCatalogEntryDto, TurnoClockMarks } from "./contracts";
import { isValidatorIntegrationCode, markingKey, readTurnoClockMarks, turnoClockWorkMinutes } from "./domain";
import { requirePayrollReferenceCutoverComplete } from "./payroll-reference-cutover";

type ValidatorClock = { code?: number; validatorCodeText?: string; conflict?: true };
type Database = Pick<Prisma.TransactionClient, "escalaPayrollShiftReference">;
const columns = { code: true, markings: true, linkOnly: true } as const;

/** "fromValidator" is a wire compatibility marker for pre-existing payroll codes. */
function definition(row: { code: number; markings: string; linkOnly: boolean }): TurnoCatalogEntryDto {
  const markings = readTurnoClockMarks(row.markings);
  if (!markings || !isValidatorIntegrationCode(row.code)) {
    throw new EscalaError(500, "TURNO_PAYROLL_REFERENCE_INVALID", "Um código da folha não pôde ser lido na base de Escalas.");
  }
  const code = String(row.code);
  return {
    code: row.code,
    name: row.markings,
    markings,
    fromValidator: true,
    ...(row.linkOnly ? { payrollLinkOnly: true } : {}),
    ...(code.length < 4 ? { validatorCodeText: code.padStart(4, "0") } : {}),
  };
}

export async function getValidatorTurnoClock(code: number, db: Database = prisma): Promise<TurnoCatalogEntryDto | null> {
  if (!isValidatorIntegrationCode(code)) return null;
  requirePayrollReferenceCutoverComplete();
  const row = await db.escalaPayrollShiftReference.findUnique({ where: { code }, select: columns });
  return row ? definition(row) : null;
}

export async function listValidatorTurnoClocks(duration: number, db: Database = prisma): Promise<TurnoCatalogEntryDto[]> {
  if (!Number.isInteger(duration) || duration < 1 || (duration > 360 && duration !== FORTY_HOUR_DAY_MINUTES)) return [];
  requirePayrollReferenceCutoverComplete();
  const rows = await db.escalaPayrollShiftReference.findMany({ where: { linkOnly: false }, select: columns, orderBy: { code: "desc" } });
  return rows.map(definition).filter(entry => turnoClockWorkMinutes(entry.markings).reduce((sum, minutes) => sum + minutes, 0) === duration);
}

export async function registeredValidatorClocks(
  clocks: readonly TurnoClockMarks[],
  context: "OPTIONS" | "EXPORT" = "OPTIONS",
): Promise<Map<string, ValidatorClock>> {
  requirePayrollReferenceCutoverComplete();
  return readPayrollClocks(clocks, context);
}

/** Existing PDF/XLSX behavior: hide only registered reduced clocks. */
export async function registeredReducedClockKeys(clocks: readonly TurnoClockMarks[]): Promise<Set<string>> {
  return new Set((await readPayrollClocks(clocks, "REDUCED")).keys());
}

async function readPayrollClocks(clocks: readonly TurnoClockMarks[], context: "OPTIONS" | "EXPORT" | "REDUCED"): Promise<Map<string, ValidatorClock>> {
  const candidates = new Set<string>();
  for (const marks of clocks) {
    const [first, second] = turnoClockWorkMinutes(marks),
      total = first + second;
    if (total > 0 && (context === "EXPORT" || total <= 360 || (context === "OPTIONS" && (total === 440 || total === 480)))) candidates.add(marks.join(" "));
  }
  if (candidates.size === 0) return new Map();
  if (context === "REDUCED") requirePayrollReferenceCutoverComplete();
  const entries = await prisma.escalaPayrollShiftReference.findMany({ where: { markings: { in: [...candidates] } }, select: columns });
  return new Map(
    entries.map(row => {
      const entry = definition(row);
      return [
        markingKey(entry.markings),
        context === "REDUCED" ? {} : { code: entry.code, ...(entry.validatorCodeText ? { validatorCodeText: entry.validatorCodeText } : {}) },
      ];
    }),
  );
}
