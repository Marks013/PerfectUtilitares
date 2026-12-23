// O leitor de XLSX monta uma matriz linhas x colunas até a última célula preenchida: um arquivo de
// 1 KB com A1 e XFD1048576 pede 17 bilhões de posições e derruba o processo.

const MAX_SHEET_ROWS = 1_048_576;
const MAX_SHEET_COLUMNS = 16_384;
const MAX_FILLED_AREA = 5_000_000;

const ROW_OR_CELL = /<(?:[\w.-]+:)?(row|c)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/g;
const ATTRIBUTE = /(?<![\w:.-])([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** Comentários, instruções e CDATA poderiam esconder células da conferência. Devolve null se não fecharem. */
function stripHidden(xml: string) {
  let result = "";
  let copied = 0;
  const opening = /<!--|<!\[CDATA\[|<\?/g;
  for (let match = opening.exec(xml); match; match = opening.exec(xml)) {
    const closing = match[0] === "<!--" ? "-->" : match[0] === "<?" ? "?>" : "]]>";
    const end = xml.indexOf(closing, match.index + match[0].length);
    if (end < 0) return null;
    result += xml.slice(copied, match.index);
    copied = end + closing.length;
    opening.lastIndex = copied;
  }
  return result + xml.slice(copied);
}

function referenceAttribute(attributes: string) {
  for (const match of attributes.matchAll(ATTRIBUTE)) {
    if (match[1] === "r") return match[2] ?? match[3];
  }
  return undefined;
}

/** Devolve o motivo da recusa de uma planilha, ou null quando ela pode ser lida. */
export function sheetBoundsProblem(source: string) {
  const xml = stripHidden(source);
  if (xml === null) return "há um trecho XML sem fechamento";

  let currentRow = 0;
  let currentColumn = 0;
  let filledRows = 0;
  let filledColumns = 0;

  ROW_OR_CELL.lastIndex = 0;
  for (let match = ROW_OR_CELL.exec(xml); match; match = ROW_OR_CELL.exec(xml)) {
    const reference = referenceAttribute(match[2]);
    if (match[1] === "row") {
      if (reference !== undefined && !/^[1-9]\d{0,6}$/.test(reference)) return "há um número de linha inválido";
      currentRow = reference === undefined ? currentRow + 1 : Number(reference);
      currentColumn = 0;
      if (currentRow > MAX_SHEET_ROWS) return "há uma linha além do limite do Excel";
      continue;
    }

    let row = currentRow;
    if (reference === undefined) {
      currentColumn += 1;
    } else {
      const parts = /^([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(reference);
      if (!parts) return "há uma referência de célula inválida";
      currentColumn = Array.from(parts[1].toUpperCase()).reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
      row = Math.max(currentRow, Number(parts[2]));
    }
    if (row > MAX_SHEET_ROWS || currentColumn > MAX_SHEET_COLUMNS) return "há uma célula além do limite do Excel";

    const empty = match[2].endsWith("/") || xml.startsWith("</", ROW_OR_CELL.lastIndex);
    if (empty) continue;
    filledRows = Math.max(filledRows, row);
    filledColumns = Math.max(filledColumns, currentColumn);
    if (filledRows * filledColumns > MAX_FILLED_AREA) return "a área preenchida (linhas x colunas) é grande demais";
  }
  return null;
}
