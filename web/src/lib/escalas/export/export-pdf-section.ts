import { type PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { decemberTransitionRestNotice, HOURS_WITHOUT_DAILY_SCHEDULE_LABEL } from "./export-labels";
import { orderPdfRosterGroups, pdfRosterGroupTitle, type PdfRosterGroup, safePdfText, samePdfRosterGroup, wrapText } from "./export-pdf-layout";
import type { EscalaWorkspace } from "../types";
import type { CoverageAnalysis } from "../staffing/coverage-analysis";
import { escalaDateLabel, type EscalaExportMode } from "../presentation/presentation";
import { proposedRows, appliedDates, reportPeriod } from "./export-hour-rows";
import { latestClockLabel, withoutSaturdayClock } from "../imports/latest-clock";
import { storeClosingLabel } from "../hours/store-hours";
import { isHoursReferenceOnly } from "../hours/hours-reference";
import { rosterPdfColor } from "../presentation/roster-colors";
import { planningWeekLabel } from "../calendar/planning-calendar";
import { spreadsheetText } from "./export-xlsx-writer";
import { trainingDayCode, workbookTrainingClocks } from "./export-training";
import { exportDay, HOLIDAY_WORK_CATEGORY_LABELS, holidayWorkDurationLabel, mixed42ExportNotice, reportLegend, type EscalaExportView } from "./export-view";
import { coverageReportCells, nominalReportText, type CoverageReportRow } from "./export-coverage-rows";
import { pdfTrainingRole, type PdfHourRow, type PdfModel, type PdfRosterRow } from "./export-pdf-rows";

export function renderPdfSection(
  document: PDFDocument,
  font: PDFFont,
  bold: PDFFont,
  workspace: EscalaWorkspace,
  mode: EscalaExportMode,
  model: PdfModel,
  restRows: PdfRosterRow[],
  hourly: PdfHourRow[],
  coverage: CoverageReportRow[],
  analysis: CoverageAnalysis | null,
  draftForReview: boolean,
  hasTraining: boolean,
  sectionSector?: string,
  view?: EscalaExportView,
) {
  const grouped = sectionSector !== undefined;
  const referencesOnly = view?.referencesOnly ?? isHoursReferenceOnly(workspace.input);
  const weekly = hourly.some(row => row.application);
  const capacities = new Map((analysis?.sectors ?? []).map(row => [row.sector, row]));
  const mixedNotice = referencesOnly || view ? "" : mixed42ExportNotice(workspace.input);
  const transitionNotice = referencesOnly || view ? "" : decemberTransitionRestNotice(workspace.input);
  const hasRest = mode !== "hours" && (!grouped || restRows.length > 0);
  const hasHourPeople = hasTraining ? hourly.length > 0 : model.hoursPeople.length > 0;
  const trainingCodes = restRows.flatMap(({ days }) => (days ? ["FV", ...[...days.values()].map(day => trainingDayCode[day.kind])] : []));
  let reportTitle = referencesOnly
    ? HOURS_WITHOUT_DAILY_SCHEDULE_LABEL
    : hasRest
      ? "Escala de folgas"
      : mode !== "rest" && hasHourPeople
        ? "Escala de horários"
        : grouped && coverage.length
          ? "Desfalques de cobertura"
          : mode === "hours"
            ? "Escala de horários"
            : "Escala de folgas";
  const width = 842,
    height = 595; // A4 landscape, including full monthly grids.
  const margin = 26,
    labelWidth = 260,
    cellWidth = (width - 2 * margin - labelWidth) / Math.max(1, model.dates.length);
  let page!: PDFPage;
  let y = 0;
  const write = (text: string, x: number, baseline: number, size = 9, strong = false) =>
    page.drawText(safePdfText(text, strong ? bold : font), { x, y: baseline, size, font: strong ? bold : font, color: rgb(0.12, 0.18, 0.26) });
  const newPage = (grid: boolean) => {
    page = document.addPage([width, height]);
    y = height - margin;
    for (const line of wrapText(model.branch, width - 2 * margin, bold, 12)) {
      write(line, margin, y, 12, true);
      y -= 16;
    }
    if (grouped)
      for (const line of wrapText(`Setor: ${sectionSector || "Não informado"}`, width - 2 * margin, bold, 10)) {
        write(line, margin, y, 10, true);
        y -= 14;
      }
    const title = `${reportTitle} | ${reportPeriod(model.period)}`;
    write(
      view
        ? title
        : `${reportTitle}${referencesOnly ? "" : " | 5x2"} | Jornada ${workspace.input.defaultWeeklyHours}h | ${reportPeriod(model.period)} | Versão ${workspace.revision} | ${model.state}`,
      margin,
      y,
      9,
    );
    y -= 15;
    if (view)
      for (const line of wrapText(view.sources, width - 2 * margin, font, 8)) {
        write(line, margin, y, 8);
        y -= 12;
      }
    if (draftForReview) {
      write("Rascunho para conferência. Há pendências de revisão. Uso interno.", margin, y, 9, true);
      y -= 14;
    }
    if (view) {
      for (const line of wrapText(model.calendarLabel, width - 2 * margin, font, 8)) {
        write(line, margin, y, 8);
        y -= 12;
      }
    } else {
      write(
        [`Fechamento da loja: ${storeClosingLabel(workspace.input)}`, `Semana: ${planningWeekLabel(workspace.input)}`, model.calendarLabel]
          .filter(Boolean)
          .join(" | "),
        margin,
        y,
        8,
      );
      y -= 12;
    }
    if (model.holidayNotes.length)
      for (const line of wrapText(`* Feriados: ${model.holidayNotes.join("; ")}`, width - 2 * margin, font, 7.5)) {
        write(line, margin, y, 7.5);
        y -= 11;
      }
    for (const notice of [mixedNotice, transitionNotice].filter(Boolean)) {
      for (const line of wrapText(notice, width - 2 * margin, bold, 8)) {
        write(line, margin, y, 8, true);
        y -= 12;
      }
    }
    if (grid)
      for (const line of wrapText(reportLegend(model, true, trainingCodes), width - 2 * margin, font, 8)) {
        write(line, margin, y, 8);
        y -= 12;
      }
    if (hasTraining) {
      write("Treinamento conta para a jornada, não para a cobertura.", margin, y, 8);
      y -= 12;
    }
    if (!view && workspace.input.simulation && workspace.input.policy.allowShortMealSimulation) {
      write("Simulação: pausa de 15 min dispensada entre mais de 4h e até 6h.", margin, y, 8);
      y -= 13;
    }
    y -= 5;
    if (grid) {
      write("Escala de folgas", margin, y, 11, true);
      y -= 20;
      page.drawRectangle({
        x: margin,
        y: y - 20,
        width: labelWidth,
        height: 33,
        color: rgb(0.91, 0.94, 0.97),
        borderColor: rgb(0.79, 0.83, 0.88),
        borderWidth: 0.4,
      });
      write("Matrícula / colaborador", margin, y, 9, true);
      model.dates.forEach((date, index) => {
        const x = margin + labelWidth + index * cellWidth;
        const sunday = new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
        page.drawRectangle({ x, y: y - 20, width: cellWidth, height: 33, color: rgb(0.94, 0.96, 0.98), borderColor: rgb(0.79, 0.83, 0.88), borderWidth: 0.4 });
        if (sunday) page.drawRectangle({ x, y: y + 11, width: cellWidth, height: 2, color: rgb(0.14, 0.23, 0.33) });
        write(exportDay(date, workspace.input, view), x + 2, y, view ? 6 : 8, true);
        write(escalaDateLabel(date).split(" ")[1], x + 2, y - 12, 7);
      });
      y -= 30;
    }
  };
  const paragraph = (text: string, size = 8.5, strong = false) => {
    for (const line of wrapText(text, width - 2 * margin - 3, strong ? bold : font, size)) {
      if (y < 50) newPage(false);
      write(line, margin, y, size, strong);
      y -= size + 4;
    }
  };
  const section = (title: string) => {
    if (y < 85) newPage(false);
    y -= 8;
    paragraph(title, 11, true);
  };
  const textHeight = (text: string, size = 8.5, strong = false) => wrapText(text, width - 2 * margin - 3, strong ? bold : font, size).length * (size + 4);
  const sectionHeight = (title: string) => 8 + textHeight(title, 11, true);
  const cellHeight = (lines: string[][]) => Math.max(...lines.map(values => values.length)) * 11 + 8;
  const headerLines = (headings: string[], widths: number[]) => headings.map((heading, index) => wrapText(heading, widths[index] - 7, bold, 8));
  const firstRowHeight = (lines: string[][]) => {
    const height = cellHeight(lines);
    return height <= 400 ? height : 19; // Oversized rows can start with one line.
  };
  const tableHeadings = (headings: string[], widths: number[]) => {
    const lines = headerLines(headings, widths);
    const rowHeight = cellHeight(lines);
    if (y - rowHeight < 45) newPage(false);
    let x = margin;
    lines.forEach((values, index) => {
      page.drawRectangle({
        x,
        y: y - rowHeight + 11,
        width: widths[index],
        height: rowHeight,
        color: rgb(0.89, 0.92, 0.96),
        borderColor: rgb(0.79, 0.83, 0.88),
        borderWidth: 0.4,
      });
      values.forEach((value, line) => {
        write(value, x + 3, y - line * 11, 8, true);
      });
      x += widths[index];
    });
    y -= rowHeight;
  };
  newPage(hasRest);
  if (mode === "hours" && (!grouped || hasHourPeople)) paragraph(reportLegend(model, false), 8);
  /** A logical row can span pages; repeat short context cells beside continued content. */
  const paginatedRow = (lines: string[][], widths: number[], size: number, strong: (column: number, line: string) => boolean, continuePage: () => void) => {
    const count = Math.max(...lines.map(values => values.length));
    const totalHeight = count * 11 + 8;
    if (y - totalHeight < 45 && totalHeight <= 400) continuePage();
    let offset = 0;
    while (offset < count) {
      if (Math.floor((y - 45 - 8) / 11) < 1) continuePage();
      const capacity = Math.max(1, Math.floor((y - 45 - 8) / 11));
      const length = Math.min(count - offset, capacity);
      const fragment = lines.map(values =>
        values.slice(offset, offset + length).length ? values.slice(offset, offset + length) : offset && values.length <= length ? values : [],
      );
      const rowHeight = Math.max(...fragment.map(values => values.length)) * 11 + 8;
      let x = margin;
      fragment.forEach((values, index) => {
        page.drawRectangle({
          x,
          y: y - rowHeight + 11,
          width: widths[index],
          height: rowHeight,
          color: rgb(0.98, 0.99, 1),
          borderColor: rgb(0.79, 0.83, 0.88),
          borderWidth: 0.4,
        });
        values.forEach((line, position) => {
          write(line, x + 3, y - position * 11, size, strong(index, line));
        });
        x += widths[index];
      });
      y -= rowHeight;
      offset += length;
      if (offset < count) continuePage();
    }
  };
  let restGroup: PdfRosterGroup | undefined;
  for (const row of view ? restRows : orderPdfRosterGroups(restRows)) {
    const { employee, person, days } = row;
    const localCells = person?.cells ?? [];
    const cells = days
      ? model.dates.map((date, index) => {
          const day = days.get(date);
          const code = day ? trainingDayCode[day.kind] : "FV";
          return day ? { code, restCode: code } : (localCells[index] ?? { code, restCode: code });
        })
      : localCells;
    const names = wrapText(`${employee.registration} - ${employee.name}`, labelWidth - 12, bold, 9);
    const roles = wrapText(days ? pdfTrainingRole(employee.role) : employee.role, labelWidth - 12, font, 7.5);
    const schedules = person ? withoutSaturdayClock(proposedRows(person, "pdf", draftForReview)) : [];
    const first = schedules[0];
    const restCodeByDate = new Map(localCells.map(cell => [cell.date, cell.restCode]));
    const variantCodes = schedules.map(entry => new Set(entry.dates.map(date => restCodeByDate.get(date))));
    const nativeSchedule =
      schedules.length > 1
        ? schedules.some(entry => entry.dates.length)
          ? `Horários: ${schedules
              .map((entry, index) => {
                const sharesGridCode =
                  mode === "rest" && [...variantCodes[index]].some(code => variantCodes.some((other, otherIndex) => index !== otherIndex && other.has(code)));
                if (!sharesGridCode) return entry.schedule;
                return [
                  entry.schedule,
                  schedules.some(other => other !== entry && other.schedule === entry.schedule) ? entry.interval : "",
                  appliedDates(entry.dates),
                ]
                  .filter(Boolean)
                  .join(" · ");
              })
              .join(" | ")}`
          : "Mais de um horário sem aplicação na grade"
        : first
          ? (first.dates.length ? "Horário: " : "") +
            (first.changedOn ? latestClockLabel({ schedule: first.schedule, since: first.changedOn }) : first.schedule)
          : "";
    const scheduleLabel = !days
      ? nativeSchedule
      : [
          ...new Set([
            ...schedules.filter(entry => entry.dates.length).map(entry => entry.schedule),
            ...workbookTrainingClocks(days.values()).split("\n").filter(Boolean),
          ]),
        ].join(" | ") || ([...days.values()].some(day => day.kind === "DUTY") ? "ENC — Sem horário fixo" : nativeSchedule);
    let proposed = wrapText(scheduleLabel, labelWidth - 12, font, 7);
    const identityHeight = names.length * 12 + roles.length * 10 + 4;
    let rowHeight = Math.max(30, identityHeight + proposed.length * 9);
    const sectorLines = wrapText(pdfRosterGroupTitle(row), width - 2 * margin - 8, bold, 9);
    const sectorHeight = sectorLines.length * 12 + 8;
    if (y - rowHeight - (samePdfRosterGroup(restGroup, row) ? 0 : sectorHeight) < 45) {
      newPage(true);
      restGroup = undefined;
    }
    if (!samePdfRosterGroup(restGroup, row)) {
      page.drawRectangle({ x: margin, y: y - sectorHeight + 13, width: width - 2 * margin, height: sectorHeight, color: rgb(0.88, 0.92, 0.97) });
      for (const line of sectorLines) {
        write(line, margin + 4, y, 9, true);
        y -= 12;
      }
      y -= 8;
      restGroup = row;
    }
    const continueSchedule = y - rowHeight < 45;
    if (continueSchedule) {
      proposed = ["Horários detalhados a seguir."];
      rowHeight = Math.max(30, identityHeight + 9);
    }
    page.drawRectangle({
      x: margin,
      y: y - rowHeight + 12,
      width: labelWidth,
      height: rowHeight,
      color: rgb(0.97, 0.98, 0.99),
      borderColor: rgb(0.79, 0.83, 0.88),
      borderWidth: 0.4,
    });
    names.forEach((line, index) => {
      write(line, margin + 3, y - index * 12, 9, true);
    });
    roles.forEach((line, index) => {
      write(line, margin, y - names.length * 12 - index * 10, 7.5);
    });
    proposed.forEach((line, index) => {
      write(line, margin, y - names.length * 12 - roles.length * 10 - index * 9, 7);
    });
    cells.forEach((cell, index) => {
      const x = margin + labelWidth + index * cellWidth;
      const fill = rgb(...rosterPdfColor(cell.code, "approvedHolidayRest" in cell && cell.approvedHolidayRest === true));
      page.drawRectangle({ x, y: y - rowHeight + 12, width: cellWidth, height: rowHeight, color: fill, borderColor: rgb(0.79, 0.83, 0.88), borderWidth: 0.4 });
      const codeSize = cell.restCode.length > 2 ? 7 : 7.5;
      const isRest = cell.code === "F" || cell.code === "F*";
      const codeFont = isRest ? bold : font;
      write(cell.restCode, x + Math.max(1, (cellWidth - codeFont.widthOfTextAtSize(cell.restCode, codeSize)) / 2), y, codeSize, isRest);
    });
    y -= rowHeight;
    if (continueSchedule) {
      const heading = `Horários — ${employee.registration} - ${employee.name}`;
      const headingLines = wrapText(heading, width - 2 * margin - 3, bold, 8.5);
      const writeHeading = () => {
        for (const line of headingLines) {
          write(line, margin, y, 8.5, true);
          y -= 12;
        }
      };
      if (y - headingLines.length * 12 < 60) {
        newPage(true);
        restGroup = undefined;
      }
      writeHeading();
      for (const line of wrapText(scheduleLabel, width - 2 * margin - 3, font, 7)) {
        if (y < 50) {
          newPage(true);
          restGroup = undefined;
          writeHeading();
        }
        write(line, margin, y, 7);
        y -= 10;
      }
    }
  }
  if (!grouped && !model.people.length && !restRows.length && (mode === "rest" || !hasHourPeople)) paragraph("Nenhum colaborador incluído nesta proposta.");
  if (mode !== "rest" && (!grouped || hourly.length)) {
    reportTitle = referencesOnly ? HOURS_WITHOUT_DAILY_SCHEDULE_LABEL : "Escala de horários";
    if (mode === "both" && !grouped) newPage(false);
    const description = referencesOnly ? "Horários por colaborador, sem marcações de trabalho na grade." : "Horários por colaborador.";
    let hoursGroup: PdfRosterGroup | undefined;
    const capacityShown = new Set<string>();
    const widths = (weekly ? [0.2, 0.1, 0.05, 0.23, 0.13, 0.08, 0.21] : [0.27, 0.18, 0.05, 0.27, 0.15, 0.08]).map(ratio => ratio * (width - 2 * margin));
    const headings = ["Matrícula / colaborador", "Cargo", "Código", "Horário", "Intervalo", "Jornada", ...(weekly ? ["Aplicação nas semanas"] : [])];
    const headerHeight = cellHeight(headerLines(headings, widths));
    const hoursHeader = () => tableHeadings(headings, widths);
    const rows = orderPdfRosterGroups(hourly).map(row => {
      const { employee } = row;
      const cells = [
        `${employee.registration} - ${employee.name}`,
        employee.role,
        row.code,
        [row.schedule, row.dateLabel].filter(Boolean).join("\n"),
        row.interval,
        row.daily === "Não apurada" ? "—" : row.daily,
        ...(weekly ? [row.application] : []),
      ];
      const lines = cells.map((value, index) => value.split("\n").flatMap(part => wrapText(part, widths[index] - 7, index === 0 ? bold : font, 8.5)));
      const capacity = capacities.get(employee.sector);
      const group = { employee, baseReferenceOnly: !referencesOnly && row.baseReferenceOnly };
      const title = pdfRosterGroupTitle(group);
      return {
        ...group,
        lines,
        title,
        sectorHeight: sectionHeight(title) + headerHeight + (capacity ? textHeight(nominalReportText(capacity, workspace.input), 8) + 4 : 0),
      };
    });
    const first = rows[0];
    if (grouped && first && y - sectionHeight(reportTitle) - textHeight(description) - first.sectorHeight - firstRowHeight(first.lines) < 45) newPage(false);
    section(reportTitle);
    paragraph(description);
    for (const row of rows) {
      const { employee, lines, title, sectorHeight } = row;
      if (y - firstRowHeight(lines) - (samePdfRosterGroup(hoursGroup, row) ? 0 : sectorHeight) < 45) {
        newPage(false);
        hoursGroup = undefined;
      }
      if (!samePdfRosterGroup(hoursGroup, row)) {
        section(title);
        hoursGroup = row;
        const capacity = capacities.get(employee.sector);
        if (capacity && !capacityShown.has(employee.sector)) {
          paragraph(nominalReportText(capacity, workspace.input), 8);
          y -= 4;
          capacityShown.add(employee.sector);
        }
        hoursHeader();
      }
      paginatedRow(
        lines,
        widths,
        8.5,
        index => index === 0,
        () => {
          newPage(false);
          section(`${title} (continuação)`);
          hoursHeader();
        },
      );
    }
  }
  const holidayWorkRows = view?.holidayWorkRows.filter(row => !grouped || row.employee.sector === sectionSector) ?? [];
  if (holidayWorkRows.length) {
    section("Trabalho em feriado fechado");
    paragraph("Horas trabalhadas informadas. Não alteram a grade nem a cobertura e não apuram a folha.");
    for (const { employee, date, workedMinutes, category } of holidayWorkRows) {
      paragraph(
        `${reportPeriod(date)} | ${employee.registration} - ${employee.name} | ${HOLIDAY_WORK_CATEGORY_LABELS[category]} | ${holidayWorkDurationLabel(workedMinutes)}`,
      );
    }
  }
  if (model.excluded.length) {
    section("Colaboradores não incluídos — relação separada");
    for (const { employee, code, reason } of model.excluded) {
      paragraph(`${code} | ${employee.sector} | ${employee.registration} - ${employee.name} | ${employee.role}`, 9, true);
      paragraph(`Motivo: ${reason}`);
    }
  }
  if (coverage.length) {
    reportTitle = "Desfalques de cobertura";
    const widths = [0.2, 0.19, 0.1, 0.1, 0.07, 0.1, 0.09, 0.15].map(ratio => (width - 2 * margin) * ratio);
    const headings = [
      "Setor / referência",
      "Data / faixa do pico",
      "Escalados na faixa",
      "Referência na faixa",
      "Maior falta simultânea (pessoas)",
      "Duração do pico",
      "Dias com falta em algum horário",
      "Horas de equipe em falta no mês",
    ];
    const tableHeader = () => tableHeadings(headings, widths);
    const continuation = () => {
      newPage(false);
      tableHeader();
    };
    const rows = coverage.map(row => {
      const data = coverageReportCells(row).map(spreadsheetText);
      const cells = [`${data[0]}\n${data[1]}`, `${data[5]}\n${data[6]}`, data[2], data[3], data[4], data[7], data[8], data[9]];
      return cells.map((cell, index) => cell.split("\n").flatMap(part => wrapText(part, widths[index] - 7, index === 0 ? bold : font, 8)));
    });
    const observations = coverage.map(
      row => `Na faixa do pico: ${coverageReportCells(row)[11]}. Duração somada das faixas com falta: ${spreadsheetText(coverageReportCells(row)[10])}.`,
    );
    const origin = `Revisão ${workspace.revision}. Cada linha indica se a referência é confirmada ou estimada.`;
    const introHeight = sectionHeight(reportTitle) + textHeight(origin, 8) + cellHeight(headerLines(headings, widths));
    const firstBlockHeight = firstRowHeight(rows[0]) + textHeight(observations[0], 8) + 8;
    if (!grouped || y - introHeight - firstBlockHeight < 45) newPage(false);
    section(reportTitle);
    paragraph(origin, 8);
    tableHeader();
    for (const [index, lines] of rows.entries()) {
      const observation = observations[index];
      if (y - cellHeight(lines) - textHeight(observation, 8) - 8 < 45) continuation();
      paginatedRow(lines, widths, 8, index => index === 0, continuation);
      paragraph(observation, 8);
    }
  }
}
