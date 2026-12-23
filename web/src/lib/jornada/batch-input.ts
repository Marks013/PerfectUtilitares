import JSZip from "jszip";
import { firstXlsxWorksheet, readXlsxXml } from "@/lib/spreadsheets/xlsx-worksheet";
import { unwrapCdata, xmlElements } from "@/lib/spreadsheets/xml-elements";
import {
  calcularDuracaoMinutos,
  parseHorario,
} from "./time";
import type {
  JornadaBatchConfig,
  JornadaBatchLine,
} from "./batch-types";

type ParsedSheet = {
  name: string;
  rows: unknown[][];
};

const TIME_TEXT_PATTERN = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?$/;
const GROUPED_HOUR_PATTERN = /\b(?:\d{1,2}[:hH]\d{2}(?::\d{2}(?:[.,]\d+)?)?|\d{3,4})\b/g;
const INDIVIDUAL_HOUR_COLUMNS = [8, 10, 11, 13];
const XLSX_TIME_ROUNDING_TOLERANCE_SECONDS = 1;
const MAX_XLSX_ROW_INDEX = 1_048_576;
const MAX_XLSX_COLUMN_INDEX = 16_384;
const MAX_PARSED_ROWS = 25_000;
const MAX_PARSED_CELLS = 250_000;

