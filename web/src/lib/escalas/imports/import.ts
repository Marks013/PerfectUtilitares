import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { readSheet } from "read-excel-file/node";
import { prepareXlsxArchive } from "@/lib/spreadsheets/xlsx-security";
import { EscalaError } from "../errors";
import type { EscalaEmployee, EscalaShift, WeeklyHours } from "../types";
import { discoverFpre136Branches, isFpre136Text, isFpre136Rows, previewFpre136Rows } from "./fpre136";
import type { ImportSyncMissingRegistration } from "./import-sync-contracts";

export const ESCALA_IMPORT_TEMPLATE =
  "Matricula;Nome;Setor;Cargo;CargaSemanal;Horarios;Admissao;RegraDomingos\r\n0001;Nome completo;Reposição;Repositor;42;08:00-12:00 / 13:00-17:24;2020-01-01;\r\n";
const headers = ["matricula", "nome", "setor", "cargo", "cargasemanal", "horarios"];
export type ImportOptions = {
  startDate: string;
  defaultWeeklyHours: WeeklyHours;
  branchCode?: string;
  registrationCorrections?: ReadonlyMap<number, string>;
  sourceLines?: readonly number[];
  allowMissingEmployeeDetails?: boolean;
  fpre136WorkforceEmployeeLimit?: number;
  onLayoutRecognized?: (layout: "ESCALA_TEMPLATE" | "FPRE136") => void;
};
export type EscalaImportPreview = {
  employees: EscalaEmployee[];
  shifts: EscalaShift[];
  issues: { line: number; message: string; rejected?: true }[];
  totalRows: number;
  replacement?: {
    rejectedRows: number;
    invalidIdentityRows: number;
    fieldsById: Record<string, string[]>;
    missingRegistrations?: ImportSyncMissingRegistration[];
    paginationIssues?: { line: number; code: "PAGE_SEQUENCE" | "PAGE_HEADER" | "PAGE_CONTEXT"; message: string }[];
  };
  report?: { format: "FPRE136"; branchCode: string; branchName: string; sourceEmployees: number; otherBranchesExcluded: number; missingSchedule: number };
};

function normalized(value: unknown) {
  return String(value ?? "")
    .trim()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s/g, "");
}
function bounded(value: unknown, max: number, field: string) {
  const text = String(value ?? "").trim();
  if (text.length > max) throw new Error(`${field}: use até ${max} caracteres.`);
  if ([...text].some(character => character.charCodeAt(0) < 32 && ![9, 10, 13].includes(character.charCodeAt(0))))
    throw new Error(`${field}: remova os caracteres invisíveis ou digite o valor novamente.`);
  return text;
}

function parseShift(value: string): EscalaShift {
  const periods = value.split("/").map(part => part.trim());
  if (periods.length < 1 || periods.length > 4) throw new Error("Use até quatro períodos no formato 08:00-12:00 / 13:00-17:24.");
  const work = periods.map(period => {
    const matched = /^(\d{2}):(\d{2})\s*-\s*(\d{2}):(\d{2})$/.exec(period);
    if (!matched) throw new Error("Horário inválido. Use 08:00-12:00 / 13:00-17:24.");
    const [, h1, m1, h2, m2] = matched.map(Number);
    if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) throw new Error("As horas devem estar entre 00:00 e 23:59.");
    return { start: h1 * 60 + m1, end: h2 * 60 + m2, kind: "WORK" as const };
  });
  let priorEnd = -1;
  for (const period of work) {
    if (period.end <= period.start || period.start < priorEnd)
      throw new Error("Os períodos devem estar em ordem e não podem se sobrepor. Cadastre turnos noturnos na configuração da proposta.");
    priorEnd = period.end;
  }
  const segments: EscalaShift["segments"] = [];
  for (const period of work) {
    const previous = segments.at(-1);
    if (previous && period.start > previous.end) segments.push({ start: previous.end, end: period.start, kind: "BREAK" });
    segments.push(period);
  }
  const signature = JSON.stringify(segments);
  const fingerprint = createHash("sha256").update(signature).digest("hex");
  return { id: `imp-${fingerprint.slice(0, 16)}`, name: `Horário ${fingerprint.slice(0, 8)}`, segments };
}

