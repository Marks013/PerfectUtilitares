import { parse as parseCsv } from "csv-parse/sync";
import JSZip from "jszip";
import { readSheet } from "read-excel-file/node";
import { z } from "zod";
import { prepareXlsxArchive } from "@/lib/spreadsheets/xlsx-security";
import { firstXlsxWorksheet, parseXlsxXml, readXlsxXml } from "@/lib/spreadsheets/xlsx-worksheet";
import { formatCodigoJornada, invalidCodigoJornada, numericCodigoJornada } from "./code-format";
import {
  normalizarHorarios,
  validarHorariosNormalizados,
} from "./horario-normalizer";

type CodigoImportOrigem = "XLSX" | "CSV" | "JSON";

type CodigoImportRow = {
  codigo: string;
  horariosOriginal: string;
  horariosNormalizado: string;
  origem: CodigoImportOrigem;
  linha: number;
};

type CodigoImportLineError = {
  linha: number;
  mensagem: string;
  valor?: unknown;
};

export type CodigoImportParseResult = {
  totalLido: number;
  importaveis: CodigoImportRow[];
  ignorados: number;
  erros: CodigoImportLineError[];
};

const codigoInputSchema = z.object({
  codigo: z.coerce.string().trim().min(1, "Código obrigatório"),
  horariosOriginal: z.coerce.string().trim().min(1, "Horários obrigatórios"),
});

function isEmpty(value: unknown): boolean {
  return value == null || String(value).trim() === "";
}

function valueToString(value: unknown): string {
  if (value == null) {
    return "";
  }

  if (typeof value === "number" && Number.isInteger(value)) {
    return String(value);
  }

  return String(value).trim();
}

function isHeaderRow(codigo: string, horarios: string): boolean {
  const left = codigo
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
  const right = horarios
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();

  return (
    (left === "horario" || left === "codigo") &&
    (right === "descricao" || right === "horarios" || right === "jornada")
  );
}

function toImportRow(
  rawCodigo: unknown,
  rawHorarios: unknown,
  origem: CodigoImportOrigem,
  linha: number,
): { row?: CodigoImportRow; ignored?: true; error?: CodigoImportLineError } {
  if (isEmpty(rawCodigo) && isEmpty(rawHorarios)) {
    return { ignored: true };
  }

  const codigo = valueToString(rawCodigo);
  const horariosOriginal = valueToString(rawHorarios);

  if (isHeaderRow(codigo, horariosOriginal)) {
    return { ignored: true };
  }

  const parsed = codigoInputSchema.safeParse({ codigo, horariosOriginal });
  if (!parsed.success) {
    return {
      error: {
        linha,
        mensagem: parsed.error.issues.map((issue) => issue.message).join("; "),
        valor: [rawCodigo, rawHorarios],
      },
    };
  }

  const horariosNormalizado = normalizarHorarios(parsed.data.horariosOriginal);
  const validacao = validarHorariosNormalizados(horariosNormalizado);

  if (!validacao.valido) {
    return {
      error: {
        linha,
        mensagem: validacao.mensagem,
        valor: parsed.data,
      },
    };
  }
  if (!numericCodigoJornada.test(parsed.data.codigo)) {
    return { error: { linha, mensagem: invalidCodigoJornada, valor: parsed.data } };
  }

  return {
    row: {
      codigo: formatCodigoJornada(parsed.data.codigo),
      horariosOriginal: parsed.data.horariosOriginal,
      horariosNormalizado,
      origem,
      linha,
    },
  };
}

function collectRows(
  rows: unknown[][],
  origem: CodigoImportOrigem,
  invalidCodes: ReadonlySet<number> = new Set(),
): CodigoImportParseResult {
  const result: CodigoImportParseResult = {
    totalLido: rows.length,
    importaveis: [],
    ignorados: 0,
    erros: [],
  };

  rows.forEach((row, index) => {
    const linha = index + 1;
    if (invalidCodes.has(linha)) {
      result.erros.push({ linha, mensagem: "Formate o código como texto e informe o valor exibido no Excel." });
      return;
    }
    const parsed = toImportRow(row[0], row[1], origem, linha);

    if (parsed.row) {
      result.importaveis.push(parsed.row);
    } else if (parsed.ignored) {
      result.ignorados += 1;
    } else if (parsed.error) {
      result.erros.push(parsed.error);
    }
  });

  return result;
}

