import { PDFDocument, type PDFFont } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { EscalaError } from "../errors";
import { HOURS_WITHOUT_DAILY_SCHEDULE_LABEL } from "../export/export-labels";
import { HOLIDAY_WORK_CATEGORY_LABELS, holidayWorkDurationLabel } from "../export/export";
import type { OperationalReportModel } from "./operational-report";
import { OPERATIONAL_REPORT_SECTION_LABELS } from "./operational-report-contracts";
import { createReportCanvas, reportMonthLabel, type OperationalPdfPart, type PeriodPdfHeader } from "./operational-report-pdf-canvas";
import { createCoverageMapRenderers } from "./operational-report-pdf-map";
import { renderCalendarSection } from "./operational-report-pdf-calendar";
import { renderJourneysSection, renderVariantsSection } from "./operational-report-pdf-people";
import { renderCoverageSection, renderPresenceSection, renderSummarySection } from "./operational-report-pdf-sections";

/** Vector-only report of an immutable saved revision. No scheduling or persistence occurs here. */
export async function exportOperationalReportPdf(model: OperationalReportModel): Promise<Uint8Array> {
  return renderOperationalReportPdf([{ model }]);
}

export async function renderOperationalReportPdf(parts: readonly [OperationalPdfPart, ...OperationalPdfPart[]], period?: PeriodPdfHeader): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  let fonts: [PDFFont, PDFFont];
  try {
    document.registerFontkit(fontkit);
    const [regular, strong] = await Promise.all([
      readFile(join(process.cwd(), "node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf")),
      readFile(join(process.cwd(), "node_modules/pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf")),
    ]);
    fonts = [await document.embedFont(regular, { subset: true }), await document.embedFont(strong, { subset: true })];
  } catch {
    throw new EscalaError(
      422,
      "ESCALA_OPERATIONAL_FONT_UNAVAILABLE",
      "As fontes deste PDF não estão disponíveis. Use a planilha da escala ou solicite suporte. Os dados foram mantidos.",
    );
  }
  for (const part of parts) renderPart(document, fonts, part, period);
  const model = parts[0].model;
  const pages = document.getPages();
  pages.forEach((item, index) => {
    item.drawText(`PerfectUtilitares | ${period ? "Relatório de 21 a 20" : `Revisão ${model.revision}`} | ${index + 1}/${pages.length}`, {
      x: 26,
      y: 16,
      size: 8,
      font: fonts[0],
    });
  });
  document.setTitle(
    period ? `Relatório operacional de 21 a 20 - ${period.period}` : `Relatório operacional - ${reportMonthLabel(model)} - revisão ${model.revision}`,
  );
  return document.save();
}

function renderPart(document: PDFDocument, fonts: [PDFFont, PDFFont], part: OperationalPdfPart, period?: PeriodPdfHeader) {
  const canvas = createReportCanvas(document, fonts, part, period);
  const { model, sourcePeriod, holidayWorkRows } = part;
  const { civilDate, mapWithPeople, newPage, paragraph, table } = canvas;
  const { coverageMap, workerTimeline } = createCoverageMapRenderers(canvas);
  for (const section of model.options.sections) {
    if (section === "coverage-map") {
      const day = civilDate(model.options.date ?? "");
      if (model.coverageMaps.length === 0) {
        canvas.title = `${OPERATIONAL_REPORT_SECTION_LABELS[section]} | ${day}`;
        newPage();
        coverageMap(null);
      }
      for (const { sector, map } of model.coverageMaps) {
        const suffix = ` | ${day} | Setor: ${sector || "Não informado"}`;
        canvas.title = OPERATIONAL_REPORT_SECTION_LABELS[section] + suffix;
        newPage();
        coverageMap(map);
        if (mapWithPeople) {
          canvas.title = `Turnos por trabalhador${suffix}`;
          newPage();
          workerTimeline(
            map,
            model.presence.filter(row => row.sector === sector),
          );
        }
      }
      continue;
    }
    if (section === "presence" && mapWithPeople) continue;
    canvas.title = section === "variants" ? "Horários por setor e cargo" : OPERATIONAL_REPORT_SECTION_LABELS[section];
    if (period && section === "summary") canvas.title = "Resumo do período";
    if (period && section === "calendar") canvas.title = "Calendário do período";
    if (section === "presence") canvas.title += ` | ${civilDate(model.options.date ?? "")}`;
    if (sourcePeriod) canvas.title += ` | ${civilDate(sourcePeriod)}`;
    newPage();
    if (model.referencesOnly) paragraph(`${HOURS_WITHOUT_DAILY_SCHEDULE_LABEL}. Nenhum dia de trabalho ou folga foi atribuído.`);
    if (section === "summary") renderSummarySection(canvas, model, period);
    if (section === "calendar") renderCalendarSection(canvas, model, period);
    if (section === "journeys") renderJourneysSection(canvas, model, period);
    if (section === "variants") renderVariantsSection(canvas, model, period);
    if (section === "presence") renderPresenceSection(canvas, model);
    if (section === "coverage") renderCoverageSection(canvas, model, period);
  }
  if (holidayWorkRows?.length) {
    canvas.title = "Trabalho em feriado fechado";
    newPage();
    paragraph("Horas trabalhadas informadas. Não alteram a grade nem a cobertura e não apuram a folha.");
    table(
      ["Data", "Matrícula", "Nome", "Categoria", "Horas trabalhadas"],
      holidayWorkRows.map(({ date, employee, workedMinutes, category }) => [
        civilDate(date),
        employee.registration,
        employee.name,
        HOLIDAY_WORK_CATEGORY_LABELS[category],
        holidayWorkDurationLabel(workedMinutes),
      ]),
      [1, 1, 3, 1, 1.4],
    );
  }
  if (!document.getPageCount()) {
    canvas.title = "Relatório operacional";
    newPage();
    paragraph("Nenhum setor selecionado com dados.");
  }
}
