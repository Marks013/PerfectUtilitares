import { readFile } from "node:fs/promises";
import { join } from "node:path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, rgb, type PDFFont } from "pdf-lib";
import { dayOfWeek } from "../dates";
import { EscalaError } from "../errors";
import { sortEmployees } from "../presentation/order";
import { buildEscalaSchedule } from "../presentation/presentation";
import type { EscalaEmployee, EscalaWorkspace } from "../types";
import { buildTeamVacationAdvice, type VacationAdviceDay, vacationStartRestrictions } from "./vacation-advice";

const width = 595,
  height = 842,
  margin = 34,
  contentWidth = width - margin * 2;
const textColor = rgb(0.12, 0.18, 0.26);
const blue = rgb(0.12, 0.27, 0.4);
const divider = rgb(0.85, 0.88, 0.91);
const muted = rgb(0.3, 0.36, 0.43);
const softBlue = rgb(0.93, 0.95, 0.97);
const green = rgb(0.1, 0.35, 0.25);
const weekdays = ["seg", "ter", "qua", "qui", "sex", "sáb", "dom"];
const restrictionLabels = {
  SATURDAY_START: "início no sábado",
  SUNDAY_START: "início no domingo",
  OFF: "folga",
  FIXED_REST: "folga fixa",
  CLOSURE: "fechamento",
  HOLIDAY: "feriado",
  ABSENCE: "afastamento",
} as const;
type PersonAdvice = { employee: EscalaEmployee; days: VacationAdviceDay[] };

function dateLabel(date: string) {
  return date.split("-").reverse().join("/");
}

function shortDay(date: string) {
  return `${dateLabel(date).slice(0, 5)} (${weekdays[dayOfWeek(date)]})`;
}

