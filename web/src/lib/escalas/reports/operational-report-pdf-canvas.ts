import { type PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { EscalaError } from "../errors";
import { escalaDuration } from "../presentation/presentation";
import type { HolidayWorkReportRow } from "../export/export";
import type { OperationalReportModel } from "./operational-report";

export type PeriodPdfHeader = { period: string; sources: string; encOnly: boolean };
export type OperationalPdfPart = { model: OperationalReportModel; sector?: string; sourcePeriod?: string; holidayWorkRows?: readonly HolidayWorkReportRow[] };

export function reportMonthLabel(model: OperationalReportModel) {
  return new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${model.options.month}-01T12:00:00Z`));
}

/** Cursor de desenho compartilhado pelas seções do PDF operacional. */
export function createReportCanvas(document: PDFDocument, fonts: [PDFFont, PDFFont], { model, sector }: OperationalPdfPart, period?: PeriodPdfHeader) {
  const [font, bold] = fonts;
  const civilDate = (value: string) => value.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, "$3/$2/$1");
  const updatedDate = new Date(model.updatedAt);
  const updated = /^\d{4}-\d{2}-\d{2}$/.test(model.updatedAt)
    ? civilDate(model.updatedAt)
    : Number.isNaN(updatedDate.getTime())
      ? "não informada"
      : new Intl.DateTimeFormat("pt-BR", {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
          timeZone: "America/Sao_Paulo",
        })
          .format(updatedDate)
          .replace(", ", " às ");
  const stateText = (value: string) => value.replace(/^Plantão \(PL\), sem horário informado$/, "Plantão sem horário definido").replace(/^(?:ENC|NP) — /, "");
  const calendarCode = (code: string) => (code === "ENC" && !period ? "SH" : code === "NP" ? "P" : code);
  const regularCharacters = new Set(font.getCharacterSet()),
    boldCharacters = new Set(bold.getCharacterSet());
  const width = 842,
    height = 595,
    margin = 26,
    available = width - margin * 2;
  const canvas = { y: 0, title: "" } as { page: PDFPage; y: number; title: string };
  const clean = (value: string) => {
    for (const character of value) {
      if (character === "\n") continue; // Layout delimiter; identification characters remain unchanged.
      const point = character.codePointAt(0);
      if (point === undefined || point < 32 || !regularCharacters.has(point) || !boldCharacters.has(point)) {
        throw new EscalaError(
          422,
          "ESCALA_OPERATIONAL_FONT_UNSUPPORTED",
          "Este PDF ainda não suporta um dos caracteres do cadastro. Use a planilha da escala ou solicite suporte. Os dados foram mantidos.",
        );
      }
    }
    return value;
  };
  const mapWithPeople = model.options.sections.includes("coverage-map") && model.options.sections.includes("presence");
  [model.branch, model.status, ...model.sectors].forEach(clean);
  // The combined timeline only prints dated rows with segments; wrap() still checks every rendered label.
  if (model.options.sections.some(section => section === "calendar" || section === "journeys" || (section === "presence" && !mapWithPeople))) {
    for (const person of model.people) [person.employee.registration, person.employee.name, person.employee.role, person.employee.sector].forEach(clean);
  }
  const wrap = (value: string, measure: number, size = 9, strong = false) => {
    const face = strong ? bold : font,
      result: string[] = [];
    for (const paragraph of clean(value).split("\n")) {
      let rest = paragraph;
      while (face.widthOfTextAtSize(rest, size) > measure) {
        const characters = [...rest];
        let count = 1;
        while (count < characters.length && face.widthOfTextAtSize(characters.slice(0, count + 1).join(""), size) <= measure) count++;
        const candidate = characters.slice(0, count).join(""),
          space = candidate.lastIndexOf(" ");
        const cut = space >= 0 ? [...candidate.slice(0, space + 1)].length : count;
        result.push(characters.slice(0, cut).join(""));
        rest = characters.slice(cut).join("");
      }
      result.push(rest);
    }
    return result;
  };
  const text = (value: string, x: number, baseline: number, size = 9, strong = false) =>
    canvas.page.drawText(clean(value), { x, y: baseline, size, font: strong ? bold : font, color: rgb(0.12, 0.18, 0.26) });
  const newPage = () => {
    canvas.page = document.addPage([width, height]);
    const branchLines = wrap(model.branch, available - 20, 12, true);
    const metadata = wrap(
      period
        ? `Relatório de 21 a 20 | ${civilDate(period.period)} | Setor: ${sector}\n${period.sources}${period.encOnly ? " | Somente ENC" : ""}`
        : `${reportMonthLabel(model)} | Revisão ${model.revision} | ${model.status} | Planejamento da equipe\nPeríodo: ${civilDate(model.period)} | Atualizado em ${updated} | Semana: ${model.planningWeekLabel}`,
      available - 20,
      8,
    );
    const bandHeight = branchLines.length * 16 + metadata.length * 12 + 12;
    canvas.page.drawRectangle({ x: margin, y: height - margin - bandHeight, width: available, height: bandHeight, color: rgb(0.12, 0.27, 0.4) });
    canvas.y = height - margin - 16;
    for (const line of branchLines) {
      canvas.page.drawText(clean(line), { x: margin + 10, y: canvas.y, size: 12, font: bold, color: rgb(1, 1, 1) });
      canvas.y -= 16;
    }
    for (const line of metadata) {
      canvas.page.drawText(clean(line), { x: margin + 10, y: canvas.y, size: 8, font, color: rgb(1, 1, 1) });
      canvas.y -= 12;
    }
    canvas.y -= 17;
    for (const line of wrap(canvas.title, available, 11, true)) {
      text(line, margin, canvas.y, 11, true);
      canvas.y -= 16;
    }
    canvas.y -= 5;
  };
  const paragraph = (value: string, size = 9) => {
    for (const line of wrap(value, available, size)) {
      if (canvas.y < 50) newPage();
      text(line, margin, canvas.y, size);
      canvas.y -= size + 4;
    }
    canvas.y -= 4;
  };
  const table = (headings: string[], rows: string[][], weights: number[], padding = 4) => {
    if (!rows.length) {
      paragraph("Sem registros para esta seção.");
      return;
    }
    const sum = weights.reduce((a, b) => a + b, 0),
      widths = weights.map(value => (value / sum) * available);
    const headerLines = headings.map((value, i) => wrap(value, widths[i] - padding * 2, 8.5, true));
    const headerHeight = Math.max(...headerLines.map(lines => lines.length)) * 12 + 8;
    const header = () => {
      if (canvas.y - headerHeight - 20 < 45) newPage();
      let x = margin;
      headerLines.forEach((lines, i) => {
        canvas.page.drawRectangle({
          x,
          y: canvas.y - headerHeight + 9,
          width: widths[i],
          height: headerHeight,
          color: rgb(0.89, 0.92, 0.96),
          borderColor: rgb(0.79, 0.83, 0.88),
          borderWidth: 0.4,
        });
        lines.forEach((line, j) => {
          text(line, x + padding, canvas.y - j * 12, 8.5, true);
        });
        x += widths[i];
      });
      canvas.y -= headerHeight;
    };
    header();
    for (const row of rows) {
      const lines = headings.map((_, i) => wrap(row[i] ?? "—", widths[i] - padding * 2, 8.5));
      const count = Math.max(...lines.map(part => part.length));
      let offset = 0;
      if (count * 12 + 8 <= 350 && canvas.y - count * 12 - 8 < 45) {
        newPage();
        header();
      }
      while (offset < count) {
        if (Math.floor((canvas.y - 45 - 8) / 12) < 1) {
          newPage();
          header();
        }
        const length = Math.min(count - offset, Math.max(1, Math.floor((canvas.y - 45 - 8) / 12))),
          rowHeight = length * 12 + 8;
        let x = margin;
        lines.forEach((part, i) => {
          const values = part.slice(offset, offset + length);
          if (!values.length && offset && part.length <= length) values.push(...part);
          canvas.page.drawRectangle({
            x,
            y: canvas.y - rowHeight + 9,
            width: widths[i],
            height: rowHeight,
            color: rgb(0.98, 0.99, 1),
            borderColor: rgb(0.79, 0.83, 0.88),
            borderWidth: 0.4,
          });
          values.forEach((line, j) => {
            text(line, x + padding, canvas.y - j * 12, 8.5);
          });
          x += widths[i];
        });
        canvas.y -= rowHeight;
        offset += length;
        if (offset < count) {
          newPage();
          header();
        }
      }
    }
    canvas.y -= 12;
  };
  const duration = (minutes: number | null) => (minutes === null ? "Não apurado" : escalaDuration(minutes));
  const timeRange = (range: { start: number; end: number }) => `${escalaDuration(range.start)}–${escalaDuration(range.end)}`;
  const workColor = rgb(0.05, 0.43, 0.37);
  const bars = { present: rgb(0.11, 0.24, 0.37), first: workColor, later: workColor, meal: rgb(0.64, 0.34, 0.1), paidPause: rgb(0.39, 0.41, 0.48) };
  const timeline = (start: number, end: number, left: number, right: number) => {
    const x = (minute: number) => left + ((minute - start) / (end - start)) * (right - left);
    const tickStep = Math.max(60, Math.ceil((end - start) / 600) * 60);
    const ticks = [start];
    for (let minute = Math.ceil(start / tickStep) * tickStep; minute < end; minute += tickStep) {
      if (x(minute) - left >= 36 && right - x(minute) >= 36) ticks.push(minute);
    }
    ticks.push(end);
    return { x, ticks };
  };
  return Object.assign(canvas, {
    font,
    bold,
    civilDate,
    stateText,
    calendarCode,
    width,
    height,
    margin,
    available,
    mapWithPeople,
    clean,
    wrap,
    text,
    newPage,
    paragraph,
    table,
    duration,
    timeRange,
    bars,
    timeline,
  });
}

export type ReportCanvas = ReturnType<typeof createReportCanvas>;
