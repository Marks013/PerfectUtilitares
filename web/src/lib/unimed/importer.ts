import { digits, isValidCnpj, isValidCpf } from "../tax-id";
import {
  UNIMED_IMPORT_LIMITS,
  UnimedImportValidationError,
  normalizeHeader,
  parseBrazilianMoney,
  rowError,
  text,
  toIsoDate,
  type ParsedBeneficiary,
  type ParsedInvoiceItem,
  type ParsedUnimedSource,
  type UnimedImportDiagnostic,
  type UnimedImportFile,
} from "./importer-shared";
import {
  assertRejectedWithinLimit,
  checksumFiles,
  recordsFromCsv,
  requireHeaders,
  validateFiles,
} from "./importer-csv";

export {
  UNIMED_IMPORT_LIMITS,
  UnimedImportValidationError,
  isValidCnpj,
  isValidCpf,
  parseBrazilianMoney,
};

export type {
  ParsedBeneficiary,
  ParsedInvoiceItem,
  ParsedUnimedSource,
  UnimedImportFile,
};

export type {
  ParsedAddress,
  ParsedPayrollLoan,
} from "./importer-shared";

export {
  parseAddressRows,
  parsePayrollLoanRows,
} from "./importer-workbook";

export type {
  ParsedPayrollLoanSource,
} from "./importer-workbook";

const beneficiaryRequiredHeaders = [
  "CODIGO",
  "NOME",
  "MATRICULA",
  "CATEGORIA",
  "CPF",
  "DATA DE NASCIMENTO",
  "PLANO",
  "DATA DE INCLUSAO",
  "CNPJ",
] as const;

const invoiceRequiredHeaders = [
  "CONTRATO",
  "MATRICULA",
  "CPF",
  "CARTAO",
  "BENEFICIARIO",
  "TITULAR",
  "CATEGORIA",
  "ITEM",
  "VALOR",
  "PLANO",
] as const;

function branchCode(fileName: string) {
  return normalizeHeader(fileName.replace(/\.csv$/i, ""));
}

export function parseBeneficiaryCsvFiles(
  files: UnimedImportFile[],
): ParsedUnimedSource<ParsedBeneficiary> {
  const code = "UNIMED_BENEFICIARY_FILES_INVALID" as const;
  const groupLabel = "Arquivos de beneficiários";
  validateFiles(files, code, groupLabel);
  const rows: ParsedBeneficiary[] = [];
  const diagnostics: UnimedImportDiagnostic[] = [];
  const sourceKeys = new Set<string>();
  let rejectedCount = 0;
  let remainingRecords: number = UNIMED_IMPORT_LIMITS.maxRecords;

  for (const file of files) {
    const csv = recordsFromCsv(file, code, groupLabel, remainingRecords);
    remainingRecords -= csv.rows.length;
    requireHeaders(
      file.name,
      csv.index,
      beneficiaryRequiredHeaders,
      code,
      groupLabel,
    );

    for (const [offset, row] of csv.rows.entries()) {
      const rowNumber = offset + 2;
      const sourceKey = text(csv.value(row, "CODIGO"));
      const fullName = text(csv.value(row, "NOME"));
      const cpf = digits(csv.value(row, "CPF"));
      const birthDate = toIsoDate(csv.value(row, "DATA DE NASCIMENTO"));
      const inclusionDate = toIsoDate(csv.value(row, "DATA DE INCLUSAO"));
      const categoryValue = normalizeHeader(csv.value(row, "CATEGORIA"));
      const category =
        categoryValue === "TITULAR"
          ? "HOLDER"
          : categoryValue === "DEPENDENTE"
            ? "DEPENDENT"
            : null;

      const errorsBefore = diagnostics.length;
      if (!sourceKey) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "MISSING_SOURCE_KEY",
          "A linha não possui o código do beneficiário.",
        );
      } else if (sourceKeys.has(sourceKey)) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "DUPLICATE_SOURCE_KEY",
          "O código do beneficiário está duplicado no conjunto.",
        );
      }
      if (!fullName) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "MISSING_NAME",
          "A linha não possui o nome do beneficiário.",
        );
      }
      if (!isValidCpf(cpf)) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "INVALID_CPF",
          "A linha não possui um CPF válido.",
        );
      }
      const companyCnpj = text(csv.value(row, "CNPJ"))
        ? digits(csv.value(row, "CNPJ"))
        : null;
      if (companyCnpj && !isValidCnpj(companyCnpj)) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "INVALID_CNPJ",
          "A linha não possui um CNPJ válido.",
        );
      }
      if (!birthDate || !inclusionDate) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "INVALID_DATE",
          "A linha possui data de nascimento ou inclusão inválida.",
        );
      }
      if (!category) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "INVALID_CATEGORY",
          "A categoria deve ser Titular ou Dependente.",
        );
      }

      if (
        diagnostics.length !== errorsBefore ||
        !sourceKey ||
        !fullName ||
        !birthDate ||
        !inclusionDate ||
        !category
      ) {
        rejectedCount += 1;
        assertRejectedWithinLimit(rejectedCount, code, groupLabel);
        continue;
      }

      sourceKeys.add(sourceKey);
      rows.push({
        sourceKey,
        branchCode: branchCode(file.name),
        registration: text(csv.value(row, "MATRICULA")),
        fullName,
        cpf,
        rg: text(csv.value(row, "RG")),
        birthDate,
        inclusionDate,
        category,
        relationship: text(csv.value(row, "GRAU DE PARENTESCO")),
        planName: text(csv.value(row, "PLANO")),
        accommodation: text(csv.value(row, "ACOMODACAO")),
        companyCnpj,
        address: {
          addressLine: text(csv.value(row, "ENDERECO")),
          number: text(csv.value(row, "N° CASA")),
          complement: text(csv.value(row, "COMPLEMENTO")),
          district: text(csv.value(row, "BAIRRO")),
          postalCode: text(csv.value(row, "CEP"))
            ? digits(csv.value(row, "CEP"))
            : null,
          city: text(csv.value(row, "CIDADE")),
          state: text(csv.value(row, "ESTADO")),
          pis: text(csv.value(row, "PIS"))
            ? digits(csv.value(row, "PIS"))
            : null,
        },
      });
    }
  }

  if (rows.length === 0) {
    throw new UnimedImportValidationError(
      code,
      `${groupLabel}: nenhum registro válido foi encontrado. A fonte anterior foi preservada.`,
    );
  }

  return {
    fileCount: files.length,
    checksum: checksumFiles(files),
    rows,
    rejectedCount,
    skippedCount: 0,
    diagnostics,
  };
}