function decodeXml(value: string) {
  return unwrapCdata(value)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function getAttribute(value: string, name: string) {
  return new RegExp(`${name}="([^"]*)"`).exec(value)?.[1] ?? null;
}

function columnIndexFromReference(reference: string) {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/i.exec(reference);
  if (!match || Number(match[2]) > MAX_XLSX_ROW_INDEX) {
    throw new Error("A planilha contém uma referência de célula inválida.");
  }
  return match[1]
    .toUpperCase()
    .split("")
    .reduce((total, char) => total * 26 + char.charCodeAt(0) - 64, 0) - 1;
}

function findZipEntry(zip: JSZip, candidates: string[]) {
  const names = Object.keys(zip.files);
  return candidates.find((candidate) => names.includes(candidate));
}

function extractTextNodes(xml: string) {
  return Array.from(xmlElements(xml, "t"), (node) => decodeXml(node.inner)).join("");
}

function parseSharedStrings(xml: string | null) {
  return xml ? Array.from(xmlElements(xml, "si"), (item) => extractTextNodes(item.inner)) : [];
}

function parseCellValue(
  attributes: string,
  innerXml: string,
  sharedStrings: string[],
) {
  const type = getAttribute(attributes, "t");

  if (type === "inlineStr") {
    return extractTextNodes(innerXml).trim();
  }

  const value = xmlElements(innerXml, "v").next().value?.inner;
  if (!value) return "";

  const decoded = decodeXml(value).trim();
  if (type === "s") {
    return sharedStrings[Number(decoded)] ?? "";
  }

  const numeric = Number(decoded);
  return Number.isFinite(numeric) ? numeric : decoded;
}

function parseSheetXml(xml: string, sharedStrings: string[]): unknown[][] {
  const rows: unknown[][] = [];
  let rowCount = 0;
  let cellCount = 0;

  for (const element of xmlElements(xml, "row")) {
    if (++rowCount > MAX_PARSED_ROWS) {
      throw new Error("A planilha ultrapassa o limite de 25 mil linhas.");
    }
    const reference = getAttribute(element.attributes, "r");
    const rowNumber = reference === null ? rows.length + 1 : Number(reference);
    if (!Number.isSafeInteger(rowNumber) || rowNumber < 1 || rowNumber > MAX_XLSX_ROW_INDEX) {
      throw new Error("A planilha contém um índice de linha fora do limite do Excel.");
    }
    const row: unknown[] = [];

    for (const cell of xmlElements(element.inner, "c")) {
      if (++cellCount > MAX_PARSED_CELLS) {
        throw new Error("A planilha ultrapassa o limite de 250 mil células.");
      }
      const reference = getAttribute(cell.attributes, "r");
      const columnIndex = reference ? columnIndexFromReference(reference) : row.length;
      if (columnIndex >= MAX_XLSX_COLUMN_INDEX) {
        throw new Error("A planilha contém um índice de coluna fora do limite do Excel.");
      }
      row[columnIndex] = parseCellValue(cell.attributes, cell.inner, sharedStrings);
    }

    rows[rowNumber - 1] = row;
  }

  return rows;
}

export async function parseJornadaBatchXlsx(buffer: Buffer): Promise<ParsedSheet> {
  const zip = await JSZip.loadAsync(buffer);
  const { name, entry } = await firstXlsxWorksheet(zip);

  const sharedStringsEntry = findZipEntry(zip, [
    "xl/sharedStrings.xml",
    "xl\\sharedStrings.xml",
  ]);
  const sharedStringsXml = await readXlsxXml(
    sharedStringsEntry ? zip.file(sharedStringsEntry) : null,
  );
  const sharedStrings = parseSharedStrings(sharedStringsXml);
  const sheetXml = await readXlsxXml(entry);

  if (!sheetXml) {
    throw new Error("Não foi possível ler a primeira planilha do arquivo .xlsx.");
  }

  return {
    name,
    rows: parseSheetXml(sheetXml, sharedStrings),
  };
}

function formatMinuteOfDay(totalMinutes: number) {
  const nearestMinute = Math.round(totalMinutes);
  const distanceSeconds = Math.abs(totalMinutes - nearestMinute) * 60;
  let minute =
    distanceSeconds <= XLSX_TIME_ROUNDING_TOLERANCE_SECONDS
      ? nearestMinute
      : Math.floor(totalMinutes);

  if (minute >= 1440) minute = 1439;
  if (minute < 0) minute = 0;

  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(
    minute % 60,
  ).padStart(2, "0")}`;
}

function normalizeTimeText(value: string) {
  const match = TIME_TEXT_PATTERN.exec(value.trim());
  if (!match) return "";

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] ? Number(match[3]) : 0;
  const fraction = match[4] ? Number(`0.${match[4]}`) : 0;

  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59 || seconds > 59) {
    return "";
  }

  return formatMinuteOfDay(hours * 60 + minutes + (seconds + fraction) / 60);
}

export function normalizarHorarioLote(value: unknown): string {
  if (value == null) return "";

  if (value instanceof Date) {
    return formatMinuteOfDay(
      value.getHours() * 60 + value.getMinutes() + value.getSeconds() / 60,
    );
  }

  if (typeof value === "number") {
    if (value > 0 && value < 1) return formatMinuteOfDay(value * 1440);
    if (value >= 0 && value <= 23 && Number.isInteger(value)) {
      return `${String(value).padStart(2, "0")}:00`;
    }
  }

  const raw = String(value).trim();
  if (!raw) return "";

  if (raw.includes(":")) {
    return normalizeTimeText(raw);
  }

  const numeric = Number(raw.replace(",", "."));
  if (Number.isFinite(numeric)) {
    if (numeric > 0 && numeric < 1) return formatMinuteOfDay(numeric * 1440);
    if (numeric >= 0 && numeric <= 23 && Number.isInteger(numeric)) {
      return `${String(numeric).padStart(2, "0")}:00`;
    }
  }

  if (/^\d{3,4}$/.test(raw)) {
    const compact = raw.padStart(4, "0");
    const hours = Number(compact.slice(0, 2));
    const minutes = Number(compact.slice(2));
    if (hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59) {
      return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
    }
  }

  return "";
}

function getCellText(row: unknown[], index: number) {
  if (index < 0 || index >= row.length) return "";
  const value = row[index];
  return value == null ? "" : String(value).trim();
}

function extrairHorariosDoTexto(value: string) {
  return Array.from(value.matchAll(GROUPED_HOUR_PATTERN), ([raw]) =>
    normalizarHorarioLote(raw.replace(/[hH]/, ":")) || raw,
  );
}

// Palavra inteira: "JOSE DE QUADROS" é uma pessoa, não o cabeçalho "Quadro de Horários".
function isHeaderText(value: string) {
  const upper = value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toUpperCase().trim();
  return /\b(?:NOME|FUNCIONARIOS?|CARGOS?|HORARIOS?|MATRICULAS?|CODIGOS?)\b/.test(upper)
    || /^QUADRO\b|\bQUADRO DE (?:PESSOAL|COLABORADORES)\b/.test(upper);
}

function isTitleRow(nome: string, cargo: string) {
  if (!nome.trim()) return false;

  const upper = nome.toUpperCase();
  if (
    upper.includes("SUPERMERCADOS") ||
    upper.includes("LTDA") ||
    upper.includes("S/A") ||
    upper.includes("S.A.") ||
    /\bME\b/.test(upper) ||
    upper.includes("EIRELI") ||
    upper.includes("PLANALTO") ||
    upper.includes("PLANEJAMENTO") ||
    upper.includes("DEPARTAMENTO") ||
    upper.includes("SETOR") ||
    upper.includes("SEÇÃO") ||
    upper.includes("DIVISÃO")
  ) {
    return true;
  }

  return !cargo.trim() && nome.length > 40;
}

function readIndividualHours(row: unknown[]) {
  const horarios = INDIVIDUAL_HOUR_COLUMNS.map((column) => {
    const raw = row[column];
    return normalizarHorarioLote(raw) || getCellText(row, column);
  });
  const [firstIn, firstOut, secondIn, secondOut] = horarios;
  const marked = (values: string[]) => {
    // Entrada sem saída (ou o contrário) não pode virar uma jornada válida.
    const incomplete = [[0, 1], [2, 3]].some(([start, end]) => Boolean(values[start]) !== Boolean(values[end]));
    return { horarios: values.filter(Boolean), incomplete };
  };
  // The report can encode an unused period with two zero cells. A single
  // midnight marking remains part of its period.
  if (secondIn === "00:00" && secondOut === "00:00" && firstOut && firstOut !== "00:00") {
    return marked([firstIn, firstOut, "", ""]);
  }
  if (firstIn === "00:00" && firstOut === "00:00" && secondOut && secondOut !== "00:00") {
    return marked(["", "", secondIn, secondOut]);
  }
  return marked(horarios);
}

function readGroupedHours(row: unknown[], config: JornadaBatchConfig) {
  const text = getCellText(row, config.colunaHorariosAgrupados - 1);
  const label = text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toUpperCase().replace(/\s+/g, " ");
  if (/^(?:ENC(?:\s*[–—-]\s*SEM HORARIO FIXO)?|NAO SUBOR(?:DINADO|NIDADO) (?:A )?HORARIO)$/.test(label)) {
    return { text, horarios: ["00:00", "00:00"], malformed: false };
  }
  const horarios = text ? extrairHorariosDoTexto(text) : [];
  const remainder = text.replace(GROUPED_HOUR_PATTERN, "")
    .normalize("NFD").replace(/\p{Diacritic}/gu, "")
    .replace(/\b(?:as|a|ate|e)\b/gi, "").replace(/[\s/;,:–—-]+/g, "");
  return {
    text,
    horarios,
    malformed: Boolean(text) && (horarios.length === 0 || remainder !== ""),
  };
}

function isSaturdayRow(row: unknown[]) {
  const marker = getCellText(row, 7);
  return /s[áa]bado/i.test(marker);
}

function calculateScheduleDuration(horarios: string[]) {
  const parsed = horarios.map(parseHorario);
  if (parsed.some((value) => value == null)) return null;

  const times = parsed as number[];
  if (times.length === 2 && times[0] < times[1]) {
    return calcularDuracaoMinutos(times[0], times[1]);
  }

  if (
    times.length === 4 &&
    times[0] < times[1] &&
    times[1] <= times[2] &&
    times[2] < times[3]
  ) {
    return (
      calcularDuracaoMinutos(times[0], times[1]) +
      calcularDuracaoMinutos(times[2], times[3])
    );
  }

  return null;
}

export function lerLinhasParaValidacao(
  rows: unknown[][],
  config: JornadaBatchConfig,
): JornadaBatchLine[] {
  const linhas: JornadaBatchLine[] = [];
  let lastMatricula = "";
  let lastNome = "";
  let lastCargo = "";
  let lastDuration: number | null = null;

  rows.forEach((row, index) => {
    const numeroLinha = index + 1;
    if (numeroLinha < config.linhaInicio) return;

    const grouped = config.usarHorariosAgrupados
      ? readGroupedHours(row, config)
      : null;
    const individual = grouped ? null : readIndividualHours(row);
    const horarios = grouped ? grouped.horarios : individual?.horarios ?? [];
    const linha: JornadaBatchLine = {
      numeroLinha,
      matricula: getCellText(row, 0),
      nome: config.usarHorariosAgrupados ? "" : getCellText(row, 2),
      cargo: config.usarHorariosAgrupados ? "" : getCellText(row, 4),
      horarios,
      horariosOriginais: grouped ? grouped.text : horarios.join(" "),
      jornadaCompleta: horarios.join(" - "),
    };
    if (grouped?.malformed) {
      linha.erroEntrada = "Horário inválido. Informe as marcações completas ou identifique o colaborador como ENC.";
    } else if (horarios.length === 0) {
      linha.erroEntrada = "Horário não preenchido para este colaborador.";
    } else if (individual?.incomplete) {
      linha.erroEntrada = "Marcação incompleta. Informe a entrada e a saída de cada período.";
    }

    if (!config.usarHorariosAgrupados) {
      const hasRegularName =
        Boolean(linha.nome) &&
        !isHeaderText(linha.nome) &&
        !isTitleRow(linha.nome, linha.cargo);

      if (hasRegularName) {
        lastMatricula = linha.matricula;
        lastNome = linha.nome;
        lastCargo = linha.cargo;
        lastDuration = linha.erroEntrada ? null : calculateScheduleDuration(linha.horarios);
      }

      if (!linha.nome && isSaturdayRow(row)) {
        linha.linhaSabado = true;
        linha.matricula = lastMatricula;
        linha.nome = lastNome;
        linha.cargo = lastCargo ? `${lastCargo} - Sábado` : "Sábado";
        linha.jornadaReferenciaMinutos = lastDuration;
      }
    }

    if (config.usarHorariosAgrupados) {
      if (!linha.matricula || isHeaderText(linha.matricula)) return;
    } else {
      if (!linha.nome || isHeaderText(linha.nome)) return;
      if (isTitleRow(linha.nome, linha.cargo)) return;
    }

    linhas.push(linha);
  });

  return linhas;
}

