// O leitor de XLSX monta uma matriz linhas x colunas até a última célula preenchida: um arquivo de
// 1 KB com A1 e XFD1048576 pede 17 bilhões de posições e derruba o processo.

const MAX_SHEET_ROWS = 1_048_576;
const MAX_SHEET_COLUMNS = 16_384;
const MAX_FILLED_AREA = 5_000_000;

const ROW_OR_CELL = /^<(?:[\w.-]+:)?(row|c)(?=[\s/>])/;
// Fim de uma marcação: um ">" fora de um valor entre aspas. Sem repetição ambígua.
const TAG_END = /[^"'>]*(?:(?:"[^"]*"|'[^']*')[^"'>]*)*>/y;
// O leitor ignora o prefixo do nome: "x:r" vale como "r" (menos a declaração "xmlns:r").
const REFERENCE = /(?<![\w.-])(?<!xmlns:)r\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const HIDDEN = [
  ["<![CDATA[", "]]>"],
  ["<!--", "-->"],
  ["<?", "?>"],
] as const;

/**
 * Percorre as marcações como o leitor: comentário, instrução e CDATA só começam fora de uma marcação;
 * dentro de um atributo, "<!--" é texto comum. Entrega null quando um trecho não fecha.
 */
function* markup(xml: string): Generator<{ tag: string; end: number } | null, void> {
  for (let at = xml.indexOf("<"); at >= 0; ) {
    const special = xml[at + 1] === "!" || xml[at + 1] === "?";
    const hidden = special ? HIDDEN.find(([opening]) => xml.startsWith(opening, at)) : undefined;
    let next: number;
    if (hidden) {
      const end = xml.indexOf(hidden[1], at);
      if (end < 0) {
        yield null;
        return;
      }
      next = end + hidden[1].length;
    } else {
      TAG_END.lastIndex = at + 1;
      if (!TAG_END.test(xml)) {
        yield null;
        return;
      }
      next = TAG_END.lastIndex;
      yield { tag: xml.slice(at, next), end: next };
    }
    at = xml.indexOf("<", next);
  }
}

/** Devolve o motivo da recusa de uma planilha, ou null quando ela pode ser lida. */
export function sheetBoundsProblem(xml: string) {
  let currentRow = 0;
  let currentColumn = 0;
  let filledRows = 0;
  let filledColumns = 0;

  for (const item of markup(xml)) {
    if (item === null) return "há um trecho XML sem fechamento";
    const element = ROW_OR_CELL.exec(item.tag)?.[1];
    if (!element) continue;
    // Uma marcação pode trazer mais de uma referência: vale a pior delas.
    const references: string[] = [];
    REFERENCE.lastIndex = 0;
    for (let found = REFERENCE.exec(item.tag); found; found = REFERENCE.exec(item.tag)) references.push(found[1] ?? found[2]);
    if (element === "row") {
      if (references.some(reference => !/^[1-9]\d{0,6}$/.test(reference))) return "há um número de linha inválido";
      currentRow = references.length ? Math.max(...references.map(Number)) : currentRow + 1;
      currentColumn = 0;
      if (currentRow > MAX_SHEET_ROWS) return "há uma linha além do limite do Excel";
      continue;
    }

    let row = currentRow;
    let column = 0;
    for (const reference of references) {
      const parts = /^([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(reference);
      if (!parts) return "há uma referência de célula inválida";
      column = Math.max(
        column,
        Array.from(parts[1].toUpperCase()).reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0),
      );
      row = Math.max(row, Number(parts[2]));
    }
    currentColumn = references.length ? column : currentColumn + 1;
    if (row > MAX_SHEET_ROWS || currentColumn > MAX_SHEET_COLUMNS) return "há uma célula além do limite do Excel";

    const empty = item.tag.endsWith("/>") || xml.startsWith("</", item.end);
    if (empty) continue;
    filledRows = Math.max(filledRows, row);
    filledColumns = Math.max(filledColumns, currentColumn);
    if (filledRows * filledColumns > MAX_FILLED_AREA) return "a área preenchida (linhas x colunas) é grande demais";
  }
  return null;
}
