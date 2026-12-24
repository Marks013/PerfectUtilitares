import { and, or, type DatabaseExecutor } from "@/lib/db";
import type { TurnoClockMarks } from "../shift-catalog/contracts";
import { clockMinutes, fitsTurnoWorkBlockLimit, isValidatorIntegrationCode, turnoClockMealIssue, turnoClockWorkMinutes } from "../shift-catalog/domain";
import { readImportedClockMarks } from "../shift-catalog/export-clock-integrity";
import { requirePayrollReferenceCutoverComplete } from "../shift-catalog/payroll-reference-cutover";
import type { EscalaEmployee } from "../types";

type JourneyCode = { markings: string; code: string | null; source: "PAYROLL" | "ESCALAS" | null; canCreate?: true };
const queryBatch = 250;

function duration(marks: TurnoClockMarks) {
  const [first, second] = turnoClockWorkMinutes(marks);
  return first + second;
}

function catalogGeometry(marks: TurnoClockMarks) {
  // readImportedClockMarks has already verified all four values.
  const [firstIn, firstOut, secondIn, secondOut] = marks.map(mark => clockMinutes(mark) as number);
  return { firstIn, firstOut, secondIn, secondOut };
}

/** The persisted FPRE136 markings are the join key; the report's textual code is not a catalog identity. */
export async function reviewFpre136JourneyCodes(
  employees: readonly Pick<EscalaEmployee, "sourceSchedule">[],
  executor: DatabaseExecutor,
): Promise<JourneyCode[]> {
  const references = new Map<string, TurnoClockMarks | null>();
  for (const { sourceSchedule } of employees) {
    if (sourceSchedule?.report !== "FPRE136") continue;
    for (const clock of [sourceSchedule.weekday, sourceSchedule.saturday]) {
      const raw = clock
        .trim()
        .replace(/\s*[-/]\s*/g, " ")
        .replace(/\s+/g, " ");
      if (!raw || raw === "00:00 00:00 00:00 00:00") continue;
      const marks = readImportedClockMarks(clock);
      references.set(marks?.join(" ") ?? raw, marks);
    }
  }

  const entries = [...references].sort(([a], [b]) => a.localeCompare(b));
  const payroll = entries.flatMap(([key, marks]) => (marks ? [key] : []));
  const matches = new Map<string, JourneyCode>();
  if (payroll.length) requirePayrollReferenceCutoverComplete();
  for (let offset = 0; offset < payroll.length; offset += queryBatch) {
    const batch = payroll.slice(offset, offset + queryBatch);
    const rows = await executor.orm.public.EscalaPayrollShiftReference.where(reference => reference.markings.in(batch))
      .select("code", "markings")
      .all();
    for (const { code, markings } of rows)
      if (isValidatorIntegrationCode(code)) {
        matches.set(markings, { markings, code: String(code).padStart(4, "0"), source: "PAYROLL" });
      }
  }

  // New clocks belong to Escalas. Reuse any exact existing official code, never create a duplicate.
  const internal = entries.flatMap(([markings, marks]) => (marks && !matches.has(markings) ? [{ markings, geometry: catalogGeometry(marks) }] : []));
  const archived = new Set<string>();
  for (let offset = 0; offset < internal.length; offset += queryBatch) {
    const batch = internal.slice(offset, offset + queryBatch);
    const rows = await executor.orm.public.GlobalShiftCatalogEntry.where(entry =>
      and(
        entry.code.gte(1500),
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
      ),
    )
      .select("code", "firstIn", "firstOut", "secondIn", "secondOut", "archivedAt")
      .all();
    const codes = new Map(rows.map(row => [[row.firstIn, row.firstOut, row.secondIn, row.secondOut].join(), row]));
    for (const {
      markings,
      geometry: { firstIn, firstOut, secondIn, secondOut },
    } of batch) {
      const row = codes.get([firstIn, firstOut, secondIn, secondOut].join());
      if (row?.archivedAt) archived.add(markings);
      else if (row) matches.set(markings, { markings, code: String(row.code), source: "ESCALAS" });
    }
  }

  return entries.map(
    ([markings, marks]) =>
      matches.get(markings) ?? {
        markings,
        code: null,
        source: null,
        ...(marks && !archived.has(markings) && duration(marks) === 504 && fitsTurnoWorkBlockLimit(marks) && !turnoClockMealIssue(marks)
          ? { canCreate: true as const }
          : {}),
      },
  );
}

export function missingFpre136JourneyCodeMessage(markings: string): string {
  return `O horário ${markings} está sem código correspondente. Confira as marcações na origem e verifique o catálogo antes de tentar de novo.`;
}