function lineWrapper(font: PDFFont) {
  const characters = new Set(font.getCharacterSet());
  return (value: string, size: number, maxWidth: number) => {
    const words = value.normalize("NFC").trim().split(/\s+/);
    const lines: string[] = [];
    let line = "";
    for (const word of words) {
      if ([...word].some(character => !characters.has(character.codePointAt(0) ?? 0))) {
        throw new EscalaError(
          422,
          "ESCALA_VACATION_FONT_UNSUPPORTED",
          "Um caractere do cadastro não pode ser impresso neste PDF. Confira o nome ou solicite suporte.",
        );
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
export async function exportVacationReportPdf(workspace: EscalaWorkspace): Promise<Uint8Array> {
  const { input, revision, status } = workspace;
  const roster = buildEscalaSchedule(input, workspace.workforce?.openEndedAbsenceEmployeeIds, status === "PUBLISHED");
  const firstDate = roster.dates[0];
  const lastDate = roster.dates.at(-1);
  if (!firstDate || !lastDate || !roster.restPeople.length) {
    throw new EscalaError(409, "ESCALA_VACATION_ROSTER_REQUIRED", "Abra uma escala salva com equipe e dias de folga para gerar a consulta de férias.");
  }
  const sectors = new Map<string, PersonAdvice[]>();
  const employees = sortEmployees(roster.restPeople.map(person => person.employee));
  for (const advice of buildTeamVacationAdvice(input, employees)) {
    const { employee } = advice;
    const group = sectors.get(employee.sector) ?? [];
    group.push(advice);
    sectors.set(employee.sector, group);
  }
  const summary: [number, string][] = [
    [0, "Com data sugerida"],
    [0, "Sem sugestão, a conferir"],
    [0, "Só datas a evitar"],
  ];
  for (const people of sectors.values())
    for (const { days } of people) {
      const status = days.some(day => day.status === "suggested") ? 0 : days.some(day => day.status === "unknown") ? 1 : 2;
      summary[status][0]++;
    }
  const document = await PDFDocument.create();
  document.setTitle("Consulta de início de férias");
  document.registerFontkit(fontkit);
  const directory = join(process.cwd(), "node_modules/pdfjs-dist/standard_fonts");
  const [regularBytes, boldBytes] = await Promise.all([
    readFile(join(directory, "LiberationSans-Regular.ttf")),
    readFile(join(directory, "LiberationSans-Bold.ttf")),
  ]);
  const regular = await document.embedFont(regularBytes, { subset: true });
  const bold = await document.embedFont(boldBytes, { subset: true });
  const wrap = lineWrapper(regular),
    wrapBold = lineWrapper(bold);
  const branch = input.branchName?.trim() ? `Filial ${input.branchCode} - ${input.branchName}` : `Filial ${input.branchCode}`;
  const period = `${dateLabel(firstDate)} a ${dateLabel(lastDate)}`;
  const source = `Revisão ${revision} · ${status === "PUBLISHED" ? "Publicada" : "Rascunho salvo"}`;

  let page = document.addPage([width, height]);
  let y = 0;
  const text = (value: string, size: number, font: PDFFont, color = textColor, x = margin) => {
    page.drawText(value, { x, y, size, font, color });
    y -= size + 4;
  };
  const pageHeading = (firstPage: boolean) => {
    y = height - margin - 14;
    text("PLANEJAMENTO DA EQUIPE", 9, bold, muted);
    y -= 7;
    text("Consulta de início de férias", 20, bold, blue);
    for (const line of wrapBold(branch, 11, contentWidth)) text(line, 11, bold);
    text(period, 10, regular);
    text(source, 9, regular);
    if (firstPage) {
      y -= 8;
      text("COLABORADORES POR RESULTADO", 8, bold, muted);
      page.drawRectangle({ x: margin, y: y - 38, width: contentWidth, height: 46, color: softBlue });
      for (const [index, [number, label]] of summary.entries()) {
        const x = margin + 10 + (index * contentWidth) / 3;
        page.drawText(String(number), { x, y: y - 10, size: 15, font: bold, color: blue });
        page.drawText(label, { x, y: y - 26, size: 9, font: regular, color: textColor });
      }
      y -= 51;
      for (const line of wrap(`Consulta orientativa. ${vacationStartRestrictions} Não avalia a cobertura da equipe nem aprova férias.`, 9, contentWidth))
        text(line, 9, regular, muted);
    }
    y -= 12;
  };

  const nameWidth = 174,
    gutter = 14;
  const datesX = margin + nameWidth + gutter;
  const datesWidth = contentWidth - nameWidth - gutter;
  const sectorHeading = (lines: string[]) => {
    const bandHeight = lines.length * 15 + 8;
    page.drawRectangle({ x: margin, y: y - bandHeight + 11, width: contentWidth, height: bandHeight, color: softBlue });
    for (const line of lines) text(line, 11, bold, blue, margin + 8);
    y -= 7;
    page.drawText("COLABORADOR", { x: margin, y, size: 8, font: bold, color: muted });
    page.drawText("POSSÍVEIS INÍCIOS", { x: datesX, y, size: 8, font: bold, color: muted });
    y -= 15;
  };

  pageHeading(true);
  for (const [sectorIndex, [sectorName, entries]] of [...sectors].entries()) {
    if (sectorIndex > 0) {
      page = document.addPage([width, height]);
      pageHeading(false);
    }
    const sector = sectorName || "Sem setor cadastrado";
    const heading = wrapBold(sector, 11, contentWidth - 16);
    for (const [index, { employee, days }] of entries.entries()) {
      const suggestions = days.filter(day => day.status === "suggested");
      const pending = days.filter(day => day.status === "unknown");
      const avoid = days.filter(day => day.status === "avoid");
      const reasons = new Set(avoid.flatMap(day => day.reasons.flatMap(reason => (reason.type === "UNKNOWN" ? [] : [restrictionLabels[reason.type]]))));
      const name = wrapBold(`${employee.registration} - ${employee.name}`, 10, nameWidth);
      const work = wrap(employee.role, 9, nameWidth);
      const label = suggestions.length ? "Início sugerido" : pending.length ? "A conferir" : "Só datas a evitar";
      const rows = [
        ...(suggestions.length ? [{ content: suggestions.map(day => shortDay(day.date)).join(", "), color: textColor }] : []),
        ...(pending.length
          ? [
              {
                content: `${pending.length} ${pending.length === 1 ? "data a conferir" : "datas a conferir"}: faltam marcações ou confirmação do vínculo.`,
                color: muted,
              },
            ]
          : []),
        ...(avoid.length
          ? [
              {
                content: `Evite iniciar em ${avoid.length} ${avoid.length === 1 ? "data" : "datas"}: ${[...reasons].join(", ")}.`,
                color: muted,
              },
            ]
          : []),
      ].flatMap(({ content, color }) => wrap(content, 9, datesWidth).map(value => ({ value, color })));
      const rowHeight = Math.max(name.length * 14 + work.length * 13, 14 + rows.length * 13) + 9;
      const headingHeight = index === 0 ? heading.length * 15 + 22 : 0;
      if (y - rowHeight - headingHeight < margin) {
        page = document.addPage([width, height]);
        pageHeading(false);
        if (index > 0) sectorHeading(wrapBold(`${sector} (continuação)`, 11, contentWidth - 16));
      }
      if (index === 0) sectorHeading(heading);
      const top = y;
      for (const line of name) text(line, 10, bold);
      for (const line of work) text(line, 9, regular, muted);
      y = top;
      text(label, 10, bold, suggestions.length ? green : blue, datesX);
      for (const row of rows) text(row.value, 9, regular, row.color, datesX);
      y = top - rowHeight;
      page.drawLine({ start: { x: margin, y: y + 10 }, end: { x: width - margin, y: y + 10 }, thickness: 0.5, color: divider });
    }
  }

  const pages = document.getPages();
  for (const [index, sheet] of pages.entries()) {
    sheet.drawText(`${index + 1} / ${pages.length}`, { x: width - margin - 28, y: margin - 14, size: 9, font: regular, color: textColor });
  }
  return document.save();
}
