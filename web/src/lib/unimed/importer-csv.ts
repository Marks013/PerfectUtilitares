import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";

import {
  UNIMED_IMPORT_LIMITS,
  UnimedImportValidationError,
  normalizeHeader,
  type UnimedImportFile,
} from "./importer-shared";

export function validateFiles(
  files: UnimedImportFile[],
  code: "UNIMED_BENEFICIARY_FILES_INVALID" | "UNIMED_INVOICE_FILES_INVALID",
  groupLabel: string,
) {
  if (files.length === 0 || files.length > UNIMED_IMPORT_LIMITS.maxFiles) {
    throw new UnimedImportValidationError(
      code,
      `${groupLabel}: envie de 1 a ${UNIMED_IMPORT_LIMITS.maxFiles} arquivos por importação.`,
    );
  }

  let totalBytes = 0;
  const names = new Set<string>();
  for (const file of files) {
    const safeName = file.name.trim();
    if (!safeName.toLowerCase().endsWith(".csv")) {
      throw new UnimedImportValidationError(
        code,
        `${groupLabel}: o arquivo ${safeName} não é um CSV.`,
      );
    }
    if (names.has(safeName.toLocaleLowerCase("pt-BR"))) {
      throw new UnimedImportValidationError(
        code,
        `${groupLabel}: o arquivo ${safeName} foi enviado mais de uma vez.`,
      );
    }
    names.add(safeName.toLocaleLowerCase("pt-BR"));
    if (file.bytes.byteLength > UNIMED_IMPORT_LIMITS.maxFileBytes) {
      throw new UnimedImportValidationError(
        code,
        `${groupLabel}: o arquivo ${safeName} excede o limite permitido.`,
      );
    }
    totalBytes += file.bytes.byteLength;
  }
  if (totalBytes > UNIMED_IMPORT_LIMITS.maxTotalBytes) {
    throw new UnimedImportValidationError(
      code,
      `${groupLabel}: o conjunto de arquivos excede o limite permitido.`,
    );
  }
}

export function checksumFiles(files: UnimedImportFile[]) {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    hash.update(file.name);
    hash.update("\0");
    hash.update(file.bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** UTF-8 when valid; otherwise the Windows encoding that Excel uses for CSV. */
function decodeCsv(bytes: Buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export function recordsFromCsv(
  file: UnimedImportFile,
  code: "UNIMED_BENEFICIARY_FILES_INVALID" | "UNIMED_INVOICE_FILES_INVALID",
  groupLabel: string,
  remainingRecords: number,
) {
  let records: unknown[][];
  try {
    records = parse(decodeCsv(file.bytes), {
      bom: true,
      delimiter: ";",
      relax_column_count: true,
      skip_empty_lines: true,
      trim: true,
      // Header plus one record beyond the budget, enough to detect the excess.
      to: remainingRecords + 2,
    }) as unknown[][];
  } catch {
    throw new UnimedImportValidationError(
      code,
      `${groupLabel}: o arquivo ${file.name} não pôde ser lido como CSV separado por ponto e vírgula.`,
    );
  }
  if (records.length === 0) {
    throw new UnimedImportValidationError(
      code,
      `${groupLabel}: o arquivo ${file.name} está vazio.`,
    );
  }
  if (records.length - 1 > remainingRecords) {
    throw new UnimedImportValidationError(
      code,
      `${groupLabel}: o conjunto excede o limite de ${UNIMED_IMPORT_LIMITS.maxRecords.toLocaleString("pt-BR")} linhas.`,
    );
  }

  const header = records[0].map(normalizeHeader);
  const index = new Map(header.map((name, position) => [name, position]));
  return {
    index,
    rows: records.slice(1),
    value(row: unknown[], name: string) {
      const position = index.get(name);
      return position === undefined ? undefined : row[position];
    },
  };
}

/** Stops early so a broken file cannot accumulate unbounded diagnostics. */
export function assertRejectedWithinLimit(
  rejectedCount: number,
  code: "UNIMED_BENEFICIARY_FILES_INVALID" | "UNIMED_INVOICE_FILES_INVALID",
  groupLabel: string,
) {
  if (rejectedCount <= UNIMED_IMPORT_LIMITS.maxRejectedRows) return;
  throw new UnimedImportValidationError(
    code,
    `${groupLabel}: há mais de ${UNIMED_IMPORT_LIMITS.maxRejectedRows.toLocaleString("pt-BR")} linhas com erro. Confira os arquivos; a fonte anterior foi preservada.`,
  );
}

export function requireHeaders(
  fileName: string,
  index: Map<string, number>,
  required: readonly string[],
  code: "UNIMED_BENEFICIARY_FILES_INVALID" | "UNIMED_INVOICE_FILES_INVALID",
  groupLabel: string,
) {
  const missing = required.filter((name) => !index.has(name));
  if (missing.length > 0) {
    throw new UnimedImportValidationError(
      code,
      `${groupLabel}: o arquivo ${fileName} não possui as colunas obrigatórias: ${missing.join(", ")}. Confira se os CSVs de beneficiários e faturas foram selecionados nos campos corretos.`,
    );
  }
}
