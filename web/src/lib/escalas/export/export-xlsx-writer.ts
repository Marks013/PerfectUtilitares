import { strToU8, zipSync } from "fflate";
import { escalaDuration } from "../presentation/presentation";
import { ROSTER_STATE_COLORS, rosterStateIndex } from "../presentation/roster-colors";

export type SpreadsheetCell = string | number | { value: number; format: "duration" | "decimal" | "date" } | { value: "F"; format: "holiday-rest" };
export type Worksheet = {
  name: string;
  rows: SpreadsheetCell[][];
  widths: number[];
  grid: boolean;
  identityColumns: number;
  filterRows?: number;
  hiddenLastColumn?: boolean;
};

/** Abas com XML próprio, depois das abas em tabela. */
export type ExtraSheet = { name: string; xml: string; hidden?: boolean; definedNames?: Record<string, string> };
export type ExtraSheets = (styles: string) => { styles: string; sheets: ExtraSheet[] };

const HEADER_ROW = 4;
const STYLES =
  '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="2"><font><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/><family val="2"/></font><font><b/><sz ' +
  'val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="7"><fill>' +
  '<patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill ' +
  'patternType="solid"><fgColor rgb="FF243B53"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill ' +
  'patternType="solid"><fgColor rgb="FFF5F7FA"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill ' +
  'patternType="solid"><fgColor rgb="FFE4E9F7"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill ' +
  'patternType="solid"><fgColor rgb="FFF9E7E7"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill ' +
  'patternType="solid"><fgColor rgb="FFE9EEF4"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2">' +
  '<border/><border><left style="thin"><color rgb="FFD1D9E3"/></left><right style="thin"><color rgb="FFD1D9E3"/></right>' +
  '<top style="thin"><color rgb="FFD1D9E3"/></top><bottom style="thin"><color rgb="FFD1D9E3"/></bottom></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="8"><xf ' +
  'numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" ' +
  'applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" ' +
  'xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="3" ' +
  'borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" ' +
  'fillId="4" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
  '<xf numFmtId="0" fontId="0" fillId="5" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" ' +
  'vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="6" borderId="1" xfId="0" applyAlignment="1">' +
  '<alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" ' +
  'xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs><cellStyles ' +
  'count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
const REPORT_STYLES = STYLES.replace('<fonts count="2">', '<fonts count="3">')
  .replace("</fonts>", '<font><b/><sz val="10"/><color rgb="FF243B53"/><name val="Calibri"/><family val="2"/></font></fonts>')
  .replace('<cellXfs count="8">', '<cellXfs count="11">')
  .replace('<xf numFmtId="0" fontId="0" fillId="4"', '<xf numFmtId="0" fontId="2" fillId="4"')
  .replace(
    "</cellXfs>",
    '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
      '<xf numFmtId="0" fontId="2" fillId="6" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
      '<xf numFmtId="0" fontId="2" fillId="6" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs>',
  );
const TYPED_STYLES = REPORT_STYLES.replace(
  '<fonts count="3">',
  '<numFmts count="3"><numFmt numFmtId="164" formatCode="[h]:mm"/><numFmt numFmtId="165" formatCode="#,##0.00"/><numFmt numFmtId="166" formatCode="dd/mm/yyyy"/></numFmts><fonts count="3">',
)
  .replace('<cellXfs count="11">', '<cellXfs count="20">')
  .replace(
    "</cellXfs>",
    [164, 165, 1]
      .flatMap(numFmtId =>
        [0, 3].map(
          fillId =>
            `<xf numFmtId="${numFmtId}" fontId="0" fillId="${fillId}" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center" wrapText="1"/></xf>`,
        ),
      )
      .join("") +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
      [0, 3]
        .map(
          fillId =>
            `<xf numFmtId="166" fontId="0" fillId="${fillId}" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>`,
        )
        .join("") +
      "</cellXfs>",
  );
const ROSTER_STYLES = TYPED_STYLES.replace('<fills count="7">', `<fills count="${7 + ROSTER_STATE_COLORS.length}">`)
  .replace(
    "</fills>",
    `${ROSTER_STATE_COLORS.map(color => `<fill><patternFill patternType="solid"><fgColor rgb="FF${color.slice(1)}"/><bgColor indexed="64"/></patternFill></fill>`).join("")}</fills>`,
  )
  .replace('<cellXfs count="20">', `<cellXfs count="${20 + ROSTER_STATE_COLORS.length}">`)
  .replace(
    "</cellXfs>",
    `${ROSTER_STATE_COLORS.map((_, index) => `<xf numFmtId="0" fontId="0" fillId="${7 + index}" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>`).join("")}</cellXfs>`,
  );

export function column(index: number) {
  let name = "";
  for (let number = index + 1; number > 0; number = Math.floor((number - 1) / 26)) name = String.fromCharCode(65 + ((number - 1) % 26)) + name;
  return name;
}