export function parseInvoiceCsvFiles(
  files: UnimedImportFile[],
): ParsedUnimedSource<ParsedInvoiceItem> {
  const code = "UNIMED_INVOICE_FILES_INVALID" as const;
  const groupLabel = "Arquivos de faturas";
  validateFiles(files, code, groupLabel);
  const rows: ParsedInvoiceItem[] = [];
  const diagnostics: UnimedImportDiagnostic[] = [];
  let rejectedCount = 0;
  let skippedCount = 0;
  let remainingRecords: number = UNIMED_IMPORT_LIMITS.maxRecords;

  for (const file of files) {
    const csv = recordsFromCsv(file, code, groupLabel, remainingRecords);
    remainingRecords -= csv.rows.length;
    requireHeaders(
      file.name,
      csv.index,
      invoiceRequiredHeaders,
      code,
      groupLabel,
    );

    for (const [offset, row] of csv.rows.entries()) {
      const rowNumber = offset + 2;
      const card = text(csv.value(row, "CARTAO"));
      const beneficiaryName = text(csv.value(row, "BENEFICIARIO"));
      const itemDescription = text(csv.value(row, "ITEM"));
      const cpf = text(csv.value(row, "CPF"))
        ? digits(csv.value(row, "CPF"))
        : null;

      if (!card && !beneficiaryName && itemDescription) {
        skippedCount += 1;
        continue;
      }

      const amount = parseBrazilianMoney(csv.value(row, "VALOR"));
      const categoryValue = normalizeHeader(csv.value(row, "CATEGORIA"));
      const category =
        categoryValue === "TITULAR"
          ? "HOLDER"
          : categoryValue === "DEPENDENTE"
            ? "DEPENDENT"
            : null;
      const errorsBefore = diagnostics.length;
      if (!card || !beneficiaryName || !itemDescription) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "INCOMPLETE_INVOICE_ITEM",
          "A linha não identifica cartão, beneficiário e item.",
        );
      }
      if (amount === null) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "INVALID_AMOUNT",
          "A linha possui um valor financeiro inválido.",
        );
      }
      if (!category) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "INVALID_CATEGORY",
          "A categoria deve ser Titular ou Dependente.",
        );
      }
      if (cpf && !isValidCpf(cpf)) {
        rowError(
          diagnostics,
          file.name,
          rowNumber,
          "INVALID_CPF",
          "A linha não possui um CPF válido.",
        );
      }

      if (
        diagnostics.length !== errorsBefore ||
        !card ||
        !beneficiaryName ||
        !itemDescription ||
        amount === null ||
        !category
      ) {
        rejectedCount += 1;
        assertRejectedWithinLimit(rejectedCount, code, groupLabel);
        continue;
      }

      rows.push({
        sourceKey: `${file.name}:${rowNumber}`,
        branchCode: branchCode(file.name),
        contract: text(csv.value(row, "CONTRATO")),
        registration: text(csv.value(row, "MATRICULA")),
        cpf,
        card,
        beneficiaryName,
        holderName: text(csv.value(row, "TITULAR")),
        relationship: text(csv.value(row, "PARENTESCO")),
        category,
        accommodation: text(csv.value(row, "ACOMODACAO")),
        itemCode: text(csv.value(row, "CODIGO")),
        itemDescription,
        amount,
        planCode: text(csv.value(row, "PLANO")),
      });
    }
  }

  if (rows.length === 0) {
    throw new UnimedImportValidationError(
      code,
      `${groupLabel}: nenhum registro válido foi encontrado. A fonte anterior foi preservada.`,
    );
  }

  return {
    fileCount: files.length,
    checksum: checksumFiles(files),
    rows,
    rejectedCount,
    skippedCount,
    diagnostics,
  };
}
