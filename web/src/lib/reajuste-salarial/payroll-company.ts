import { SalaryAdjustmentError } from "./errors";
import { MAX_EVENT_IDENTITY_LENGTH } from "./limits";

function normalizeCompany(value: string) {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleUpperCase("pt-BR");
}

type PayrollSource = { sourceFile: string; sourceSheet: string };

function invalidCompany(source: PayrollSource, message: string, row?: number): never {
  throw new SalaryAdjustmentError("REAJUSTE_STRUCTURE_INVALID", message, [{ file: source.sourceFile, sheet: source.sourceSheet, message, row }]);
}

export function readPayrollCompany(rows: unknown[][], source: PayrollSource, firstPayrollRow: number) {
  let company: string | null = null;
  for (const [index, row] of rows.entries()) {
    if (!row?.some(cell => /^PAG(?:INA)?\.?\s*:$/.test(normalizeCompany(String(cell ?? ""))))) continue;
    const code = String(row[0] ?? "").trim();
    const firstNameCell = String(row[1] ?? "").trim();
    const name = firstNameCell === "-" ? String(row[2] ?? "").trim() : firstNameCell;
    const candidate = `${code.replace(/^0+(?=\d)/, "")} - ${name}`;
    if (!/^\d+$/.test(code) || !name || candidate.length > MAX_EVENT_IDENTITY_LENGTH) {
      invalidCompany(source, "O cabeçalho não identifica a empresa. Reenvie a folha com código e nome da empresa.", index + 1);
    }
    if (!company && index + 1 >= firstPayrollRow) {
      invalidCompany(source, "A empresa precisa estar identificada antes dos colaboradores.", index + 1);
    }
    if (company && normalizeCompany(company) !== normalizeCompany(candidate)) {
      invalidCompany(source, "A folha contém empresas diferentes. Separe os arquivos por empresa.", index + 1);
    }
    company = candidate;
  }
  return company;
}

export function assertSamePayrollCompany(files: (PayrollSource & { company: string | null })[]) {
  let company: string | undefined;
  for (const file of files) {
    if (!file.company) {
      invalidCompany(file, "Envie a folha completa com código e nome da empresa no cabeçalho. A empresa não pode ser inferida pela matrícula ou filial.");
    }
    const current = normalizeCompany(file.company);
    if (company && company !== current) {
      invalidCompany(file, "As competências pertencem a empresas diferentes. Gere um relatório por empresa.");
    }
    company = current;
  }
}