const XML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

// Caracteres que o XML 1.0 não aceita, inclusive metades soltas de um par substituto.
const XML_INVALID = /[^\t\n\r\u{20}-\u{d7ff}\u{e000}-\u{fffd}\u{10000}-\u{10ffff}]/gu;

export function xml(value: unknown) {
  return String(value ?? "")
    .replace(XML_INVALID, "")
    .replace(/[&<>"']/g, character => XML_ENTITIES[character] ?? character);
}

export const dateCell = (date: string): SpreadsheetCell => ({ value: Date.parse(`${date}T00:00:00Z`) / 86400000 + 25569, format: "date" });
export const durationCell = (text: string): SpreadsheetCell => {
  const clock = /^(\d+):([0-5]\d)$/.exec(text);
  return clock ? { value: (Number(clock[1]) * 60 + Number(clock[2])) / 1440, format: "duration" } : text;
};
export const decimalCell = (value: number): SpreadsheetCell => ({ value, format: "decimal" });
export const approvedHolidayRestCell: SpreadsheetCell = { value: "F", format: "holiday-rest" };
const spreadsheetValue = (cell: SpreadsheetCell) => (typeof cell === "object" ? cell.value : cell);
const reportPeriod = (value: string) => value.replace(/(\d{4})-(\d{2})-(\d{2})/g, "$3/$2/$1");
export const spreadsheetText = (cell: SpreadsheetCell): string =>
  typeof cell !== "object"
    ? String(cell)
    : cell.format === "holiday-rest"
      ? cell.value
      : cell.format === "duration"
        ? escalaDuration(Math.round(cell.value * 1440))
        : cell.format === "date"
          ? reportPeriod(new Date((cell.value - 25569) * 86400000).toISOString().slice(0, 10))
          : cell.value.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Largura aproximada em Calibri, medida em dígitos (a unidade da largura de coluna). */
const characterUnits = (character: string) =>
  /[\s.,:;|/()'·\-IJijlft]/u.test(character)
    ? 0.6
    : /[MWmw@%]/u.test(character)
      ? 1.7
      : /[A-ZÀ-Þ]/u.test(character)
        ? 1.15
        : /[^\u0020-\u00ff]/u.test(character)
          ? 2
          : 1;

// Folga pequena de propósito: superestimar dobra a altura de linhas que cabem em uma só.
function spreadsheetLines(text: string, width: number): number {
  return text
    .split("\n")
    .reduce(
      (count, line) => count + Math.max(1, Math.ceil([...line].reduce((units, character) => units + characterUnits(character), 0) / Math.max(1, width - 0.5))),
      0,
    );
}

function sheet({ rows, widths, grid, identityColumns, filterRows = rows.length, hiddenLastColumn }: Worksheet) {
  const header = HEADER_ROW,
    last = `${column(widths.length - 1)}${rows.length}`;
  const visibleWidths = hiddenLastColumn ? widths.slice(0, -1) : widths;
  const lastVisible = column(visibleWidths.length - 1);
  const columns = widths
    .map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"${index >= visibleWidths.length ? ' hidden="1"' : ""}/>`)
    .join("");
  const merges = [1, 2, 3].map(row => `A${row}:${lastVisible}${row}`);
  if (filterRows < rows.length) merges.push(`A${filterRows + 1}:E${filterRows + 1}`);
  const firstDataCell = `A${header + 1}`;
  const view = grid
    ? `<pane ySplit="${header}" topLeftCell="${firstDataCell}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="${firstDataCell}" sqref="${firstDataCell}"/>`
    : '<selection activeCell="A1" sqref="A1"/>';
  const body = rows
    .map((row, index) => {
      const appendixTitle = index === filterRows;
      const appendixHeader = filterRows < rows.length && index === filterRows + 1;
      const gridRow = grid && index < filterRows;
      const dayCell = (cell: number) => gridRow && cell >= identityColumns;
      const title = index < 3 || appendixTitle;
      const titleWidths = appendixTitle ? visibleWidths.slice(0, 5) : visibleWidths;
      const available = title ? titleWidths.reduce((sum, width) => sum + width, 0) - 2 : 0;
      const lines = Math.max(
        1,
        ...row
          .slice(0, visibleWidths.length)
          .map((value, cell) =>
            index === header - 1 && grid && cell >= identityColumns
              ? spreadsheetText(value).split("\n").length
              : spreadsheetLines(spreadsheetText(value), title ? available : widths[cell]),
          ),
      );
      const height =
        index < 2
          ? Math.max(20, lines * 13 + 4)
          : index === 2
            ? Math.max(22, lines * 13 + 4)
            : index === header - 1
              ? Math.max(42, lines * 14 + 10)
              : Math.min(409, Math.max(22, lines * 13 + 6));
      return `<row r="${index + 1}" ht="${height}" customHeight="1">${row
        .map((value, cell) => {
          const raw = spreadsheetValue(value);
          const style = title
            ? index === 0 || appendixTitle
              ? 8
              : 17
            : index === header - 1 || appendixHeader
              ? dayCell(cell)
                ? 10
                : 1
              : typeof value === "object"
                ? value.format === "holiday-rest"
                  ? 20 + rosterStateIndex(value.value, true)
                  : (value.format === "duration" ? 11 : value.format === "decimal" ? 13 : 18) + (index % 2 ? 0 : 1)
                : typeof raw === "number"
                  ? 15 + (index % 2 ? 0 : 1)
                  : dayCell(cell)
                    ? 20 + rosterStateIndex(String(value))
                    : index % 2
                      ? 2
                      : 3;
          const text = `<t xml:space="preserve">${xml(raw)}</t>`;
          return typeof raw === "number"
            ? `<c r="${column(cell)}${index + 1}" s="${style}"><v>${raw}</v></c>`
            : `<c r="${column(cell)}${index + 1}" s="${style}" t="inlineStr"><is>${text}</is></c>`;
        })
        .join("")}</row>`;
    })
    .join("");
  const mergeCells = merges.map(range => `<mergeCell ref="${range}"/>`).join("");
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:${last}"/><sheetViews>` +
    `<sheetView workbookViewId="0" showGridLines="0" zoomScale="${grid ? 85 : 90}" zoomScaleNormal="100">${view}</sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="22"/><cols>${columns}</cols><sheetData>${body}</sheetData>` +
    `<autoFilter ref="A${header}:${lastVisible}${filterRows}"/><mergeCells count="${merges.length}">${mergeCells}</mergeCells>` +
    '<printOptions horizontalCentered="1"/><pageMargins left="0.25" right="0.25" top="0.4" bottom="0.4" header="0.15" footer="0.15"/>' +
    '<pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>' +
    "<headerFooter><oddFooter>&amp;LPerfectUtilitares&amp;RPágina &amp;P de &amp;N</oddFooter></headerFooter></worksheet>"
  );
}

export function writeWorkbook(sheets: Worksheet[], extra?: ExtraSheets): Uint8Array {
  const appendix = extra?.(ROSTER_STYLES);
  const extraSheets = appendix?.sheets ?? [];
  const names = [...sheets.map(entry => ({ name: entry.name, hidden: false })), ...extraSheets];
  const extraNames = extraSheets
    .map((entry, index) =>
      Object.entries(entry.definedNames ?? {})
        .map(([key, value]) => `<definedName name="${key}" localSheetId="${sheets.length + index}">${xml(`'${entry.name}'!${value}`)}</definedName>`)
        .join(""),
    )
    .join("");
  const definedNames =
    sheets
      .map((entry, index) => {
        const name = `'${entry.name}'`;
        const lastVisible = column(entry.widths.length - (entry.hiddenLastColumn ? 2 : 1));
        const last = `$${lastVisible}$${entry.rows.length}`;
        const filter = `$${lastVisible}$${entry.filterRows ?? entry.rows.length}`;
        return (
          `<definedName name="_xlnm.Print_Area" localSheetId="${index}">${name}!$A$1:${last}</definedName>` +
          `<definedName name="_xlnm._FilterDatabase" localSheetId="${index}" hidden="1">${name}!$A$${HEADER_ROW}:${filter}</definedName>`
        );
      })
      .join("") + extraNames;
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default ` +
        `Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ` +
        `ContentType="application/xml"/>${names
          .map(
            (_, index) =>
              `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ` +
              `ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
          )
          .join("")}` +
        `<Override PartName="/xl/workbook.xml" ` +
        `ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override ` +
        `PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `</Types>`,
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ),
    "xl/workbook.xml": strToU8(
      `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews>` +
        `<sheets>${names.map((entry, index) => `<sheet name="${entry.name}" sheetId="${index + 1}"${entry.hidden ? ' state="hidden"' : ""} r:id="rId${index + 1}"/>`).join("")}` +
        `</sheets><definedNames>${definedNames}</definedNames></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<?xml version="1.0"?><Relationships ` +
        `xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names
          .map(
            (_, index) =>
              `<Relationship Id="rId${index + 1}" ` +
              `Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ` +
              `Target="worksheets/sheet${index + 1}.xml"/>`,
          )
          .join("")}` +
        `<Relationship Id="rId${names.length + 1}" ` +
        `Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ),
    "xl/styles.xml": strToU8(appendix?.styles ?? ROSTER_STYLES),
  };
  for (const [index, entry] of sheets.entries()) files[`xl/worksheets/sheet${index + 1}.xml`] = strToU8(sheet(entry));
  for (const [index, entry] of extraSheets.entries()) files[`xl/worksheets/sheet${sheets.length + index + 1}.xml`] = strToU8(entry.xml);
  return zipSync(files, { level: 6 });
}
