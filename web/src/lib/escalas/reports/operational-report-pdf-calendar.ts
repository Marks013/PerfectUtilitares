import { rgb } from "pdf-lib";
import { EscalaError } from "../errors";
import { dayOfWeek } from "../dates";
import { rosterPdfColor } from "../presentation/roster-colors";
import { escalaDateLabel } from "../presentation/presentation";
import { sortRestEntries } from "../presentation/order";
import type { OperationalReportModel } from "./operational-report";
import type { PeriodPdfHeader, ReportCanvas } from "./operational-report-pdf-canvas";

export function renderCalendarSection(canvas: ReportCanvas, model: OperationalReportModel, period?: PeriodPdfHeader) {
  const { font, bold, civilDate, calendarCode, margin, available, clean, wrap, text, newPage, paragraph } = canvas;
  const people = model.people;
  const weeks = model.calendar.weeks;
  const identityWidth = 220,
    totalsWidth = 102,
    totalWidth = totalsWidth / 3,
    cellSize = 7.4;
  const byEmployee = new Map(model.calendar.people.map(row => [row.employeeId, row]));
  const calendarPeople = sortRestEntries(people.filter(person => byEmployee.has(person.employee.id)));
  const largestCode = Math.max(0, ...model.calendar.people.flatMap(person => person.cells.map(cell => font.widthOfTextAtSize(clean(cell.code), cellSize))));
  const fullMonthFits = largestCode <= (available - identityWidth - totalsWidth) / model.dates.length - 2;
  const blocks = fullMonthFits
    ? [model.dates]
    : Array.from({ length: Math.ceil(weeks.length / 3) }, (_, i) => weeks.slice(i * 3, i * 3 + 3).flatMap(week => week.dates));
  const colors = { FF: rgb(0.84, 0.92, 0.97), FM: rgb(0.99, 0.89, 0.79), PL: rgb(0.91, 0.88, 0.97) };
  for (const [i, dates] of blocks.entries()) {
    if (i) newPage();
    const dayWidth = (available - identityWidth - totalsWidth) / dates.length;
    const dateSize = Math.min(7.2, ...dates.map(date => (dayWidth - 2.2) / bold.widthOfTextAtSize(escalaDateLabel(date).split(" ")[1], 1)));
    const cell = (
      value: string,
      x: number,
      top: number,
      measure: number,
      rowHeight: number,
      fill = rgb(1, 1, 1),
      size = cellSize,
      strong = false,
      centered = true,
    ) => {
      canvas.page.drawRectangle({
        x,
        y: top - rowHeight,
        width: measure,
        height: rowHeight,
        color: fill,
        borderColor: rgb(0.76, 0.82, 0.87),
        borderWidth: 0.35,
      });
      wrap(value, measure - (centered ? 2 : 6), size, strong).forEach((line, index) => {
        text(line, centered ? x + (measure - (strong ? bold : font).widthOfTextAtSize(line, size)) / 2 : x + 3, top - 11 - index * 10, size, strong);
      });
    };
    const header = () => {
      paragraph("FF = folga fixa configurada; FM = folga móvel; AF = afastamento (férias ou outro motivo não informado) ou desligamento.", 8);
      paragraph(
        period
          ? "FE = feriado fechado; PL = plantão; ENC = sem horário fixo; SH = horário incompleto; P = dia pendente; FV = fora do vínculo; — = fora do recorte individual; T01... = horário na revisão do dia."
          : "FE = feriado fechado; PL = plantão; SH = sem horário definido; P = dia pendente; FV = fora do vínculo; T01... = horários da escala.",
        8,
      );
      if (calendarPeople.length < people.filter(person => person.employee.planningEnabled !== false).length) {
        paragraph("Afastamentos sem retorno previsto não aparecem na grade de folgas; os totais do recorte foram mantidos.", 8);
      }
      const includedDates = new Set(dates);
      const weekStarts = weeks.filter(week => week.dates.some(date => includedDates.has(date))).map(week => civilDate(week.start).slice(0, 5));
      paragraph(`Semanas iniciadas em ${weekStarts.join(", ")} | Domingos destacados no cabeçalho | Totais ${period ? "do período" : "do mês no recorte"}`, 8);
      const top = canvas.y,
        fill = rgb(0.88, 0.93, 0.97);
      cell("Setor", margin, top, 58, 42, fill, 8, true);
      cell("Matrícula / nome\nCargo / folga fixa", margin + 58, top, identityWidth - 58, 42, fill, 8, true, false);
      for (const [index, week] of weeks.entries()) {
        const included = week.dates.filter(date => includedDates.has(date));
        if (!included.length) continue;
        const x = margin + identityWidth + dates.indexOf(included[0]) * dayWidth;
        const weekWidth = included.length * dayWidth,
          number = index + 1;
        cell(weekWidth < 60 ? `S${number}` : `Semana ${number}`, x, top, weekWidth, 18, fill, 8, true);
      }
      dates.forEach((date, index) => {
        const x = margin + identityWidth + index * dayWidth;
        cell(`${date.slice(8)}\n${escalaDateLabel(date).split(" ")[1]}`, x, top - 18, dayWidth, 24, fill, dateSize, true);
        if (dayOfWeek(date) === 6) canvas.page.drawRectangle({ x, y: top - 20, width: dayWidth, height: 2, color: rgb(0.14, 0.23, 0.33) });
      });
      ["Dom. de\nfolga", "Sáb. de\nfolga", "Dias de\ntrabalho"].forEach((label, index) => {
        cell(label, margin + available - totalsWidth + index * totalWidth, top, totalWidth, 42, fill, 7, true);
      });
      canvas.y -= 42;
    };
    const footer = () => {
      const totals = new Map(model.calendar.days.map(day => [day.date, day]));
      for (const [index, label] of ["Trabalhando, incluindo plantões", "Folgas no dia"].entries()) {
        cell(label, margin, canvas.y, identityWidth, 15, rgb(0.93, 0.96, 0.98), 7.6, true, false);
        dates.forEach((date, j) => {
          const total = index === 0 ? totals.get(date)?.working : totals.get(date)?.off;
          cell(
            total === null || total === undefined ? "?" : String(total),
            margin + identityWidth + j * dayWidth,
            canvas.y,
            dayWidth,
            15,
            rgb(0.93, 0.96, 0.98),
          );
        });
        canvas.y -= 15;
      }
      canvas.y -= 11;
      text(
        "Totais do recorte selecionado. ? = total diário pendente; + = total individual incompleto. Esta escala não substitui o registro de ponto.",
        margin,
        canvas.y,
        7.5,
      );
      canvas.y -= 11;
      text("Mínimo e saldo diários não apurados. A comparação disponível considera a equipe necessária em cada horário.", margin, canvas.y, 7.5);
      canvas.y -= 14;
    };
    header();
    for (const person of calendarPeople) {
      const row = byEmployee.get(person.employee.id);
      if (!row) throw new EscalaError(422, "ESCALA_OPERATIONAL_MODEL_INVALID", "A composição do relatório está incompleta. Os dados foram mantidos.");
      const fixed = period
        ? "conforme grade de cada revisão"
        : row.fixedOffDays.map(day => ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"][day]).join(", ") || "não configurada";
      const identity = wrap(`${person.employee.registration} - ${person.employee.name}\n${person.employee.role}\nFixa: ${fixed}`, identityWidth - 64, 8);
      const sectorLines = wrap(person.employee.sector, 52, 7.4);
      const lines = Math.max(identity.length, sectorLines.length);
      let offset = 0;
      while (offset < lines) {
        if (canvas.y < 125 || (offset === 0 && lines * 10 + 8 < 250 && canvas.y - Math.max(30, lines * 10 + 8) < 90)) {
          footer();
          newPage();
          header();
        }
        const remaining = Math.floor((canvas.y - 100) / 10),
          count = Math.min(lines - offset, Math.max(1, remaining));
        const rowHeight = Math.max(30, count * 10 + 8);
        if (rowHeight > canvas.y - 90) {
          footer();
          newPage();
          header();
          continue;
        }
        cell(sectorLines.slice(offset, offset + count).join("\n"), margin, canvas.y, 58, rowHeight, rgb(1, 1, 1), 7.4, false, false);
        cell(identity.slice(offset, offset + count).join("\n"), margin + 58, canvas.y, identityWidth - 58, rowHeight, rgb(1, 1, 1), 8, false, false);
        dates.forEach((date, j) => {
          const code = row.cells.find(day => day.date === date)?.code ?? (period ? "—" : "NP");
          const fill = colors[code as keyof typeof colors] ?? rgb(...rosterPdfColor(code));
          cell(calendarCode(code), margin + identityWidth + j * dayWidth, canvas.y, dayWidth, rowHeight, fill);
        });
        [row.totals.sundayOff, row.totals.saturdayOff, row.totals.worked].forEach((total, j) => {
          const unknown = [row.totals.unknownSundays, row.totals.unknownSaturdays, row.totals.unassigned][j];
          cell(
            String(total) + (unknown ? "+" : ""),
            margin + available - totalsWidth + j * totalWidth,
            canvas.y,
            totalWidth,
            rowHeight,
            rgb(0.97, 0.98, 0.99),
            8,
            true,
          );
        });
        canvas.y -= rowHeight;
        offset += count;
        if (offset < lines) {
          footer();
          newPage();
          header();
        }
      }
    }
    footer();
  }
}
