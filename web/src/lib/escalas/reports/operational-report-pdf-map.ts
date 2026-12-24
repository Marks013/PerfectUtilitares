import { rgb } from "pdf-lib";
import { escalaDuration } from "../presentation/presentation";
import type { OperationalCoverageMap } from "../staffing/operational-coverage-map";
import type { OperationalPresenceRow } from "./operational-report";
import type { ReportCanvas } from "./operational-report-pdf-canvas";

export function createCoverageMapRenderers(canvas: ReportCanvas) {
  const { font, width, margin, available, wrap, text, newPage, paragraph, table, timeRange, bars, timeline } = canvas;
  const signalLabel = (signal: OperationalCoverageMap["critical"], marginSignal = false) => {
    if (!signal) return "Não identificada";
    const hint = signal.ruler === "CONFIRMED" ? "mínimo informado" : "referência estimada";
    const reading = marginSignal ? `+${signal.people} de margem` : signal.people ? `falta ${signal.people}` : "no limite";
    const roles = signal.roles.length ? ` | Função: ${signal.roles.join(", ")}` : "";
    return `${timeRange(signal)} | ${reading} | ${hint}\n${signal.present} previstas / ${signal.required} de referência${roles}`;
  };
  const coverageMap = (map: OperationalCoverageMap | null) => {
    if (!map || map.start === null || map.end === null || map.end <= map.start || !map.windows.length) {
      paragraph(
        map?.closed
          ? "Loja fechada neste dia. Não há janela de atendimento a comparar."
          : "Sem horários ou referências para traçar o mapa deste dia no recorte selecionado.",
      );
      if (map?.incomplete) paragraph("Dados incompletos. A ausência de marcações não significa zero pessoas trabalhando.");
      return;
    }
    const { start, end } = map;
    const window = timeRange({ start, end });
    const workWindow =
      map.firstEntry !== null && map.lastExit !== null
        ? `Trabalho com horário no dia: ${timeRange({ start: map.firstEntry, end: map.lastExit })}.`
        : "Sem faixa de trabalho com horário definido.";
    paragraph(`Faixa analisada: ${window}. ${workWindow}${map.closed ? " Loja fechada no calendário." : ""}`, 9);
    const peopleLabel = (count: number) => (count === 1 ? "1 pessoa" : `${count} pessoas`);
    const highlights = [
      ["Pico de presença prevista", map.peak?.present ? `${timeRange(map.peak)} | ${peopleLabel(map.peak.present)}` : "Sem presença com horário"],
      ["Menor presença conhecida", map.lowest ? `${timeRange(map.lowest)} | ${peopleLabel(map.lowest.present)}` : "Não apurada"],
      [
        "Maior concentração de pausas",
        map.pausePeak && map.pausePeak.meal + map.pausePeak.paidPause
          ? `${timeRange(map.pausePeak)} | ${peopleLabel(map.pausePeak.meal + map.pausePeak.paidPause)}`
          : "Nenhuma pausa registrada na faixa",
      ],
      ...(map.demandPeak
        ? [
            [
              map.demandPeak.ruler === "CONFIRMED" ? "Maior mínimo informado" : "Maior referência estimada",
              `${timeRange(map.demandPeak)} | ${map.demandPeak.sector} | ${peopleLabel(map.demandPeak.required)}`,
            ],
          ]
        : []),
    ];
    // The first bar is canonical WORK. The other bands show its composition and
    // pauses independently; their heights must not imply additive attendance.
    const tracks = [
      { key: "present", label: "Trabalhando" },
      { key: "first", label: "Primeiro bloco" },
      { key: "later", label: "Segundo bloco e seguintes" },
      { key: "meal", label: "Intervalo (inclui almoço)" },
      { key: "paidPause", label: "Pausa remunerada" },
    ] as const;
    const plotLeft = margin + 137,
      plotWidth = available - 151,
      bandHeight = 20,
      barHeight = 13;
    const { x: plotX, ticks } = timeline(start, end, plotLeft, plotLeft + plotWidth);
    const scale = map.windows.reduce((maximum, slice) => Math.max(maximum, ...tracks.map(track => slice[track.key])), 1);
    if (canvas.y - tracks.length * bandHeight - 38 < 50) newPage();
    for (const minute of ticks) {
      const label = escalaDuration(minute);
      text(label, plotX(minute) - font.widthOfTextAtSize(label, 7.5) / 2, canvas.y, 7.5);
    }
    canvas.y -= 10;
    for (const track of tracks) {
      const bottom = canvas.y - barHeight;
      text(track.label, margin, bottom + 4, 8.5, true);
      canvas.page.drawRectangle({ x: plotLeft, y: bottom, width: plotWidth, height: barHeight, color: rgb(0.94, 0.96, 0.98) });
      for (const minute of ticks)
        canvas.page.drawLine({ start: { x: plotX(minute), y: bottom }, end: { x: plotX(minute), y: canvas.y }, thickness: 0.45, color: rgb(0.67, 0.72, 0.78) });
      for (const slice of map.windows) {
        if (!slice[track.key]) continue;
        canvas.page.drawRectangle({
          x: plotX(slice.start),
          y: bottom,
          width: plotX(slice.end) - plotX(slice.start),
          height: (slice[track.key] / scale) * barHeight,
          color: bars[track.key],
        });
      }
      canvas.y -= bandHeight;
    }
    paragraph(`Altura das barras: 0 a ${scale} pessoas, na mesma escala. Pausas não contam como trabalho. Presença prevista não mede demanda.`, 8);
    paragraph(highlights.map(([label, detail]) => `${label}: ${detail}.`).join("\n"), 9);
    if (map.critical) paragraph(`Faixa mais frágil | ${map.critical.sector}: ${signalLabel(map.critical).replace("\n", " · ")}.`, 9);
    if (map.margin)
      paragraph(
        `Maior margem frente ao mínimo informado | ${map.margin.sector}: ${signalLabel(map.margin, true).replace("\n", " · ")}. A margem indica faixa a revisar, não autorização para reduzir a equipe.`,
        9,
      );
    table(
      ["Setor", "Pico: pessoas", "Faixa mais frágil", "Maior margem frente ao mínimo"],
      map.sectors.map(row => [
        row.sector,
        String(row.peak),
        row.critical ? signalLabel(row.critical) : row.incomplete ? "Dados incompletos" : "Não identificada",
        signalLabel(row.margin, true),
      ]),
      [1.15, 0.65, 2, 2],
    );
    if (map.incomplete || map.staleEstimate || (!map.critical && !map.margin))
      paragraph(
        [
          map.incomplete ? "Dados incompletos: o mapa mostra apenas horários conhecidos. Falta e margem não foram apuradas nas faixas com lacunas." : "",
          map.staleEstimate ? "A referência estimada está desatualizada; não foi usada para indicar falta ou margem." : "",
          !map.critical && !map.margin ? "Sem sinal apurado de fragilidade ou margem. Não conclua que há equipe a mais apenas pelo pico de presença." : "",
        ]
          .filter(Boolean)
          .join("\n"),
        8,
      );
    if (map.shifts.length) {
      if (canvas.y < 91) newPage();
      paragraph(
        "Turnos com trabalho no dia: horários cadastrados. Pessoas podem se repetir entre turnos; não some esta coluna. Após 24:00, leia o dia seguinte.",
        8,
      );
      const limit = 8;
      table(
        ["Turno", "Períodos de trabalho", "Intervalos e pausas", "Pessoas"],
        map.shifts
          .slice(0, limit)
          .map(shift => [
            shift.label,
            shift.periods.map(timeRange).join(" / "),
            shift.breaks.map(interval => timeRange(interval) + (interval.paid ? " (remunerada)" : "")).join(" / ") || "Não há",
            String(shift.people),
          ]),
        [1.1, 2, 2, 0.6],
      );
      if (map.shifts.length > limit)
        paragraph(`Outros ${map.shifts.length - limit} turnos estão no gráfico; consulte Jornadas e turnos para o detalhamento.`, 8);
    }
  };
  const workerTimeline = (map: OperationalCoverageMap, sectorPresence: OperationalPresenceRow[]) => {
    const rows = sectorPresence.filter(row => row.segments.length > 0);
    if (!rows.length) {
      paragraph("Nenhum trabalhador com horário registrado neste setor no dia selecionado.");
      return;
    }
    const segments = rows.flatMap(row => row.segments);
    const start = segments.reduce((value, segment) => Math.min(value, segment.start), map?.start ?? 1440);
    const end = segments.reduce((value, segment) => Math.max(value, segment.end), map?.end ?? 0);
    const plotLeft = margin + 206,
      plotRight = width - margin - 14;
    const { x: plotX, ticks } = timeline(start, end, plotLeft, plotRight);
    const legend = [
      { key: "first", label: "Trabalho (todos os blocos)" },
      { key: "meal", label: "Intervalo" },
      { key: "paidPause", label: "Pausa remunerada" },
    ] as const;
    paragraph("Turnos previstos no recorte do dia. Barras na escala de minutos; marcações exatas abaixo de cada linha.", 8);
    const hasCivilFallback = segments.some(segment => segment.kind === "WORK" && !("block" in segment && segment.block));
    if (hasCivilFallback) paragraph("Em registros sem bloco identificado, a ordem dos trechos é a visível no dia civil.", 8);
    if (start === 0 || end === 1440)
      paragraph("O gráfico mostra só o trecho deste dia civil. Turnos atravessando a meia-noite podem começar no dia anterior ou terminar no próximo.", 8);
    const omitted = sectorPresence.length - rows.length;
    if (omitted > 0)
      paragraph(
        `${omitted} ${omitted === 1 ? "pessoa sem marcações ficou" : "pessoas sem marcações ficaram"} fora deste gráfico. Para ver os demais estados, consulte a grade.`,
        8,
      );
    const axis = () => {
      let legendX = plotLeft;
      for (const { key, label } of legend) {
        canvas.page.drawRectangle({ x: legendX, y: canvas.y - 2, width: 8, height: 8, color: bars[key] });
        text(label, legendX + 12, canvas.y, 8);
        legendX += font.widthOfTextAtSize(label, 8) + 28;
      }
      canvas.y -= 16;
      text("Colaborador / cargo / setor", margin, canvas.y, 8, true);
      for (const minute of ticks) {
        const label = escalaDuration(minute);
        text(label, plotX(minute) - font.widthOfTextAtSize(label, 7.5) / 2, canvas.y, 7.5);
      }
      canvas.y -= 12;
    };
    if (canvas.y < 105) newPage();
    axis();
    for (const row of rows) {
      let workIndex = 0;
      const colored = row.segments.map(segment => {
        if (segment.kind !== "WORK") return { segment, key: segment.kind === "PAID_BREAK" ? ("paidPause" as const) : ("meal" as const) };
        workIndex += 1;
        const later = "block" in segment && segment.block ? segment.block === "LATER" : workIndex > 1;
        return { segment, key: later ? ("later" as const) : ("first" as const) };
      });
      const captions = { first: "1º", later: "2º+", meal: "Intervalo", paidPause: "Pausa remun." };
      // Put the exact times below the bars so small segments and dense changes
      // stay readable without labels overlapping on the time axis.
      const clocks = wrap(colored.map(({ segment, key }) => `${captions[key]} ${timeRange(segment)}`).join("  |  "), plotRight - plotLeft, 7.5);
      const names = wrap(`${row.label}\n${row.role} / ${row.sector}`, plotLeft - margin - 14, 8);
      const linesPerPart = 32;
      for (let offset = 0; offset < Math.max(names.length, clocks.length); offset += linesPerPart) {
        const nameLines = names.slice(offset, offset + linesPerPart),
          clockLines = clocks.slice(offset, offset + linesPerPart);
        const rowHeight = Math.max(27, 16 + clockLines.length * 9, nameLines.length * 10 + 6);
        if (canvas.y - rowHeight < 44) {
          newPage();
          axis();
        }
        nameLines.forEach((line, index) => {
          text(line, margin, canvas.y - 7 - index * 10, 8, offset === 0 && index === 0);
        });
        const base = canvas.y - 11;
        if (offset === 0) {
          canvas.page.drawRectangle({ x: plotLeft, y: base, width: plotRight - plotLeft, height: 10, color: rgb(0.94, 0.96, 0.98) });
          for (const minute of ticks)
            canvas.page.drawLine({
              start: { x: plotX(minute), y: base },
              end: { x: plotX(minute), y: base + 10 },
              thickness: 0.4,
              color: rgb(0.67, 0.72, 0.78),
            });
          for (const { segment, key } of colored)
            canvas.page.drawRectangle({ x: plotX(segment.start), y: base, width: plotX(segment.end) - plotX(segment.start), height: 10, color: bars[key] });
        }
        clockLines.forEach((line, index) => {
          text(line, plotLeft, base - 9 - index * 9, 7.5);
        });
        canvas.y -= rowHeight;
      }
    }
  };
  return { coverageMap, workerTimeline };
}
