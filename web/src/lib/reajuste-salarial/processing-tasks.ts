import { prepareXlsxArchive } from "@/lib/spreadsheets/xlsx-security";
import { buildIntegratedAdvanceSummary } from "./advance-events";
import { consolidateSalaryAdvanceFiles } from "./consolidator";
import { generateEventAdjustmentPdf } from "./event-adjustment-pdf";
import { parseEventAdjustmentFiles } from "./event-adjustment-request";
import type { EventAdjustmentSettings, ParsedSalaryEventFile } from "./event-adjustment-types";
import { buildEventAdjustmentReport } from "./event-adjustments";
import { parseSalaryEventWorkbook } from "./event-parser";
import { parseFpre131Workbook } from "./fpre131-parser";
import { MAX_XLSX_ENTRY_UNCOMPRESSED_BYTES, MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES } from "./limits";
import { parseSalaryAdvanceWorkbook } from "./parser";
import { assertSamePayrollCompany } from "./payroll-company";
import type { parseSalaryAdvanceScopeSettings } from "./payroll-scope";
import { generateSalaryAdvancePdf } from "./pdf";
import { generateSalaryRevisionPdf } from "./salary-revision-pdf";
import { applySalaryRevisionRules, buildSalaryRevisionAnalysis } from "./salary-revision-rules";
import type { SalaryRevisionRule, SalaryRevisionScope } from "./salary-revision-types";
import type { Competency, SalaryAdvancePdfKind, SalaryAdvanceScope } from "./types";

// Cada tarefa informa a etapa em andamento para o monitoramento das rotas.
type SetStage = (stage: string) => void;
type UploadedWorkbook = { name: string; bytes: Buffer };
type MonthlyWorkbook = UploadedWorkbook & { competency: Competency };

/** Abre o XLSX dentro dos limites do módulo; a cópia entre threads entrega Uint8Array. */
function openWorkbook(bytes: Uint8Array) {
  return prepareXlsxArchive(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
    strict: true,
    maxEntryUncompressedBytes: MAX_XLSX_ENTRY_UNCOMPRESSED_BYTES,
    maxTotalUncompressedBytes: MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES,
  });
}

export async function salaryAdvancePdfTask(
  input: {
    files: MonthlyWorkbook[];
    scopeSettings: ReturnType<typeof parseSalaryAdvanceScopeSettings>;
    eventSettings: EventAdjustmentSettings | null | undefined;
    reportType: SalaryAdvancePdfKind;
  },
  setStage: SetStage = () => {},
) {
  const { scopeSettings, eventSettings, reportType } = input;
  setStage("parse");
  const parsedFiles = [];
  const eventFiles: ParsedSalaryEventFile[] = [];
  for (const { competency, name, bytes: uploaded } of input.files) {
    const bytes = openWorkbook(uploaded);
    parsedFiles.push(await parseSalaryAdvanceWorkbook(bytes, competency, name));
    if (eventSettings) eventFiles.push(await parseSalaryEventWorkbook(bytes, competency, name));
  }

  setStage("consolidate");
  assertSamePayrollCompany(parsedFiles);
  const report = consolidateSalaryAdvanceFiles(
    parsedFiles,
    scopeSettings.percentageBasisPoints,
    new Date(),
    scopeSettings.packerPercentageTenThousandths,
    scopeSettings,
  );
  const eventReport = eventSettings
    ? buildEventAdjustmentReport(eventFiles, eventSettings, report.generatedAt, scopeSettings.salaryScope, scopeSettings.excludeAbsentLatest)
    : undefined;
  if (eventReport?.issueCount) return { status: "events-pending" as const };
  if (eventReport) buildIntegratedAdvanceSummary(report, eventReport);
  setStage("render");
  return { status: "ok" as const, pdf: await generateSalaryAdvancePdf(report, eventReport, reportType) };
}

export async function salaryRevisionAnalysisTask(input: UploadedWorkbook & { fileHash: string }, setStage: SetStage = () => {}): Promise<Uint8Array> {
  setStage("security");
  const bytes = openWorkbook(input.bytes);
  setStage("parse");
  const parsed = await parseFpre131Workbook(bytes, input.name);
  const analysis = buildSalaryRevisionAnalysis(parsed, input.fileHash);
  return Buffer.from(JSON.stringify({ analysis }));
}

export async function salaryRevisionPdfTask(
  input: UploadedWorkbook & { percentageBasisPoints: bigint; rules: SalaryRevisionRule[]; adjustmentScope: SalaryRevisionScope },
  setStage: SetStage = () => {},
): Promise<Uint8Array> {
  setStage("security");
  const bytes = openWorkbook(input.bytes);
  setStage("parse");
  const parsed = await parseFpre131Workbook(bytes, input.name);
  setStage("calculate");
  const report = applySalaryRevisionRules(parsed, input.percentageBasisPoints, input.rules, new Date(), input.adjustmentScope);
  setStage("render");
  return generateSalaryRevisionPdf(report);
}

export async function salaryEventsTask(
  input: {
    files: MonthlyWorkbook[];
    settings: EventAdjustmentSettings;
    salaryScope: SalaryAdvanceScope;
    excludeAbsentLatest: boolean;
    output: "analysis" | "pdf";
  },
  setStage: SetStage = () => {},
) {
  setStage("parse");
  const parsed = await parseEventAdjustmentFiles(input.files);
  setStage("calculate");
  const report = buildEventAdjustmentReport(parsed, input.settings, new Date(), input.salaryScope, input.excludeAbsentLatest);
  if (input.output === "analysis") return { status: "analysis" as const, json: Buffer.from(JSON.stringify({ report })) as Uint8Array };
  if (report.issueCount > 0) return { status: "events-pending" as const };
  setStage("render");
  const pdf: Uint8Array = await generateEventAdjustmentPdf(report);
  const first = report.competencies[0].key;
  return { status: "pdf" as const, pdf, first, last: report.competencies.at(-1)?.key ?? first };
}
