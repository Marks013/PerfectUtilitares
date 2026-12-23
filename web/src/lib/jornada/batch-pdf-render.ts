import { applicationTimeZone } from "@/lib/email/greeting";
import type { JornadaBatchReport } from "./batch-types";
import {
  formatBatchLineLabel,
  getBatchDetailedScheduleGroups,
} from "./batch-pdf-data";
import { clampedTextHeight, drawClampedText } from "./pdf-text";

const CELL_MAX_LINES = 8;

function formatDateTime(date: Date) {
  return new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short",
    timeZone: applicationTimeZone(),
    timeStyle: "short",
  }).format(date);
}

type TableCell = {
  text: string;
  column: { x: number; width: number };
  align?: "right";
};

/** Draws one row as tall as its longest cell and returns where the next one starts. */
function drawTableRow(
  doc: PDFKit.PDFDocument,
  y: number,
  cells: TableCell[],
  options: { fontSize: number; advance: number; shaded: boolean },
) {
  doc.font("Helvetica").fontSize(options.fontSize);
  const textHeight = Math.max(...cells.map((cell) =>
    clampedTextHeight(doc, cell.text, cell.column.width, CELL_MAX_LINES)));
  const height = Math.max(options.advance, Math.ceil(textHeight) + 12);
  const rowY = ensureSpace(doc, y, height + 2);
  const margin = doc.page.margins.left;

  if (options.shaded) {
    doc
      .roundedRect(margin, rowY - 4, doc.page.width - margin * 2, height - 2, 5)
      .fill("#f8fafc");
  }

  doc.fillColor("#0f172a").font("Helvetica").fontSize(options.fontSize);
  for (const cell of cells) {
    drawClampedText(doc, cell.text, cell.column.x, rowY, {
      width: cell.column.width,
      align: cell.align,
    }, CELL_MAX_LINES);
  }

  return rowY + height;
}

export function drawHeader(doc: PDFKit.PDFDocument) {
  const margin = doc.page.margins.left;
  const width = doc.page.width - margin * 2;

  doc
    .roundedRect(margin, 34, width, 66, 12)
    .fillAndStroke("#13231f", "#13231f");
  doc
    .fillColor("#f5c542")
    .font("Helvetica-Bold")
    .fontSize(8)
    .text("PERFECTUTILITARES", margin + 18, 48);
  doc
    .fillColor("#ffffff")
    .font("Helvetica-Bold")
    .fontSize(18)
    .text("Relatório de Validação de Jornadas", margin + 18, 63, {
      width: width - 36,
    });
  doc
    .fillColor("#d7e5df")
    .font("Helvetica")
    .fontSize(9)
    .text(`Gerado em ${formatDateTime(new Date())}`, margin + 18, 86, {
      width: width - 36,
    });
}

function drawSummaryCard(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  label: string,
  value: string | number,
  color = "#0f172a",
) {
  doc
    .roundedRect(x, y, width, 42, 9)
    .fillAndStroke("#f8fafc", "#dbe4ef");
  doc
    .fillColor("#64748b")
    .font("Helvetica-Bold")
    .fontSize(7.5)
    .text(label.toUpperCase(), x + 10, y + 8, { width: width - 20 });
  doc
    .fillColor(color)
    .font("Helvetica-Bold")
    .fontSize(13)
    .text(String(value), x + 10, y + 23, { width: width - 20 });
}

