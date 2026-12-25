import { rgb } from "pdf-lib";
import { dayOfWeek } from "../dates";
import { escalaDateLabel, escalaDuration } from "../presentation/presentation";
import { coverageObservation, coverageReportRows, type OperationalReportModel, type OperationalPresenceRow } from "./operational-report";
import type { PeriodPdfHeader, ReportCanvas } from "./operational-report-pdf-canvas";

export function renderSummarySection(canvas: ReportCanvas, model: OperationalReportModel, period?: PeriodPdfHeader) {
  const { paragraph, table, duration } = canvas;
  paragraph(
    "Cada colaborador é contado uma vez por dia, conforme sua situação na escala. Plantões e jornadas sem horário definido não entram no cálculo de presença por horário.",
  );
  const days = model.operations.days;
  const total = (field: "workTimed" | "workWithoutClock" | "duty" | "off" | "absence" | "holiday" | "unassigned") =>
    days.reduce((sum, day) => sum + day.counts[field], 0);
  paragraph(
    `Totais ${period ? "do período" : "do mês"}: trabalho com horário ${total("workTimed")}; trabalho sem horário ${total("workWithoutClock")}; plantões ${total("duty")}; folgas ${total("off")}; afastamentos ${total("absence")}; feriados ${total("holiday")}; dias pendentes ${total("unassigned")}.`,
  );
  paragraph(
    `Folgas aos sábados: ${days.filter(day => dayOfWeek(day.date) === 5).reduce((sum, day) => sum + day.counts.off, 0)}; folgas aos domingos: ${days.filter(day => dayOfWeek(day.date) === 6).reduce((sum, day) => sum + day.counts.off, 0)}.`,
  );
  table(
    ["Dia / setor", "Com horário", "Sem horário", "Plantão", "Folga", "Afastamento", "Feriado", "Pendente", "Tempo de trabalho"],
    days.map(day => [
      `${escalaDateLabel(day.date)}\n${day.sector}`,
      String(day.counts.workTimed),
      String(day.counts.workWithoutClock),
      String(day.counts.duty),
      String(day.counts.off),
      String(day.counts.absence),
      String(day.counts.holiday),
      String(day.counts.unassigned),
      day.workPersonMinutes === null ? `Não apurado; conhecido: ${duration(day.knownWorkPersonMinutes)}` : duration(day.workPersonMinutes),
    ]),
    [1.2, 1, 1, 0.7, 0.7, 0.7, 1, 1, 1.2],
  );
  const excluded = model.excluded;
  if (excluded.length) paragraph(`Não incluídos: ${excluded.length}. Relação separada da equipe prevista.`);
  if (days.some(day => day.status === "PARTIAL")) paragraph("Dados com lacunas: horas totais não apuradas; os estados conhecidos foram preservados.");
}

export function renderPresenceSection(canvas: ReportCanvas, model: OperationalReportModel) {
  const { stateText, margin, available, wrap, text, newPage, paragraph, table, duration } = canvas;
  paragraph(
    "Azul escuro: trabalhando; cinza: intervalo; azul claro: pausa remunerada. Nenhuma pausa conta como presença. O mapa mostra o período de 00:00 a 24:00.",
  );
  const day = model.calendar.days.find(day => day.date === model.options.date);
  if (day)
    paragraph(
      `Colaboradores previstos: ${day.working ?? `total pendente (${day.knownWorking} já definidos)`}; plantões: ${day.duty}; ` +
        `sem horário definido: ${day.withoutClock}; folgas: ${day.off ?? `total pendente (${day.knownOff} já definidas)`}; ` +
        `afastamentos: ${day.absence}; feriados fechados: ${day.holiday}; dias pendentes: ${day.unassigned}.`,
    );
  if (model.operations.days.some(day => day.date === model.options.date && day.status === "PARTIAL"))
    paragraph("Com horário: contagem conhecida. Registros ou relógios pendentes não são presença zero.");
  const plotX = margin + 240,
    plotWidth = available - 240;
  const axis = () => {
    text("Matrícula / nome / cargo / setor", margin, canvas.y, 8, true);
    for (let hour = 0; hour <= 24; hour += 2) text(`${String(hour).padStart(2, "0")}:00`, plotX + (hour / 24) * (plotWidth - 28) - 9, canvas.y, 7);
    canvas.y -= 18;
  };
  axis();
  for (const row of model.presence) {
    const names = wrap(`${row.label}\n${row.role} | ${row.sector}`, 225, 8.5),
      states = wrap(stateText(row.state), plotWidth - 28, 8);
    const rowHeight = Math.max(36, names.length * 12 + 8, row.segments.length ? 0 : states.length * 11 + 8);
    if (canvas.y - rowHeight < 45) {
      newPage();
      axis();
    }
    names.forEach((line, i) => {
      text(line, margin, canvas.y - i * 12, 8.5);
    });
    for (let hour = 0; hour <= 24; hour++)
      canvas.page.drawLine({
        start: { x: plotX + (hour / 24) * (plotWidth - 28), y: canvas.y - 20 },
        end: { x: plotX + (hour / 24) * (plotWidth - 28), y: canvas.y + 3 },
        thickness: 0.3,
        color: rgb(0.86, 0.89, 0.92),
      });
    canvas.page.drawLine({
      start: { x: plotX, y: canvas.y - 10 },
      end: { x: plotX + plotWidth - 28, y: canvas.y - 10 },
      thickness: 0.4,
      color: rgb(0.79, 0.83, 0.88),
    });
    for (const segment of row.segments)
      canvas.page.drawRectangle({
        x: plotX + (segment.start / 1440) * (plotWidth - 28),
        y: canvas.y - 16,
        width: ((segment.end - segment.start) / 1440) * (plotWidth - 28),
        height: 12,
        color: segment.kind === "WORK" ? rgb(0.14, 0.23, 0.33) : segment.kind === "BREAK" ? rgb(0.78, 0.8, 0.82) : rgb(0.62, 0.73, 0.86),
      });
    if (!row.segments.length)
      for (const [i, line] of states.entries()) {
        text(line, plotX, canvas.y - i * 11, 8);
      }
    canvas.y -= rowHeight;
  }
  paragraph("Entradas, saídas e intervalos previstos para o dia. Todos os períodos de trabalho são apresentados.", 8);
  table(
    ["Colaborador / setor", "Entradas e saídas", "Intervalos / pausas", "Tempo de trabalho"],
    model.presence.map((row: OperationalPresenceRow) => [
      `${row.label}\n${row.role} | ${row.sector}`,
      row.segments.some(segment => segment.kind === "WORK")
        ? row.segments
            .filter(segment => segment.kind === "WORK")
            .map(segment => `${escalaDuration(segment.start)}-${escalaDuration(segment.end)}`)
            .join(" / ")
        : stateText(row.state),
      row.segments
        .filter(segment => segment.kind !== "WORK")
        .map(
          segment => `${escalaDuration(segment.start)}-${escalaDuration(segment.end)}${segment.kind === "PAID_BREAK" ? " (remunerada; sem atendimento)" : ""}`,
        )
        .join(" / ") || "Sem pausa observada no recorte",
      row.segments.length
        ? duration(row.segments.reduce((sum, segment) => sum + (segment.kind === "WORK" ? segment.end - segment.start : 0), 0))
        : "Não apurado",
    ]),
    [2.2, 2.2, 2, 0.9],
  );
  const totalMinutes = model.presenceWindows.reduce((sum, window) => sum + window.present * (window.end - window.start), 0);
  paragraph(
    `Tempo de trabalho previsto: ${duration(totalMinutes)} de equipe, somando os colaboradores com horário definido. Plantões e jornadas sem horário não entram nesse total.`,
  );
  table(
    ["Horário", "Colaboradores trabalhando", "Em intervalo ou pausa"],
    model.presenceWindows.map(window => [`${escalaDuration(window.start)}-${escalaDuration(window.end)}`, String(window.present), String(window.pause)]),
    [1.5, 1, 1.5],
  );
}

