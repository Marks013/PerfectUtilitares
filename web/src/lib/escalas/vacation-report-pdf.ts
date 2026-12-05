import { readFile } from "node:fs/promises";
import { join } from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, rgb, type PDFFont } from "pdf-lib";
import { EscalaError } from "./errors";
import { sortEmployees } from "./order";
import { buildEscalaSchedule } from "./presentation";
import type { EscalaEmployee, EscalaWorkspace } from "./types";
import { buildVacationAdvice } from "./vacation-advice";

const width = 595, height = 842, margin = 34, contentWidth = width - margin * 2;
const textColor = rgb(0.12, 0.18, 0.26);
const blue = rgb(0.12, 0.27, 0.4);
const divider = rgb(0.85, 0.88, 0.91);

function dateLabel(date: string) {
  return date.split("-").reverse().join("/");
}

function lineWrapper(font: PDFFont) {
  const characters = new Set(font.getCharacterSet());
  return (value: string, size: number, maxWidth: number) => {
    const words = value.normalize("NFC").trim().split(/\s+/);
    const lines: string[] = [];
    let line = "";
    for (const word of words) {
      if ([...word].some(character => !characters.has(character.codePointAt(0) ?? 0))) {
        throw new EscalaError(422, "ESCALA_VACATION_FONT_UNSUPPORTED", "Um caractere do cadastro não pode ser impresso neste PDF. Confira o nome ou solicite suporte.");
      }
      const joined = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(joined, size) <= maxWidth) {
        line = joined;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const character of word) {
        if (font.widthOfTextAtSize(line + character, size) > maxWidth) {
          lines.push(line);
          line = "";
        }
        line += character;
      }
    }
    if (line) lines.push(line);
    return lines;
  };
}

/** Use the exact people and dates visible in the saved time-off grid. */
export async function exportVacationReportPdf(workspace: EscalaWorkspace, durationDays: number): Promise<Uint8Array> {
  const { input, revision, status } = workspace;
  const roster = buildEscalaSchedule(input, workspace.workforce?.openEndedAbsenceEmployeeIds, status === "PUBLISHED");
  const firstDate = roster.dates[0];
  const lastDate = roster.dates.at(-1);
  if (!firstDate || !lastDate || !roster.restPeople.length) {
    throw new EscalaError(409, "ESCALA_VACATION_ROSTER_REQUIRED", "Abra uma escala salva com equipe e dias de folga para gerar a consulta de férias.");
  }
  const sectors = new Map<string, EscalaEmployee[]>();
  for (const employee of sortEmployees(roster.restPeople.map(person => person.employee))) {
    const group = sectors.get(employee.sector) ?? [];
    group.push(employee);
    sectors.set(employee.sector, group);
  }
  const document = await PDFDocument.create();
  document.setTitle("Consulta de início de férias");
  document.registerFontkit(fontkit);
  const directory = join(process.cwd(), "node_modules/pdfjs-dist/standard_fonts");
  const [regularBytes, boldBytes] = await Promise.all([
    readFile(join(directory, "LiberationSans-Regular.ttf")), readFile(join(directory, "LiberationSans-Bold.ttf")),
  ]);
  const regular = await document.embedFont(regularBytes, { subset: true });
  const bold = await document.embedFont(boldBytes, { subset: true });
  const wrap = lineWrapper(regular), wrapBold = lineWrapper(bold);
  const branch = input.branchName?.trim() ? `Filial ${input.branchCode} - ${input.branchName}` : `Filial ${input.branchCode}`;
  const period = `${dateLabel(firstDate)} a ${dateLabel(lastDate)} · ${durationDays} ${durationDays === 1 ? "dia" : "dias"} de férias`;
  const source = `Revisão ${revision} · ${status === "PUBLISHED" ? "Publicada" : "Rascunho salvo"}`;

  let page = document.addPage([width, height]);
  let y = 0;
  const text = (value: string, size: number, font: PDFFont, color = textColor, x = margin) => {
    page.drawText(value, { x, y, size, font, color });
    y -= size + 4;
  };
  const pageHeading = () => {
    y = height - margin - 14;
    text("Consulta de início de férias", 20, bold, blue);
    for (const line of wrapBold(branch, 11, contentWidth)) text(line, 11, bold);
    text(period, 10, regular);
    text(source, 9, regular);
    y -= 4;
    text("Sugestões com base nas folgas e nos feriados da escala. Consulta orientativa.", 9, regular);
    text("Se as férias ultrapassarem o fim do período, confira também a escala seguinte.", 9, regular);
    y -= 12;
  };

  const sectorHeading = (lines: string[]) => {
    const bandHeight = lines.length * 15 + 8;
    page.drawRectangle({ x: margin, y: y - bandHeight + 11, width: contentWidth, height: bandHeight, color: rgb(0.91, 0.94, 0.97) });
    for (const line of lines) text(line, 11, bold, blue, margin + 8);
    y -= 10;
  };

  pageHeading();
  for (const [sector, employees] of sectors) {
    const heading = wrapBold(sector, 11, contentWidth - 16);
    for (const [index, employee] of employees.entries()) {
      const advice = buildVacationAdvice(input, employee, durationDays);
      const suggestions = advice.filter(day => day.status === "suggested");
      const startDates = suggestions.map(day => dateLabel(day.date).slice(0, 5)).join(", ");
      const beyondCalendar = advice.filter(day => !day.endDate).length;
      const limitNote = beyondCalendar === 1 ? "1 data com término fora do calendário disponível."
        : `${beyondCalendar} datas com término fora do calendário disponível.`;
      const name = wrapBold(`${employee.registration} - ${employee.name}`, 10, contentWidth);
      const dates = wrap(startDates || "Sem datas sugeridas neste período.", 9, contentWidth);
      if (beyondCalendar > 0) dates.push(...wrap(limitNote, 9, contentWidth));
      const rowHeight = name.length * 14 + dates.length * 13 + 8;
      const headingHeight = index === 0 ? heading.length * 15 + 10 : 0;
      if (y - rowHeight - headingHeight < margin) {
        page = document.addPage([width, height]);
        pageHeading();
        if (index > 0) sectorHeading(wrapBold(`${sector} (continuação)`, 11, contentWidth - 16));
      }
      if (index === 0) sectorHeading(heading);
      for (const line of name) text(line, 10, bold);
      for (const line of dates) text(line, 9, regular);
      page.drawLine({ start: { x: margin, y: y + 4 }, end: { x: width - margin, y: y + 4 }, thickness: 0.5, color: divider });
      y -= 8;
    }
    y -= 12;
  }

  const pages = document.getPages();
  for (const [index, sheet] of pages.entries()) {
    sheet.drawText(`${index + 1} / ${pages.length}`, { x: width - margin - 28, y: margin - 14, size: 9, font: regular, color: textColor });
  }
  return document.save();
}
