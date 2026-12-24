import { CsvError, parse } from "csv-parse/sync";
import { canonicalBranchCode } from "../branch/branch-code";
import { EscalaError } from "../errors";

type Sex = "M" | "F";
type Report = { companyCode: string; records: { branchCode: string; registration: string; sex: Sex }[] };
type CsvRow = { record: string[]; info: { lines: number } };

const columns = ["CAD", "NOME", "ADMISSAO", "D.NASCIM", "IDADE", "MENOR"];
const numericCode = /^\d{1,60}$/;
const label = (value: string) =>
  value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toUpperCase()
    .replace(/[.:\s]+$/, "")
    .replace(/\s+/g, " ");
const numericIdentity = (value: string) => value.replace(/^0+(?=\d)/, "");

function invalid(line: number, reason: string, action = "Exporte de novo o FPRE129 completo, sem editar o CSV."): never {
  throw new EscalaError(422, "ESCALA_FPRE129_INVALID", `Linha ${line}: ${reason} ${action}`);
}

function readTotal(fields: string[], line: number): number {
  const value = Number(fields[1]);
  if (fields.length !== 2 || !numericCode.test(fields[1]) || !Number.isSafeInteger(value)) {
    invalid(line, "Total inválido.");
  }
  return value;
}

/** Read the complete report without retaining names or dates from its employee rows. */
export function parseFpre129Report(text: string): Report {
  let rows: CsvRow[];
  try {
    // The package's sync typings describe plain records even when info is enabled.
    rows = parse(text, { delimiter: ",", bom: true, info: true, relax_column_count: true, max_record_size: 8192 }) as unknown as CsvRow[];
  } catch (error) {
    const line = error instanceof CsvError && typeof error.lines === "number" ? error.lines : 1;
    invalid(line, "Não foi possível ler o CSV.");
  }

  const records: Report["records"] = [];
  const registrations = new Set<string>();
  const branches = new Set<string>();
  let companyCode: string | undefined;
  let page: { number: number; titled: boolean; columns: boolean; closed: boolean } | undefined;
  let branch: { code: string; count: number; sexes: Set<Sex> } | undefined;
  let group: { sex: Sex; count: number; adults?: number; minors?: number } | undefined;
  let finished = false;

  for (const {
    record,
    info: { lines: line },
  } of rows) {
    const fields = record.map(field => field.trim());
    if (fields.every(field => field === "")) continue;
    const key = label(fields[0]);

    if (fields.length === 1 && /^FPRE129\b/.test(key)) {
      if (!page?.columns || page.closed) invalid(line, "Identificação de página fora da estrutura do relatório.");
      page.closed = true;
      continue;
    }
    if (finished) invalid(line, "Dados depois do total geral.");

    if (fields.length === 5 && label(fields[3]) === "PAG") {
      const number = Number(fields[4]);
      if (!numericCode.test(fields[0]) || !numericCode.test(fields[4]) || number !== (page?.number ?? 0) + 1) {
        invalid(line, "Empresa ou numeração de página inválida.");
      }
      if (page && !page.closed) invalid(line, "Falta a identificação FPRE129 na página anterior.");
      const currentCompany = numericIdentity(fields[0]);
      if (companyCode !== undefined && companyCode !== currentCompany) invalid(line, "O relatório reúne mais de uma empresa.", "Exporte uma empresa por vez.");
      companyCode = currentCompany;
      page = { number, titled: false, columns: false, closed: false };
      continue;
    }

    if (!page || page.closed) invalid(line, "Linha sem cabeçalho de página válido.");
    if (fields.length === 1 && /^RELACAO DE EMPREGADOS\b/.test(key)) {
      if (page.titled) invalid(line, "Título de página repetido.");
      page.titled = true;
      continue;
    }
    if (fields.length === columns.length && fields.every((field, index) => label(field) === columns[index])) {
      if (!page.titled || page.columns) invalid(line, "Cabeçalho de colunas fora da estrutura do relatório.");
      page.columns = true;
      continue;
    }
    if (!page.columns) invalid(line, "Cabeçalho de colunas do FPRE129 ausente ou inválido.");

    if (key === "FILIAL") {
      if (branch || fields.length !== 4 || !numericCode.test(fields[1])) {
        invalid(line, "Filial inválida ou a filial anterior está incompleta.");
      }
      const code = canonicalBranchCode(fields[1]);
      if (branches.has(code)) invalid(line, "Seção de filial repetida.");
      branches.add(code);
      branch = { code, count: 0, sexes: new Set() };
      continue;
    }
    if (key === "SEXO") {
      const sex = label(fields[1] ?? "");
      if (!branch || group || fields.length !== 4) invalid(line, "Grupo de sexo sem filial ou com o grupo anterior incompleto.");
      if (sex !== "M" && sex !== "F") invalid(line, "Código de sexo inválido. O relatório deve informar M ou F.");
      if (branch.sexes.has(sex)) invalid(line, "Grupo de sexo repetido na mesma filial.");
      branch.sexes.add(sex);
      group = { sex, count: 0 };
      continue;
    }
    if (key === "TOTAL DE MAIORES DO SEXO" || key === "TOTAL DE MENORES DO SEXO") {
      if (!group) invalid(line, "Subtotal de sexo sem grupo correspondente.");
      const field = key === "TOTAL DE MAIORES DO SEXO" ? "adults" : "minors";
      if (group[field] !== undefined) invalid(line, "Subtotal de sexo repetido.");
      group[field] = readTotal(fields, line);
      if (group.adults !== undefined && group.minors !== undefined) {
        if (group.adults + group.minors !== group.count) invalid(line, "Subtotais de sexo divergem da quantidade de registros.");
        group = undefined;
      }
      continue;
    }
    if (key === "TOTAL DA FILIAL") {
      if (!branch || group || readTotal(fields, line) !== branch.count) {
        invalid(line, "Total da filial diverge dos registros ou há um grupo de sexo incompleto.");
      }
      branch = undefined;
      continue;
    }
    if (key === "TOTAL GERAL") {
      if (branch || readTotal(fields, line) !== records.length) invalid(line, "Total geral diverge dos registros ou há uma filial incompleta.");
      finished = true;
      continue;
    }

    const registration = fields[0];
    if (!numericCode.test(registration) || fields.length !== columns.length || !fields[1]) {
      invalid(line, "Linha de colaborador incompleta ou não reconhecida.");
    }
    if (!branch || !group) invalid(line, "Colaborador sem filial ou sexo no cabeçalho.");
    if (group.adults !== undefined || group.minors !== undefined) invalid(line, "Colaborador após os subtotais do grupo.");
    const identity = numericIdentity(registration);
    if (registrations.has(identity)) invalid(line, "Matrícula repetida ou ambígua na empresa.");
    registrations.add(identity);
    records.push({ branchCode: branch.code, registration, sex: group.sex });
    group.count++;
    branch.count++;
  }

  if (!finished || !page?.closed || companyCode === undefined || !records.length) {
    invalid(rows.at(-1)?.info.lines ?? 1, "Relatório incompleto ou sem colaboradores.");
  }
  return { companyCode, records };
}