export function renderCoverageSection(canvas: ReportCanvas, model: OperationalReportModel, period?: PeriodPdfHeader) {
  const { margin, available, text, newPage, paragraph, table, duration } = canvas;
  paragraph(`Comparação simultânea por faixa e setor, revisão ${model.revision}. Mínimo informado e referência estimada permanecem separados.`);
  if (model.coverage) {
    const basis = model.coverage.context.basis;
    const states = { VALID: "válida", MISSING: "ausente", STALE: "desatualizada", NOT_REQUIRED: "sem referência estimada" };
    paragraph(
      `Referência de cobertura ${basis.origin === "PERSISTED" ? "da escala salva" : "do planejamento"}, revisão ${model.revision}: ${states[basis.status]}.`,
    );
  }
  const rows = coverageReportRows(model.coverage);
  if (!rows.length) paragraph("Sem referência de cobertura disponível.");
  for (const row of rows) {
    const peak = row.peak;
    table(
      [
        "Referência",
        "Data / faixa do pico",
        "Escalados na faixa",
        "Referência na faixa",
        "Maior falta simultânea",
        "Duração do pico",
        "Dias com falta em algum horário",
        `Horas de equipe em falta ${period ? "no recorte" : "no mês"}`,
      ],
      [
        [
          `${row.sector}\n${row.requiredPersonMinutes === 0 ? "Sem referência positiva" : row.label}`,
          peak ? `${escalaDateLabel(peak.date)}\n${escalaDuration(peak.start)}-${escalaDuration(peak.end)}` : "Sem ocorrência apurada",
          peak ? String(peak.presentTimed) : "—",
          peak ? String(peak.required) : "—",
          peak ? String(peak.missing) : row.status === "COVERED" ? "0" : "—",
          peak ? duration(peak.durationMinutes) : "—",
          row.daysWithGap === null ? "Não apurado" : String(row.daysWithGap),
          duration(row.deficitPersonMinutes),
        ],
      ],
      [1.7, 1.5, 1, 1, 0.7, 0.9, 1, 1.2],
    );
    paragraph(
      `Na faixa do pico: ${coverageObservation(row).replace("Pausa:", "Intervalo:").replace("OFF:", "Folga:").replace("Sem relógio:", "Sem horário definido:")}. Duração somada das faixas com falta: ${duration(row.minutesWithGap)}.`,
    );
    if (peak) {
      const scale = Math.max(1, peak.required, peak.presentTimed),
        barWidth = available - 170;
      if (canvas.y - 55 < 45) newPage();
      text("Escalados na faixa", margin, canvas.y);
      canvas.page.drawRectangle({ x: margin + 140, y: canvas.y - 3, width: (peak.presentTimed / scale) * barWidth, height: 10, color: rgb(0.14, 0.23, 0.33) });
      canvas.y -= 20;
      text("Referência", margin, canvas.y);
      canvas.page.drawRectangle({ x: margin + 140, y: canvas.y - 3, width: (peak.required / scale) * barWidth, height: 10, color: rgb(0.62, 0.73, 0.86) });
      canvas.y -= 25;
    }
  }
}