export function drawSummary(doc: PDFKit.PDFDocument, report: JornadaBatchReport, y: number) {
  const margin = doc.page.margins.left;
  const width = doc.page.width - margin * 2;
  const cardGap = 8;
  const cardWidth = (width - cardGap * 3) / 4;
  const successRate =
    report.totalLinhas > 0
      ? `${((report.validos * 100) / report.totalLinhas).toFixed(1)}%`
      : "0.0%";

  doc
    .fillColor("#0f172a")
    .font("Helvetica-Bold")
    .fontSize(12)
    .text("Resumo geral", margin, y);
  doc
    .fillColor("#475569")
    .font("Helvetica")
    .fontSize(9);
  drawClampedText(doc, `Arquivo: ${report.arquivoOrigem || "-"}`, margin, y + 18, {
    width: width / 2 - 8,
  });
  drawClampedText(doc, `Planilha: ${report.nomePlanilha || "-"}`, margin + width / 2, y + 18, {
    width: width / 2,
  });

  const cardY = y + 42;
  drawSummaryCard(doc, margin, cardY, cardWidth, "Conferidas", report.totalLinhas);
  drawSummaryCard(
    doc,
    margin + cardWidth + cardGap,
    cardY,
    cardWidth,
    "Válidas",
    report.validos,
    "#166534",
  );
  drawSummaryCard(
    doc,
    margin + (cardWidth + cardGap) * 2,
    cardY,
    cardWidth,
    "Erros",
    report.erros,
    "#b91c1c",
  );
  drawSummaryCard(
    doc,
    margin + (cardWidth + cardGap) * 3,
    cardY,
    cardWidth,
    "Sucesso",
    successRate,
    report.erros === 0 ? "#166534" : "#92400e",
  );
  doc.fillColor("#475569").font("Helvetica").fontSize(9)
    .text(`Lidas: ${report.linhasLidas}  |  Ignoradas: ${report.linhasIgnoradas} (sem identificação ou estruturais)`,
      margin, cardY + 52, { width });
}

function ensureSpace(doc: PDFKit.PDFDocument, y: number, needed: number) {
  if (y + needed <= 742) {
    return y;
  }

  doc.addPage();
  return 54;
}

function drawTableHeader(
  doc: PDFKit.PDFDocument,
  y: number,
  columns: Array<{ label: string; x: number; width: number }>,
) {
  const margin = doc.page.margins.left;
  const width = doc.page.width - margin * 2;

  doc.roundedRect(margin, y - 5, width, 22, 6).fill("#e2e8f0");
  doc.fillColor("#334155").font("Helvetica-Bold").fontSize(8);
  columns.forEach((column) => {
    drawClampedText(doc, column.label, column.x, y + 1, { width: column.width });
  });
}

export function drawErrors(doc: PDFKit.PDFDocument, report: JornadaBatchReport, y: number) {
  const errors = report.linhasComErro.slice(0, 50);
  if (errors.length === 0) {
    return y;
  }

  let currentY = ensureSpace(doc, y, 70);
  const margin = doc.page.margins.left;
  const nameWidth = 150;
  const scheduleWidth = 134;
  const errorWidth = doc.page.width - margin * 2 - nameWidth - scheduleWidth - 30;
  const columns = [
    { label: "Matrícula / Nome", x: margin + 10, width: nameWidth },
    { label: "Jornada", x: margin + 20 + nameWidth, width: scheduleWidth },
    {
      label: "Erro",
      x: margin + 30 + nameWidth + scheduleWidth,
      width: errorWidth,
    },
  ];

  doc
    .fillColor("#0f172a")
    .font("Helvetica-Bold")
    .fontSize(12)
    .text(`Detalhamento dos erros (${report.erros})`, margin, currentY);
  currentY += 24;
  drawTableHeader(doc, currentY, columns);
  currentY += 24;

  errors.forEach((line, index) => {
    currentY = drawTableRow(doc, currentY, [
      { text: `Linha ${line.numeroLinha} · ${formatBatchLineLabel(line)}`, column: columns[0] },
      { text: line.jornadaCompleta, column: columns[1] },
      { text: line.resultado?.mensagem ?? "Erro desconhecido", column: columns[2] },
    ], { fontSize: 8, advance: 22, shaded: index % 2 === 0 });
  });

  if (report.linhasComErro.length > 50) {
    currentY = ensureSpace(doc, currentY, 18);
    doc
      .fillColor("#64748b")
      .font("Helvetica-Oblique")
      .fontSize(8.5)
      .text(`... e mais ${report.linhasComErro.length - 50} erros`, margin, currentY);
    currentY += 20;
  }

  return currentY + 8;
}

export function drawFrequentSchedules(
  doc: PDFKit.PDFDocument,
  report: JornadaBatchReport,
  y: number,
) {
  const schedules = Object.entries(report.jornadasRepetidas)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);
  if (schedules.length === 0) {
    return y;
  }

  let currentY = ensureSpace(doc, y, 70);
  const margin = doc.page.margins.left;
  const countWidth = 86;
  const scheduleWidth = doc.page.width - margin * 2 - countWidth - 30;
  const columns = [
    { label: "Jornada", x: margin + 10, width: scheduleWidth },
    {
      label: "Colaboradores",
      x: margin + 20 + scheduleWidth,
      width: countWidth,
    },
  ];

  doc
    .fillColor("#0f172a")
    .font("Helvetica-Bold")
    .fontSize(12)
    .text("Jornadas mais frequentes", margin, currentY);
  currentY += 24;
  drawTableHeader(doc, currentY, columns);
  currentY += 24;

  schedules.forEach(([schedule, count], index) => {
    currentY = drawTableRow(doc, currentY, [
      { text: schedule, column: columns[0] },
      { text: String(count), column: columns[1], align: "right" },
    ], { fontSize: 8.5, advance: 21, shaded: index % 2 === 0 });
  });

  return currentY;
}