export async function parseCodigoXlsxBuffer(
  buffer: Buffer,
): Promise<CodigoImportParseResult> {
  const archive = prepareXlsxArchive(buffer, { maxEntryUncompressedBytes: 16 * 1024 * 1024, maxTotalUncompressedBytes: 64 * 1024 * 1024 });
  const zip = await JSZip.loadAsync(archive);
  const { entry } = await firstXlsxWorksheet(zip);
  const [sheet, styles, rows] = await Promise.all([
    readXlsxXml(entry),
    readXlsxXml(zip.file("xl/styles.xml")),
    readSheet(archive),
  ]);
  const styleXml = styles && parseXlsxXml(styles);
  const customFormats = new Map(styleXml ? Array.from(styleXml.getElementsByTagNameNS("*", "numFmt"),
    (element) => [element.getAttribute("numFmtId"), element.getAttribute("formatCode")] as const,
  ) : []);
  const cellStyles = styleXml ? styleXml.getElementsByTagNameNS("*", "cellXfs").item(0)
    ?.getElementsByTagNameNS("*", "xf") : null;

  const invalidCodes = new Set<number>();
  for (const cell of Array.from(parseXlsxXml(sheet ?? "").getElementsByTagNameNS("*", "c"))) {
    const reference = /^A([1-9]\d*)$/.exec(cell.getAttribute("r") ?? "");
    const type = cell.getAttribute("t");
    if (!reference || (type && type !== "n")) continue;

    const linha = Number(reference[1]);
    const row = rows[linha - 1];
    const raw = cell.getElementsByTagNameNS("*", "v").item(0)?.textContent?.trim();
    if (!row || !raw) continue;

    const style = cell.getAttribute("s");
    const formatId = style === null ? "0" : cellStyles?.item(Number(style))?.getAttribute("numFmtId");
    const format = formatId === "0" ? "General" : formatId === "1" ? "0" : customFormats.get(formatId ?? null);
    const value = Number(raw);
    if (!Number.isInteger(value) || Math.abs(value) > 999_999_999_999_999 ||
        !(format?.toLowerCase() === "general" || /^0{1,60}$/.test(format ?? ""))) {
      invalidCodes.add(linha);
      continue;
    }

    const digits = String(Math.abs(value));
    row[0] = `${value < 0 ? "-" : ""}${digits.padStart(format?.toLowerCase() === "general" ? 0 : format?.length ?? 0, "0")}`;
  }
  return collectRows(rows, "XLSX", invalidCodes);
}

export function parseCodigoCsvBuffer(buffer: Buffer): CodigoImportParseResult {
  const records = parseCsv(buffer.toString("utf8"), {
    bom: true,
    delimiter: [",", ";", "\t"],
    relax_column_count: true,
    skip_empty_lines: false,
    trim: true,
  }) as unknown[][];

  return collectRows(records, "CSV");
}

function parseCodigoJsonBuffer(buffer: Buffer): CodigoImportParseResult {
  // Windows editors save JSON with a byte order mark, which JSON.parse rejects.
  return parseCodigoJson(JSON.parse(buffer.toString("utf8").replace(/^\uFEFF/, "")));
}

export function parseCodigoJson(payload: unknown): CodigoImportParseResult {
  const rows: unknown[][] = [];

  if (Array.isArray(payload)) {
    payload.forEach((item) => {
      if (Array.isArray(item)) {
        rows.push([item[0], item[1]]);
        return;
      }

      if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        rows.push([
          record.codigo,
          record.horariosOriginal ?? record.horarios ?? record.descricao,
        ]);
      }
    });
  } else if (payload && typeof payload === "object") {
    Object.entries(payload as Record<string, unknown>).forEach(
      ([horarios, codigo]) => {
        rows.push([codigo, horarios]);
      },
    );
  }

  return collectRows(rows, "JSON");
}

export async function parseCodigoImportBuffer(
  buffer: Buffer,
  fileName: string,
): Promise<CodigoImportParseResult> {
  const lowerName = fileName.toLowerCase();

  if (lowerName.endsWith(".xlsx")) {
    return parseCodigoXlsxBuffer(buffer);
  }

  if (lowerName.endsWith(".csv")) {
    return parseCodigoCsvBuffer(buffer);
  }

  if (lowerName.endsWith(".json")) {
    return parseCodigoJsonBuffer(buffer);
  }

  throw new Error("Formato não suportado. Use .xlsx, .csv ou .json");
}