export function previewEscalaRows(rows: unknown[][], options: ImportOptions): EscalaImportPreview {
  if (isFpre136Rows(rows)) {
    options.onLayoutRecognized?.("FPRE136");
    return previewFpre136Rows(rows, options, parseShift);
  }
  if (rows.length > 251) throw new EscalaError(400, "ESCALA_IMPORT_LIMIT", "A importação aceita até 250 colaboradores por proposta.");
  const columns = rows[0]?.map(normalized) ?? [];
  const admissionColumn = columns.indexOf("admissao");
  if (headers.some((header, index) => columns[index] !== header) || (!options.allowMissingEmployeeDetails && admissionColumn < 0)) {
    throw new EscalaError(
      400,
      "ESCALA_IMPORT_LAYOUT",
      "As colunas não correspondem ao modelo de equipe. Baixe o modelo de Escalas ou exporte o relatório completo FPRE136 em CSV.",
    );
  }
  options.onLayoutRecognized?.("ESCALA_TEMPLATE");
  if (rows.length < 2)
    throw new EscalaError(400, "ESCALA_IMPORT_LAYOUT", "A planilha só tem os títulos das colunas. Preencha os colaboradores abaixo e envie novamente.");
  const result: EscalaImportPreview = {
    employees: [],
    shifts: [],
    issues: [],
    totalRows: rows.length - 1,
    replacement: { rejectedRows: 0, invalidIdentityRows: 0, fieldsById: {} },
  };
  const missingRegistrations: ImportSyncMissingRegistration[] = [];
  const lineAt = (index: number) => options.sourceLines?.[index] ?? index + 1;
  const registrationAt = (row: unknown[], line: number) => String(row[0] ?? "").trim() || options.registrationCorrections?.get(line) || "";
  const data = rows.slice(1);
  const sexColumn = columns.indexOf("sexo"),
    sundayRuleColumn = columns.indexOf("regradomingos");
  // Fail closed for every occurrence of a repeated registration. Otherwise the
  // first row could remain importable even though later duplicates are warned about.
  const registrationCounts = new Map<string, number>();
  for (const [index, row] of data.entries()) {
    if (row.every(cell => cell === null || cell === undefined || String(cell).trim() === "")) continue;
    const registration = registrationAt(row, lineAt(index + 1));
    if (registration) registrationCounts.set(registration, (registrationCounts.get(registration) ?? 0) + 1);
  }
  const shifts = new Map<string, EscalaShift>();
  data.forEach((row, index) => {
    if (row.every(cell => cell === null || cell === undefined || String(cell).trim() === "")) return;
    const line = lineAt(index + 1);
    try {
      const name = bounded(row[1], 160, "Nome"),
        sector = bounded(row[2], 120, "Setor"),
        role = bounded(row[3], 120, "Cargo");
      const sourceRegistration = bounded(row[0], 60, "Matrícula");
      const supplied = !sourceRegistration && options.registrationCorrections && name && sector && role;
      const registration = bounded(registrationAt(row, line), 60, "Matrícula");
      if (supplied) {
        missingRegistrations.push({ line, name, sector, role, resolved: Boolean(registration) });
        if (!registration) return;
      } else if (typeof row[0] !== "string" && result.replacement) result.replacement.invalidIdentityRows++;
      const missing = [!registration && "matrícula", !name && "nome", !sector && "setor", !role && "cargo"].filter(Boolean);
      if (missing.length) throw new Error(`Preencha: ${missing.join(", ")}.`);
      if ((registrationCounts.get(registration) ?? 0) > 1) throw new Error("Matrícula duplicada. Confira a matrícula oficial e deixe uma linha por pessoa.");
      const hoursText = bounded(row[4], 10, "Carga semanal");
      const weeklyHours = hoursText === "" ? options.defaultWeeklyHours : Number(hoursText);
      if (![40, 42, 44].includes(weeklyHours)) throw new Error("Carga semanal deve ser 40, 42 ou 44 horas.");
      const shift = parseShift(bounded(row[5], 180, "Horários"));
      const admissionValue = row[admissionColumn];
      const admission = admissionValue instanceof Date ? admissionValue.toISOString().slice(0, 10) : bounded(admissionValue, 10, "Admissão");
      const parsedAdmission = new Date(`${admission}T00:00:00Z`);
      if (
        (admission || !options.allowMissingEmployeeDetails) &&
        (!/^(19|20)\d{2}-\d{2}-\d{2}$/.test(admission) || Number.isNaN(parsedAdmission.valueOf()) || parsedAdmission.toISOString().slice(0, 10) !== admission)
      ) {
        throw new Error("Informe a data real de admissão, como 2020-01-31 (ano-mês-dia).");
      }
      const sex = sexColumn >= 0 ? bounded(row[sexColumn], 1, "Sexo").toUpperCase() : "";
      if (sex && sex !== "M" && sex !== "F") throw new Error("Informe M ou F na coluna Sexo.");
      const id = `imp-${createHash("sha256").update(registration).digest("hex").slice(0, 24)}`;
      const sundayRule = sundayRuleColumn >= 0 ? bounded(row[sundayRuleColumn], 30, "Regra de domingos").toUpperCase() : "";
      if (sundayRule && !["UNREVIEWED", "CLT_386", "COMMERCE"].includes(sundayRule))
        throw new Error("RegraDomingos deve ser CLT_386 (quinzenal), COMMERCE (três semanas) ou UNREVIEWED. O enquadramento não será inferido pelo nome.");
      result.employees.push({
        id,
        registration,
        name,
        sector,
        role,
        weeklyHours: weeklyHours as WeeklyHours,
        weeklyHoursMode: hoursText === "" ? "BRANCH" : "INDIVIDUAL",
        shiftIds: [shift.id],
        activeFrom: admission,
        ...(sex === "M" || sex === "F" ? { sex } : {}),
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        maxConsecutiveSundays: sundayRule === "COMMERCE" ? 2 : 1,
        sundayRestRule: sundayRule === "COMMERCE" ? "COMMERCE" : sundayRule === "CLT_386" ? "CLT_386" : "UNREVIEWED",
        preferredOffDays: [],
        historyKnown: false,
        history: [],
      });
      shifts.set(shift.id, shift);
      if (result.replacement)
        result.replacement.fieldsById[id] = [
          "name",
          "sector",
          "role",
          "shiftIds",
          "scheduleMode",
          ...(admission ? ["activeFrom"] : []),
          ...(sex ? ["sex"] : []),
          ...(hoursText ? ["weeklyHours", "weeklyHoursMode"] : []),
          ...(sundayRule ? ["sundayRestRule", "maxConsecutiveSundays"] : []),
        ];
    } catch (error) {
      if (result.replacement) result.replacement.rejectedRows++;
      result.issues.push({ line, message: error instanceof Error ? error.message : "Linha inválida.", rejected: true });
    }
  });
  if (missingRegistrations.length && result.replacement) result.replacement.missingRegistrations = missingRegistrations;
  result.shifts = [...shifts.values()];
  return result;
}

