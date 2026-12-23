import { unzipSync } from "fflate";
import { unwrapCdata, xmlElements } from "@/lib/spreadsheets/xml-elements";
import { SalaryAdjustmentError } from "./errors";
import { MAX_ROWS_PER_FILE } from "./limits";

const MAX_WORKSHEET_COLUMNS = 512;
const MAX_CELL_CHARS = 1_000;

export type PayrollWorkbookSheet = {
  sheet: string;
  data: unknown[][];
};

function xmlText(bytes: Uint8Array | undefined, path: string) {
  if (!bytes) {
    throw new SalaryAdjustmentError(
      "REAJUSTE_WORKBOOK_INVALID",
      `A planilha XLSX está incompleta: ${path} não foi encontrado.`,
    );
  }
  return new TextDecoder().decode(bytes);
}

function decodeXml(value: string) {
  return unwrapCdata(value)
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&#(\d+);/g, (_match, code) =>
      String.fromCodePoint(Number(code)),
    )
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function attributes(source: string) {
  const result = new Map<string, string>();
  for (const match of source.matchAll(/(?<![\w:.-])([\w:.-]+)\s*=\s*"([^"]*)"/g)) {
    result.set(match[1], decodeXml(match[2]));
  }
  return result;
}

function columnIndex(reference: string) {
  const letters = /^[A-Z]+/i.exec(reference)?.[0].toUpperCase();
  if (!letters) return -1;
  let result = 0;
  for (const letter of letters) result = result * 26 + letter.charCodeAt(0) - 64;
  const index = result - 1;
  if (index >= MAX_WORKSHEET_COLUMNS) {
    throw new SalaryAdjustmentError(
      "REAJUSTE_ROW_LIMIT_EXCEEDED",
      `A planilha ultrapassa o limite seguro de ${MAX_WORKSHEET_COLUMNS} colunas.`,
      [],
      413,
    );
  }
  return index;
}

function richText(source: string) {
  return Array.from(xmlElements(source, "t"), (node) => decodeXml(node.inner)).join("");
}

function sharedStrings(entries: Record<string, Uint8Array>) {
  const bytes = entries["xl/sharedStrings.xml"];
  if (!bytes) return [];
  const xml = xmlText(bytes, "xl/sharedStrings.xml");
  return Array.from(xmlElements(xml, "si"), (item) => richText(item.inner));
}

// Texto gigante trava a normalização por linha e a medição de altura no PDF.
function limitedText(value: string) {
  if (value.length > MAX_CELL_CHARS) {
    throw new SalaryAdjustmentError(
      "REAJUSTE_STRUCTURE_INVALID",
      `A planilha possui uma célula com mais de ${MAX_CELL_CHARS.toLocaleString("pt-BR")} caracteres.`,
    );
  }
  return value;
}

function cellValue(source: string, type: string | undefined, shared: string[]) {
  if (type === "inlineStr") return limitedText(richText(source));
  const raw = xmlElements(source, "v").next().value?.inner;
  if (!raw) return null;
  const value = limitedText(decodeXml(raw));
  if (type === "s") return limitedText(shared[Number(value)] ?? "");
  if (type === "str" || type === "e") return value;
  if (type === "b") return value === "1";
  if (/^0\d+$/.test(value)) return value;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : value;
}

function parseSheet(xml: string, shared: string[]) {
  const rows: unknown[][] = [];
  for (const element of xmlElements(xml, "row")) {
    const rowAttributes = attributes(element.attributes);
    const rowNumber = Number(rowAttributes.get("r"));
    if (!Number.isSafeInteger(rowNumber) || rowNumber < 1) continue;
    if (rowNumber > MAX_ROWS_PER_FILE) {
      throw new SalaryAdjustmentError(
        "REAJUSTE_ROW_LIMIT_EXCEEDED",
        `A planilha ultrapassa o limite seguro de ${MAX_ROWS_PER_FILE.toLocaleString("pt-BR")} linhas.`,
        [],
        413,
      );
    }
    const row: unknown[] = [];
    for (const cell of xmlElements(element.inner, "c")) {
      const cellAttributes = attributes(cell.attributes);
      const index = columnIndex(cellAttributes.get("r") ?? "");
      if (index < 0) continue;
      row[index] = cellValue(cell.inner, cellAttributes.get("t"), shared);
    }
    rows[rowNumber - 1] = row;
  }
  return rows;
}

function sheetPath(target: string) {
  const candidate = target.startsWith("/")
    ? target.slice(1)
    : `xl/${target}`;
  const segments = candidate.replaceAll("\\", "/").split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new SalaryAdjustmentError(
      "REAJUSTE_WORKBOOK_INVALID",
      "A planilha possui uma referência interna inválida.",
    );
  }
  return segments.join("/");
}

// A antecipação lê o mesmo arquivo duas vezes (bases e eventos); descompactar e interpretar uma vez basta.
const parsedSheets = new WeakMap<Buffer, PayrollWorkbookSheet[]>();

export function readPayrollWorkbookSheets(bytes: Buffer): PayrollWorkbookSheet[] {
  const cached = parsedSheets.get(bytes);
  if (cached) return cached;
  const entries: Record<string, Uint8Array> = Object.create(null);
  for (const [name, content] of Object.entries(unzipSync(bytes))) {
    const path = name.replaceAll("\\", "/");
    if (entries[path]) {
      throw new SalaryAdjustmentError(
        "REAJUSTE_WORKBOOK_INVALID",
        "A planilha possui nomes internos duplicados após normalização.",
      );
    }
    entries[path] = content;
  }
  const workbookXml = xmlText(entries["xl/workbook.xml"], "xl/workbook.xml");
  const relationsXml = xmlText(
    entries["xl/_rels/workbook.xml.rels"],
    "xl/_rels/workbook.xml.rels",
  );
  const relations = new Map<string, string>();
  for (const element of xmlElements(relationsXml, "Relationship")) {
    const relation = attributes(element.attributes);
    const id = relation.get("Id");
    const target = relation.get("Target");
    if (id && target) relations.set(id, sheetPath(target));
  }
  const shared = sharedStrings(entries);
  const sheets: PayrollWorkbookSheet[] = [];
  for (const element of xmlElements(workbookXml, "sheet")) {
    const sheet = attributes(element.attributes);
    const name = sheet.get("name");
    const relationId = sheet.get("r:id");
    const path = relationId ? relations.get(relationId) : undefined;
    if (!name || !path) continue;
    sheets.push({
      sheet: name,
      data: parseSheet(xmlText(entries[path], path), shared),
    });
  }
  if (sheets.length === 0) {
    throw new SalaryAdjustmentError(
      "REAJUSTE_WORKBOOK_INVALID",
      "A planilha XLSX não possui abas legíveis.",
    );
  }
  parsedSheets.set(bytes, sheets);
  return sheets;
}
