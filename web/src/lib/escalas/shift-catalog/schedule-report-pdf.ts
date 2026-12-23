import { readFile } from "node:fs/promises";
import { join } from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { EscalaError } from "../errors";
import type { ScheduleReport } from "./schedule-report";

export type ScheduleReportKind = "new-shifts" | "changes";

const width = 842,
  height = 595,
  margin = 28;
const textColor = rgb(0.12, 0.18, 0.26),
  blue = rgb(0.12, 0.27, 0.4),
  muted = rgb(0.3, 0.36, 0.43);
const softBlue = rgb(0.93, 0.95, 0.97),
  divider = rgb(0.85, 0.88, 0.91);
const titles: Record<ScheduleReportKind, string> = { "new-shifts": "Novas jornadas e turnos", changes: "Alterações de horário" };

type Column = { label: string; width: number };
const dateLabel = (date: string) => date.split("-").reverse().join("/");
const code = (value: string | null | undefined) => value ?? "sem código";
const duration = (minutes: number) => `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;

function wrap(font: PDFFont, characters: ReadonlySet<number>, value: string, size: number, maximum: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of value.normalize("NFC").trim().split(/\s+/)) {
    if ([...word].some(character => !characters.has(character.codePointAt(0) ?? 0))) {
      throw new EscalaError(422, "ESCALA_REPORT_FONT_UNSUPPORTED", "Um caractere do cadastro não pode ser impresso neste PDF. Confira o nome ou o cargo.");
    }
    const joined = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(joined, size) <= maximum) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const character of word) {
      if (font.widthOfTextAtSize(line + character, size) > maximum) {
        lines.push(line);
        line = "";
      }
      line += character;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function table(report: ScheduleReport, kind: ScheduleReportKind): { columns: Column[]; rows: string[][]; empty: string } {
  if (kind === "new-shifts")
    return {
      columns: [
        { label: "Código do turno", width: 100 },
        { label: "Turno", width: 240 },
        { label: "Jornada", width: 70 },
        { label: "Filiais", width: 160 },
        { label: "Colaboradores", width: 100 },
        { label: "A partir de", width: 116 },
      ],
      rows: report.newShifts.map(row => [code(row.code), row.clock, duration(row.minutes), row.branches.join(", "), String(row.people), dateLabel(row.since)]),
      empty: "Nenhuma jornada ou turno novo nos planejamentos escolhidos.",
    };
  return {
    columns: [
      { label: "Filial", width: 36 },
      { label: "Matrícula", width: 54 },
      { label: "Colaborador", width: 150 },
      { label: "Cargo", width: 108 },
      { label: "Código", width: 52 },
      { label: "Turno", width: 134 },
      { label: "Dia da alteração", width: 82 },
      { label: "Horário anterior", width: 170 },
    ],
    rows: report.changes.map(row => [
      row.branchCode,
      row.registration,
      row.name,
      row.role,
      code(row.code),
      row.clock,
      `${dateLabel(row.date)}${row.day ? ` (${row.day})` : ""}`,
      row.previousClock ? `${code(row.previousCode)} · ${row.previousClock}` : "sem referência da folha",
    ]),
    empty: "Nenhuma alteração de horário nos planejamentos escolhidos.",
  };
}

export async function exportScheduleReportPdf(report: ScheduleReport, kind: ScheduleReportKind): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  document.setTitle(`${titles[kind]} - ${report.month}`);
  document.registerFontkit(fontkit);
  const directory = join(process.cwd(), "node_modules/pdfjs-dist/standard_fonts");
  const [regularBytes, boldBytes] = await Promise.all([
    readFile(join(directory, "LiberationSans-Regular.ttf")),
    readFile(join(directory, "LiberationSans-Bold.ttf")),
  ]);
  const regular = await document.embedFont(regularBytes, { subset: true });
  const bold = await document.embedFont(boldBytes, { subset: true });
  const characters = new Set(regular.getCharacterSet());
  const lines = (value: string, size: number, maximum: number, font = regular) => wrap(font, characters, value, size, maximum);

  let page!: PDFPage;
  let y = 0;
  const write = (value: string, x: number, size: number, font = regular, color = textColor) => page.drawText(value, { x, y, size, font, color });
  const [year, month] = report.month.split("-");
  const sources = report.sources
    .map(
      source =>
        `Filial ${source.branchCode}${source.branchName ? ` - ${source.branchName}` : ""} (revisão ${source.revision}, ${source.published ? "publicada" : "rascunho"})`,
    )
    .join(" · ");
  const newPage = () => {
    page = document.addPage([width, height]);
    y = height - margin - 16;
    write(`${titles[kind]} · ${month}/${year}`, margin, 16, bold, blue);
    y -= 16;
    for (const line of lines(sources, 8, width - margin * 2)) {
      write(line, margin, 8, regular, muted);
      y -= 11;
    }
    y -= 8;
  };
  const drawTable = (columns: Column[], rows: string[][]) => {
    const heading = () => {
      page.drawRectangle({ x: margin, y: y - 5, width: width - margin * 2, height: 17, color: softBlue });
      let x = margin;
      for (const column of columns) {
        write(column.label, x + 3, 8, bold, blue);
        x += column.width;
      }
      y -= 18;
    };
    if (y < margin + 60) newPage();
    heading();
    for (const row of rows) {
      const cells = columns.map((column, index) => lines(row[index] ?? "", 8.5, column.width - 6));
      const rowHeight = Math.max(1, ...cells.map(cell => cell.length)) * 11 + 5;
      if (y - rowHeight < margin) {
        newPage();
        heading();
      }
      const top = y;
      let x = margin;
      for (const [index, cell] of cells.entries()) {
        y = top;
        for (const line of cell) {
          write(line, x + 3, 8.5);
          y -= 11;
        }
        x += columns[index]?.width ?? 0;
      }
      y = top - rowHeight;
      page.drawLine({ start: { x: margin, y: y + 9 }, end: { x: width - margin, y: y + 9 }, thickness: 0.5, color: divider });
    }
  };

  newPage();
  const content = table(report, kind);
  if (content.rows.length) drawTable(content.columns, content.rows);
  else {
    write(content.empty, margin, 10);
    y -= 20;
  }
  if (report.pending.length) {
    if (y < margin + 90) newPage();
    y -= 14;
    write("Pendências para conferir", margin, 11, bold, blue);
    y -= 18;
    drawTable(
      [
        { label: "Filial", width: 36 },
        { label: "Matrícula", width: 54 },
        { label: "Colaborador", width: 190 },
        { label: "Cargo", width: 130 },
        { label: "O que conferir", width: 376 },
      ],
      report.pending.map(row => [row.branchCode, row.registration, row.name, row.role, row.reason]),
    );
  }
  const pages = document.getPages();
  for (const [index, sheet] of pages.entries()) {
    sheet.drawText(`PerfectUtilitares | ${index + 1}/${pages.length}`, { x: margin, y: 14, size: 8, font: regular, color: muted });
  }
  return document.save();
}
