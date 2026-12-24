import type { EscalaInput } from "../types";
import type { CoverageSectorAnalysis } from "../staffing/coverage-analysis";
import type { CoverageReport } from "../reports/coverage-report-contracts";
import { coverageObservation, coverageReportRows } from "../reports/operational-report";
import { escalaDuration } from "../presentation/presentation";
import { dateCell, decimalCell, spreadsheetText, type SpreadsheetCell } from "./export-xlsx-writer";

const decimal = (value: number) => value.toLocaleString("pt-BR", { maximumFractionDigits: 2 });
const nominalRange = (minimum: number | null, maximum: number | null): SpreadsheetCell =>
  minimum === null || maximum === null ? "—" : minimum === maximum ? decimalCell(minimum) : `${decimal(minimum)}–${decimal(maximum)}`;

function nominalOrigin(nominal: CoverageSectorAnalysis["nominal"]): string {
  const labels: Record<string, string> = {
    FPRE136_INFERRED: "Cadastro importado",
    CONFIGURED_INDIVIDUAL: "Individual",
    HYPOTHETICAL: "Hipótese",
    REGISTERED: "Cadastro",
    INFERRED: "Inferida",
  };
  return (
    [
      ...nominal.sourceGroups.map(group => `${labels[group.origin] ?? group.origin}: ${decimal(group.weeklyHours)}h (${group.people})`),
      nominal.withoutReferencePeople ? `Sem origem: ${nominal.withoutReferencePeople}` : "",
    ]
      .filter(Boolean)
      .join("; ") || "Não informada"
  );
}

export function nominalReportText(row: CoverageSectorAnalysis, input: EscalaInput): string {
  const nominal = row.nominal,
    selected = nominal.scenarios.find(item => item.weeklyHours === input.defaultWeeklyHours);
  const hours = (value: number | null) => (value === null ? "não apurada" : `${decimal(value)}h`);
  const range = nominalRange(nominal.candidateWeeklyHoursMin, nominal.candidateWeeklyHoursMax);
  return (
    `Nominal semanal: ${hours(nominal.referenceCapacityHours)}; ${nominal.referencePeople} com origem. ${nominalOrigin(nominal)}. ` +
    nominal.scenarios.map(item => `${item.weeklyHours}h: ${hours(item.capacityHours)}`).join("; ") +
    `. Atual: ${spreadsheetText(range)} h/sem. ${selected?.lostHours === null || selected?.lostHours === undefined ? "" : `Diferença nominal: ${decimal(selected.lostHours)} h/sem. `}` +
    `WORK conhecido no período: ${escalaDuration(row.knownWorkPersonMinutes)}. Sem relógio: ${row.withoutClockPeople} pessoa(s).`
  );
}

export type CoverageReportRow = CoverageReport["rows"][number];

/** Targets and metrics come from F07. Do not create a coverage section for sectors with no target. */
export function coverageReport(report: CoverageReport | null, input: EscalaInput): CoverageReportRow[] {
  const dates = new Set(report?.context.dates ?? []);
  const targeted = new Set(input.demands.filter(demand => dates.has(demand.date)).map(demand => demand.sector));
  return coverageReportRows(report).filter(row => (row.requiredPersonMinutes ?? 0) > 0 || targeted.has(row.sector));
}

export function coverageReportCells(row: CoverageReportRow): SpreadsheetCell[] {
  const peak = row.peak;
  const ruler = row.requiredPersonMinutes === 0 ? "Sem referência" : row.ruler === "CONFIRMED" ? "Confirmada" : "Estimada";
  const duration = (minutes: number | null): SpreadsheetCell => (minutes === null ? "—" : { value: minutes / 1440, format: "duration" });
  return [
    row.sector || "Não informado",
    ruler + (row.status === "UNKNOWN" ? " · parcial" : ""),
    peak?.presentTimed ?? "—",
    peak?.required ?? (row.status === "NO_REFERENCE" ? 0 : "—"),
    peak?.missing ?? (row.status === "COVERED" ? 0 : "—"),
    peak ? dateCell(peak.date) : "—",
    peak ? `${escalaDuration(peak.start)}-${escalaDuration(peak.end)}` : "—",
    duration(peak?.durationMinutes ?? null),
    row.daysWithGap ?? "—",
    duration(row.deficitPersonMinutes),
    duration(row.minutesWithGap),
    coverageObservation(row).replace("Pausa:", "Intervalo:").replace("OFF:", "Folga:").replace("Sem relógio:", "Sem horário definido:"),
  ];
}