export function drawDetailedSchedules(
  doc: PDFKit.PDFDocument,
  report: JornadaBatchReport,
  y: number,
) {
  const groups = getBatchDetailedScheduleGroups(report);
  if (groups.length === 0) {
    return y;
  }

  let currentY = ensureSpace(doc, y, 70);
  const margin = doc.page.margins.left;
  const personWidth = 168;
  const firstWidth = 128;
  const secondWidth = doc.page.width - margin * 2 - personWidth - firstWidth - 40;
  const columns = [
    { label: "Matrícula / Nome", x: margin + 10, width: personWidth },
    { label: "Horário 1", x: margin + 20 + personWidth, width: firstWidth },
    {
      label: "Horário 2 (Sábado)",
      x: margin + 30 + personWidth + firstWidth,
      width: secondWidth,
    },
  ];

  doc
    .fillColor("#0f172a")
    .font("Helvetica-Bold")
    .fontSize(12)
    .text("Relação detalhada de horários", margin, currentY);
  currentY += 24;

  groups.forEach((group) => {
    const title = `${group.horarioPrincipal} - ${group.colaboradores.length}`;
    const titleWidth = doc.page.width - margin * 2;
    doc.font("Helvetica-Bold").fontSize(9.5);
    const titleHeight = Math.max(18, Math.ceil(clampedTextHeight(doc, title, titleWidth, CELL_MAX_LINES)) + 7);
    currentY = ensureSpace(doc, currentY, titleHeight + 44);
    doc
      .fillColor("#1e3a8a")
      .font("Helvetica-Bold")
      .fontSize(9.5);
    drawClampedText(doc, title, margin, currentY, { width: titleWidth }, CELL_MAX_LINES);
    currentY += titleHeight;
    drawTableHeader(doc, currentY, columns);
    currentY += 24;

    group.colaboradores.forEach((collaborator, index) => {
      currentY = drawTableRow(doc, currentY, [
        { text: collaborator.identificacao, column: columns[0] },
        { text: collaborator.horarioPrincipal, column: columns[1] },
        { text: collaborator.horarioSabado, column: columns[2] },
      ], { fontSize: 7.8, advance: 22, shaded: index % 2 === 0 });
    });

    currentY += 8;
  });

  currentY = ensureSpace(doc, currentY, 18);
  doc
    .fillColor("#0f172a")
    .font("Helvetica-Bold")
    .fontSize(9)
    .text(`Total de validações - ${report.totalLinhas}`, margin, currentY);

  return currentY + 20;
}

export function drawNoErrors(doc: PDFKit.PDFDocument, y: number) {
  const margin = doc.page.margins.left;
  const width = doc.page.width - margin * 2;
  const currentY = ensureSpace(doc, y, 48);

  doc.roundedRect(margin, currentY, width, 38, 9).fillAndStroke("#f0fdf4", "#bbf7d0");
  doc
    .fillColor("#166534")
    .font("Helvetica-Bold")
    .fontSize(10)
    .text("Nenhum erro encontrado na planilha importada.", margin + 14, currentY + 13, {
      width: width - 28,
    });

  return currentY + 52;
}

export function drawFooter(doc: PDFKit.PDFDocument) {
  const range = doc.bufferedPageRange();
  const margin = doc.page.margins.left;
  const width = doc.page.width - margin * 2;

  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    doc
      .moveTo(margin, 772)
      .lineTo(margin + width, 772)
      .strokeColor("#e2e8f0")
      .stroke();
    doc
      .fillColor("#64748b")
      .font("Helvetica")
      .fontSize(8)
      .text("PerfectUtilitares", margin, 782, { width: 180 })
      .text(`Página ${i + 1} de ${range.count}`, margin, 782, {
        align: "right",
        width,
      });
  }
}