// csv-parse byte offsets include skipped blank records. Count CRLF once, also
// inside quoted fields, so a correction names the actual start line in the file.
function csvSourceLines(text: string, recordEnds: number[]) {
  const bytes = Buffer.from(text);
  let offset = 0,
    line = 1;
  const isBreak = () => bytes[offset] === 10 || bytes[offset] === 13;
  const advance = () => {
    if (isBreak()) {
      line++;
      if (bytes[offset] === 13 && bytes[offset + 1] === 10) offset++;
    }
    offset++;
  };
  return recordEnds.map(end => {
    while (offset < end && isBreak()) advance();
    const recordLine = line;
    while (offset < end) advance();
    return recordLine;
  });
}

function readEscalaCsv(buffer: Buffer, fpre136Only = false) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch (error) {
    text = new TextDecoder("windows-1252").decode(buffer);
    if (!fpre136Only && !isFpre136Text(text)) throw error;
  }
  text = text.replace(/^\uFEFF/, "");
  const report = isFpre136Text(text);
  if (fpre136Only && !report) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_UNREVIEWABLE_IMPORT", "Envie o relatório completo FPRE136 em CSV.");
  }
  const first = text.split(/\r?\n/, 1)[0];
  const recordEnds: number[] = [];
  const rows: unknown[][] = parse(text, {
    delimiter: report ? "," : first.includes(";") ? ";" : ",",
    bom: true,
    skip_empty_lines: true,
    max_record_size: 8192,
    relax_column_count: report,
    on_record: (record, info) => {
      recordEnds.push(info.bytes);
      return record;
    },
  });
  return { rows, sourceLines: csvSourceLines(text, recordEnds) };
}

/** Reuse the same parsed records only in this request, retaining physical file line numbers. */
export function readFpre136WorkforceSource(buffer: Buffer) {
  const { rows, sourceLines } = readEscalaCsv(buffer, true);
  const scope = discoverFpre136Branches(rows);
  return {
    ...scope,
    previewBranches: (options: Omit<ImportOptions, "branchCode" | "sourceLines">) =>
      scope.branchCodes.map(branchCode => previewEscalaRows(rows, { ...options, branchCode, sourceLines })),
  };
}

export async function previewEscalaImport(buffer: Buffer, extension: "csv" | "xlsx", options: ImportOptions) {
  if (extension === "csv") {
    const { rows, sourceLines } = readEscalaCsv(buffer);
    return previewEscalaRows(rows, { ...options, sourceLines });
  }
  const archive = prepareXlsxArchive(buffer, { strict: true, maxEntryUncompressedBytes: 4 * 1024 * 1024, maxTotalUncompressedBytes: 16 * 1024 * 1024 });
  let rows: unknown[][];
  try {
    rows = await readSheet(archive);
  } catch {
    throw new EscalaError(400, "ESCALA_IMPORT_XLSX", "Não foi possível ler a planilha. Abra o arquivo, salve uma nova cópia em XLSX e envie novamente.");
  }
  return previewEscalaRows(rows, options);
}
