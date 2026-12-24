import { createHash } from "node:crypto";
import { canonicalBranchCode } from "../branch/branch-code";
import { CsvImportDiagnosticsError } from "../imports/csv-import-diagnostics";
import { EscalaError } from "../errors";
import { fphi105IgnoredRows, parseFphi105Report } from "../imports/fphi105";
import { parseFpre129Report } from "../imports/fpre129";
import { applyEscalaWorkforceFphi105, applyEscalaWorkforceFpre129 } from "./global-workforce-domain";
import { normalizeCompanyCode } from "./global-workforce-commands";
import type { loadSnapshot } from "./global-workforce-store";
import { companyMismatch, companyRequired, impactCounter } from "./global-workforce-import-shared";

export function prepareFphi105(tenantId: string, current: Awaited<ReturnType<typeof loadSnapshot>>, file: Buffer) {
  const { sourceCompanyCode } = current.snapshot;
  if (sourceCompanyCode === undefined) throw companyRequired();
  const report = parseFphi105Report(file);
  const companies = report.companyCodes;
  // A bad row never blocks the others: a file with at least one valid absence is reviewed row by row.
  if (!report.records.length) {
    const first = report.issues[0];
    if (first) throw new CsvImportDiagnosticsError("ESCALA_WORKFORCE_UNREVIEWABLE_IMPORT", `Linha ${first.line}: ${first.message}`, report.issues);
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_UNREVIEWABLE_IMPORT",
      report.ignoredAttendanceRows && !report.invalidRows && !report.unrecognizedRows
        ? "O arquivo tem somente faltas do ponto ou da folha. Exporte um relatório com afastamentos."
        : "O arquivo está incompleto ou tem linhas não reconhecidas. Exporte o FPHI105 completo em CSV.",
    );
  }
  if (companies.size > 1) {
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_MULTIPLE_SOURCE_COMPANIES",
      "O arquivo mistura empresas. Exporte só a empresa desta base; pode incluir todas as filiais dela.",
    );
  }
  if (!companies.has(sourceCompanyCode)) throw companyMismatch();
  const people = new Map(current.snapshot.people.map(person => [person.employee.registration, person]));
  const employmentTypes = new Map<string, string>();
  const eventKey = (registration: string, startDate: string) => JSON.stringify([registration, startDate]);
  const existing = new Map(current.snapshot.absences.map(event => [eventKey(event.registration, event.startDate), event]));
  const reportBranches = new Map<string, string>();
  const recordsByBranch = new Map<string, { branchCode: string; rowCount: number; openRowCount: number }>();
  const unknownRegistrationRows: { line: number; registration: string }[] = [];
  const ignoredRows = fphi105IgnoredRows(report);
  const records = report.records.flatMap(({ line, registration, startDate, endDate, branchCode, employmentType }) => {
    const person = people.get(registration);
    // One registration missing from the Base Global is listed for review instead of blocking everyone else.
    if (!person) {
      unknownRegistrationRows.push({ line, registration });
      return [];
    }
    const previousType = employmentTypes.get(registration);
    const sourceBranch = branchCode ? canonicalBranchCode(branchCode) : undefined;
    const key = eventKey(registration, startDate);
    const previousBranch = reportBranches.get(key);
    const event = existing.get(key);
    // A former branch may close the known event, but cannot open or rewrite it.
    const historicalReturn =
      sourceBranch !== undefined &&
      person.previousBranchCodes?.includes(sourceBranch) &&
      endDate !== null &&
      event !== undefined &&
      (event.endDate === null || event.endDate === endDate);
    if (
      (sourceBranch !== undefined && sourceBranch !== person.branchCode && !historicalReturn) ||
      (sourceBranch !== undefined && previousBranch !== undefined && previousBranch !== sourceBranch) ||
      (previousType !== undefined && previousType !== employmentType)
    ) {
      ignoredRows.rows.push({ line, message: "A filial ou o vínculo desta matrícula não confere com o cadastro." });
      return [];
    }
    if (sourceBranch !== undefined) reportBranches.set(key, sourceBranch);
    employmentTypes.set(registration, employmentType);
    const branchCount = recordsByBranch.get(person.branchCode) ?? { branchCode: person.branchCode, rowCount: 0, openRowCount: 0 };
    branchCount.rowCount++;
    if (endDate === null) branchCount.openRowCount++;
    recordsByBranch.set(person.branchCode, branchCount);
    return [{ registration, startDate, endDate }];
  });
  if (!records.length && !unknownRegistrationRows.length && ignoredRows.rows[0])
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_AMBIGUOUS_REGISTRATION",
      `Linha ${ignoredRows.rows[0].line}: ${ignoredRows.rows[0].message} Compare o relatório com o cadastro.`,
    );
  if (!records.length)
    throw new EscalaError(
      422,
      "ESCALA_WORKFORCE_UNKNOWN_REGISTRATION",
      `Linha ${unknownRegistrationRows[0]?.line}: nenhuma matrícula do arquivo está na Base Global. Confira a empresa e o cadastro.`,
    );
  const next = applyEscalaWorkforceFphi105(current.snapshot, records);
  const impact = impactCounter();
  for (const event of next.absences) {
    const previous = existing.get(eventKey(event.registration, event.startDate));
    const person = people.get(event.registration);
    if (person && previous && previous.endDate !== event.endDate) impact.branch(person.branchCode).replacedAbsences++;
  }
  const fileHash = createHash("sha256").update(file).digest("hex");
  const impactHash = createHash("sha256")
    .update(JSON.stringify([tenantId, current.revision, fileHash, next]))
    .digest("hex");
  return {
    next,
    summary: {
      revision: current.revision,
      impactHash,
      rowCount: records.length,
      ...(report.ignoredAttendanceRows ? { ignoredAttendanceRows: report.ignoredAttendanceRows } : {}),
      ...(unknownRegistrationRows.length ? { unknownRegistrationRows } : {}),
      ...(ignoredRows.rows.length || ignoredRows.unrecognized
        ? { ignoredRows: ignoredRows.rows.slice(0, 50), ignoredRowCount: ignoredRows.rows.length + ignoredRows.unrecognized }
        : {}),
      openRowCount: records.filter(record => record.endDate === null).length,
      recordsByBranch: [...recordsByBranch.values()].sort((a, b) => a.branchCode.localeCompare(b.branchCode, "pt-BR", { numeric: true })),
      changed: next !== current.snapshot,
      canApply: true,
      requiresRemovalConfirmation: false,
      impactByBranch: impact.result(),
    },
  };
}

export function prepareFpre129(tenantId: string, current: Awaited<ReturnType<typeof loadSnapshot>>, file: Buffer) {
  const { sourceCompanyCode } = current.snapshot;
  if (sourceCompanyCode === undefined) throw companyRequired();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(file);
  } catch {
    text = new TextDecoder("windows-1252").decode(file);
  }
  const report = parseFpre129Report(text);
  if (normalizeCompanyCode(report.companyCode) !== sourceCompanyCode) throw companyMismatch();
  const { next, matchedCount, unmatchedCount, updatedCount } = applyEscalaWorkforceFpre129(current.snapshot, report.records);
  const fileHash = createHash("sha256").update(file).digest("hex");
  const impactHash = createHash("sha256")
    .update(JSON.stringify([tenantId, current.revision, "DEMOGRAPHICS", fileHash, next]))
    .digest("hex");
  return {
    next,
    summary: {
      revision: current.revision,
      impactHash,
      matchedCount,
      unmatchedCount,
      updatedCount,
      rowCount: report.records.length,
      canApply: matchedCount > 0,
      changed: next !== current.snapshot,
      impactByBranch: [],
      requiresRemovalConfirmation: false,
    },
  };
}
