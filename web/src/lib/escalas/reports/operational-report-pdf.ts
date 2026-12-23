import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { EscalaError } from "../errors";
import { HOURS_WITHOUT_DAILY_SCHEDULE_LABEL } from "../export/export-labels";
import { dayOfWeek } from "../dates";
import { rosterPdfColor } from "../roster-colors";
import { escalaDateLabel, escalaDuration } from "../presentation";
import { compareProposedSchedules, compareSectors, sortRestEntries } from "../order";
import type { OperationalCoverageMap } from "../staffing/operational-coverage-map";
import { HOLIDAY_WORK_CATEGORY_LABELS, holidayWorkDurationLabel, type HolidayWorkReportRow } from "../export/export";
import { coverageObservation, coverageReportRows, type OperationalReportModel, type OperationalPresenceRow } from "./operational-report";
import { OPERATIONAL_REPORT_SECTION_LABELS } from "./operational-report-contracts";
import { lastChangeLine, latestVariants, withoutSaturdayClock } from "../imports/latest-clock";

/** Quem mudou de horário entra só com o atual. */
function currentVariants(person: OperationalReportModel["people"][number]) {
  const current = latestVariants(person);
  return current.length ? current : withoutSaturdayClock(person.proposedVariants).map(variant => ({ ...variant, changedOn: undefined }));
}

/** O sábado sem horário à vista continua contando entre os dias previstos da pessoa. */
function journeyVariants(person: OperationalReportModel["people"][number]) {
  const rows = currentVariants(person);
  return rows.length === 1 && !rows[0].changedOn
    ? [{ ...rows[0], dates: [...new Set(person.proposedVariants.flatMap(variant => variant.dates))].sort() }]
    : rows;
}

type PeriodPdfHeader = { period: string; sources: string; encOnly: boolean };
type OperationalPdfPart = { model: OperationalReportModel; sector?: string; sourcePeriod?: string; holidayWorkRows?: readonly HolidayWorkReportRow[] };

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

function reportMonthLabel(model: OperationalReportModel) {
  return new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${model.options.month}-01T12:00:00Z`));
}

function renderPart(
  document: PDFDocument,
  fonts: [PDFFont, PDFFont],
  { model, sector, sourcePeriod, holidayWorkRows }: OperationalPdfPart,
  period?: PeriodPdfHeader,
) {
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
  let page!: PDFPage;
  let y = 0,
    title = "";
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
    page.drawText(clean(value), { x, y: baseline, size, font: strong ? bold : font, color: rgb(0.12, 0.18, 0.26) });
  const newPage = () => {
    page = document.addPage([width, height]);
    const branchLines = wrap(model.branch, available - 20, 12, true);
    const metadata = wrap(
      period
        ? `Relatório de 21 a 20 | ${civilDate(period.period)} | Setor: ${sector}\n${period.sources}${period.encOnly ? " | Somente ENC" : ""}`
        : `${reportMonthLabel(model)} | Revisão ${model.revision} | ${model.status} | Planejamento da equipe\nPeríodo: ${civilDate(model.period)} | Atualizado em ${updated} | Semana: ${model.planningWeekLabel}`,
      available - 20,
      8,
    );
    const bandHeight = branchLines.length * 16 + metadata.length * 12 + 12;
    page.drawRectangle({ x: margin, y: height - margin - bandHeight, width: available, height: bandHeight, color: rgb(0.12, 0.27, 0.4) });
    y = height - margin - 16;
    for (const line of branchLines) {
      page.drawText(clean(line), { x: margin + 10, y, size: 12, font: bold, color: rgb(1, 1, 1) });
      y -= 16;
    }
    for (const line of metadata) {
      page.drawText(clean(line), { x: margin + 10, y, size: 8, font, color: rgb(1, 1, 1) });
      y -= 12;
    }
    y -= 17;
    for (const line of wrap(title, available, 11, true)) {
      text(line, margin, y, 11, true);
      y -= 16;
    }
    y -= 5;
  };
  const paragraph = (value: string, size = 9) => {
    for (const line of wrap(value, available, size)) {
      if (y < 50) newPage();
      text(line, margin, y, size);
      y -= size + 4;
    }
    y -= 4;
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
      if (y - headerHeight - 20 < 45) newPage();
      let x = margin;
      headerLines.forEach((lines, i) => {
        page.drawRectangle({
          x,
          y: y - headerHeight + 9,
          width: widths[i],
          height: headerHeight,
          color: rgb(0.89, 0.92, 0.96),
          borderColor: rgb(0.79, 0.83, 0.88),
          borderWidth: 0.4,
        });
        lines.forEach((line, j) => {
          text(line, x + padding, y - j * 12, 8.5, true);
        });
        x += widths[i];
      });
      y -= headerHeight;
    };
    header();
    for (const row of rows) {
      const lines = headings.map((_, i) => wrap(row[i] ?? "—", widths[i] - padding * 2, 8.5));
      const count = Math.max(...lines.map(part => part.length));
      let offset = 0;
      if (count * 12 + 8 <= 350 && y - count * 12 - 8 < 45) {
        newPage();
        header();
      }
      while (offset < count) {
        if (Math.floor((y - 45 - 8) / 12) < 1) {
          newPage();
          header();
        }
        const length = Math.min(count - offset, Math.max(1, Math.floor((y - 45 - 8) / 12))),
          rowHeight = length * 12 + 8;
        let x = margin;
        lines.forEach((part, i) => {
          const values = part.slice(offset, offset + length);
          if (!values.length && offset && part.length <= length) values.push(...part);
          page.drawRectangle({
            x,
            y: y - rowHeight + 9,
            width: widths[i],
            height: rowHeight,
            color: rgb(0.98, 0.99, 1),
            borderColor: rgb(0.79, 0.83, 0.88),
            borderWidth: 0.4,
          });
          values.forEach((line, j) => {
            text(line, x + padding, y - j * 12, 8.5);
          });
          x += widths[i];
        });
        y -= rowHeight;
        offset += length;
        if (offset < count) {
          newPage();
          header();
        }
      }
    }
    y -= 12;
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
    if (y - tracks.length * bandHeight - 38 < 50) newPage();
    for (const minute of ticks) {
      const label = escalaDuration(minute);
      text(label, plotX(minute) - font.widthOfTextAtSize(label, 7.5) / 2, y, 7.5);
    }
    y -= 10;
    for (const track of tracks) {
      const bottom = y - barHeight;
      text(track.label, margin, bottom + 4, 8.5, true);
      page.drawRectangle({ x: plotLeft, y: bottom, width: plotWidth, height: barHeight, color: rgb(0.94, 0.96, 0.98) });
      for (const minute of ticks)
        page.drawLine({ start: { x: plotX(minute), y: bottom }, end: { x: plotX(minute), y }, thickness: 0.45, color: rgb(0.67, 0.72, 0.78) });
      for (const slice of map.windows) {
        if (!slice[track.key]) continue;
        page.drawRectangle({
          x: plotX(slice.start),
          y: bottom,
          width: plotX(slice.end) - plotX(slice.start),
          height: (slice[track.key] / scale) * barHeight,
          color: bars[track.key],
        });
      }
      y -= bandHeight;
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
      if (y < 91) newPage();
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
        page.drawRectangle({ x: legendX, y: y - 2, width: 8, height: 8, color: bars[key] });
        text(label, legendX + 12, y, 8);
        legendX += font.widthOfTextAtSize(label, 8) + 28;
      }
      y -= 16;
      text("Colaborador / cargo / setor", margin, y, 8, true);
      for (const minute of ticks) {
        const label = escalaDuration(minute);
        text(label, plotX(minute) - font.widthOfTextAtSize(label, 7.5) / 2, y, 7.5);
      }
      y -= 12;
    };
    if (y < 105) newPage();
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
        if (y - rowHeight < 44) {
          newPage();
          axis();
        }
        nameLines.forEach((line, index) => {
          text(line, margin, y - 7 - index * 10, 8, offset === 0 && index === 0);
        });
        const base = y - 11;
        if (offset === 0) {
          page.drawRectangle({ x: plotLeft, y: base, width: plotRight - plotLeft, height: 10, color: rgb(0.94, 0.96, 0.98) });
          for (const minute of ticks)
            page.drawLine({ start: { x: plotX(minute), y: base }, end: { x: plotX(minute), y: base + 10 }, thickness: 0.4, color: rgb(0.67, 0.72, 0.78) });
          for (const { segment, key } of colored)
            page.drawRectangle({ x: plotX(segment.start), y: base, width: plotX(segment.end) - plotX(segment.start), height: 10, color: bars[key] });
        }
        clockLines.forEach((line, index) => {
          text(line, plotLeft, base - 9 - index * 9, 7.5);
        });
        y -= rowHeight;
      }
    }
  };
  const people = model.people;
  for (const section of model.options.sections) {
    if (section === "coverage-map") {
      const day = civilDate(model.options.date ?? "");
      if (model.coverageMaps.length === 0) {
        title = `${OPERATIONAL_REPORT_SECTION_LABELS[section]} | ${day}`;
        newPage();
        coverageMap(null);
      }
      for (const { sector, map } of model.coverageMaps) {
        const suffix = ` | ${day} | Setor: ${sector || "Não informado"}`;
        title = OPERATIONAL_REPORT_SECTION_LABELS[section] + suffix;
        newPage();
        coverageMap(map);
        if (mapWithPeople) {
          title = `Turnos por trabalhador${suffix}`;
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
    title = section === "variants" ? "Horários por setor e cargo" : OPERATIONAL_REPORT_SECTION_LABELS[section];
    if (period && section === "summary") title = "Resumo do período";
    if (period && section === "calendar") title = "Calendário do período";
    if (section === "presence") title += ` | ${civilDate(model.options.date ?? "")}`;
    if (sourcePeriod) title += ` | ${civilDate(sourcePeriod)}`;
    newPage();
    if (model.referencesOnly) paragraph(`${HOURS_WITHOUT_DAILY_SCHEDULE_LABEL}. Nenhum dia de trabalho ou folga foi atribuído.`);
    if (section === "summary") {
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
    if (section === "calendar") {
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
          page.drawRectangle({ x, y: top - rowHeight, width: measure, height: rowHeight, color: fill, borderColor: rgb(0.76, 0.82, 0.87), borderWidth: 0.35 });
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
          paragraph(
            `Semanas iniciadas em ${weekStarts.join(", ")} | Domingos destacados no cabeçalho | Totais ${period ? "do período" : "do mês no recorte"}`,
            8,
          );
          const top = y,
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
            if (dayOfWeek(date) === 6) page.drawRectangle({ x, y: top - 20, width: dayWidth, height: 2, color: rgb(0.14, 0.23, 0.33) });
          });
          ["Dom. de\nfolga", "Sáb. de\nfolga", "Dias de\ntrabalho"].forEach((label, index) => {
            cell(label, margin + available - totalsWidth + index * totalWidth, top, totalWidth, 42, fill, 7, true);
          });
          y -= 42;
        };
        const footer = () => {
          const totals = new Map(model.calendar.days.map(day => [day.date, day]));
          for (const [index, label] of ["Trabalhando, incluindo plantões", "Folgas no dia"].entries()) {
            cell(label, margin, y, identityWidth, 15, rgb(0.93, 0.96, 0.98), 7.6, true, false);
            dates.forEach((date, j) => {
              const total = index === 0 ? totals.get(date)?.working : totals.get(date)?.off;
              cell(total === null || total === undefined ? "?" : String(total), margin + identityWidth + j * dayWidth, y, dayWidth, 15, rgb(0.93, 0.96, 0.98));
            });
            y -= 15;
          }
          y -= 11;
          text(
            "Totais do recorte selecionado. ? = total diário pendente; + = total individual incompleto. Esta escala não substitui o registro de ponto.",
            margin,
            y,
            7.5,
          );
          y -= 11;
          text("Mínimo e saldo diários não apurados. A comparação disponível considera a equipe necessária em cada horário.", margin, y, 7.5);
          y -= 14;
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
            if (y < 125 || (offset === 0 && lines * 10 + 8 < 250 && y - Math.max(30, lines * 10 + 8) < 90)) {
              footer();
              newPage();
              header();
            }
            const remaining = Math.floor((y - 100) / 10),
              count = Math.min(lines - offset, Math.max(1, remaining));
            const rowHeight = Math.max(30, count * 10 + 8);
            if (rowHeight > y - 90) {
              footer();
              newPage();
              header();
              continue;
            }
            cell(sectorLines.slice(offset, offset + count).join("\n"), margin, y, 58, rowHeight, rgb(1, 1, 1), 7.4, false, false);
            cell(identity.slice(offset, offset + count).join("\n"), margin + 58, y, identityWidth - 58, rowHeight, rgb(1, 1, 1), 8, false, false);
            dates.forEach((date, j) => {
              const code = row.cells.find(day => day.date === date)?.code ?? (period ? "—" : "NP");
              const fill = colors[code as keyof typeof colors] ?? rgb(...rosterPdfColor(code));
              cell(calendarCode(code), margin + identityWidth + j * dayWidth, y, dayWidth, rowHeight, fill);
            });
            [row.totals.sundayOff, row.totals.saturdayOff, row.totals.worked].forEach((total, j) => {
              const unknown = [row.totals.unknownSundays, row.totals.unknownSaturdays, row.totals.unassigned][j];
              cell(
                String(total) + (unknown ? "+" : ""),
                margin + available - totalsWidth + j * totalWidth,
                y,
                totalWidth,
                rowHeight,
                rgb(0.97, 0.98, 0.99),
                8,
                true,
              );
            });
            y -= rowHeight;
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
    if (section === "journeys") {
      paragraph("Horários previstos para cada colaborador. Quando o horário mudou no período, aparece o atual e o dia da última alteração.");
      const rows = people.flatMap(person =>
        person.proposedVariants.length
          ? journeyVariants(person).map(variant => [
              `${person.employee.registration} - ${person.employee.name}\n${person.employee.role}\nSetor: ${person.employee.sector}`,
              variant.code,
              variant.schedule,
              variant.interval,
              variant.daily,
              variant.changedOn
                ? lastChangeLine(variant.changedOn)
                : variant.dates.length
                  ? variant.dates.map(date => `${date.slice(8)}/${date.slice(5, 7)}`).join(", ")
                  : "Referência sem datas",
            ])
          : [
              [
                `${person.employee.registration} - ${person.employee.name}\n${person.employee.role}\nSetor: ${person.employee.sector}`,
                period?.encOnly ? "ENC" : "—",
                stateText(person.proposedSchedule),
                "Não se aplica",
                "Não apurada",
                model.referencesOnly ? "Sem datas" : "Sem trabalho com horário definido",
              ],
            ],
      );
      table(["Colaborador", "Turno", "Horários", "Intervalos", "Jornada", "Dias previstos"], rows, [2.2, 0.7, 2.3, 1.8, 0.8, 1.8]);
    }
    if (section === "variants") {
      if (period?.encOnly) {
        const byRole = new Map<string, number>();
        for (const { employee } of people) byRole.set(employee.role, (byRole.get(employee.role) ?? 0) + 1);
        table(
          ["Cargo", "Classificação", "Colaboradores"],
          [...byRole].sort(([left], [right]) => compareSectors(left, right)).map(([role, count]) => [role, "ENC — Sem horário fixo", String(count)]),
          [2, 2, 1],
        );
        continue;
      }
      paragraph(
        "Cada linha reúne colaboradores do mesmo setor, cargo e horário. Uma pessoa pode aparecer em mais de um horário; os totais não devem ser somados. Confira os dias de cada colaborador na seção de jornadas.",
      );
      const groups = new Map<
        string,
        { sector: string; role: string; variant: OperationalReportModel["people"][number]["proposedVariants"][number]; people: Set<string>; dates: Set<string> }
      >();
      for (const person of people)
        for (const variant of currentVariants(person)) {
          const key = `${person.employee.sector}\0${person.employee.role}\0${variant.shiftId}`;
          const group = groups.get(key) ?? {
            sector: person.employee.sector,
            role: person.employee.role,
            variant,
            people: new Set<string>(),
            dates: new Set<string>(),
          };
          group.people.add(person.employee.id);
          variant.dates.forEach(date => {
            group.dates.add(date);
          });
          groups.set(key, group);
        }
      const rows = [...groups.values()]
        .sort(
          (a, b) =>
            compareSectors(a.sector, b.sector) ||
            compareSectors(a.role, b.role) ||
            compareProposedSchedules(a.variant.schedule, b.variant.schedule) ||
            a.variant.code.localeCompare(b.variant.code),
        )
        .map(group => [
          `${group.sector}\n${group.role}\n${group.variant.code}`,
          group.variant.schedule,
          group.variant.interval,
          group.variant.daily,
          String(group.people.size),
          group.dates.size
            ? [...group.dates]
                .sort()
                .map(date => `${date.slice(8)}/${date.slice(5, 7)}`)
                .join(", ")
            : "Referência sem datas",
        ]);
      table(["Setor / cargo / turno", "Horários", "Intervalos", "Jornada", "Colaboradores", "Dias previstos"], rows, [1.2, 2, 1.7, 0.8, 1, 2]);
    }
    if (section === "presence") {
      paragraph(
        "Azul escuro: trabalhando; cinza: intervalo; azul claro: pausa remunerada. Nenhuma pausa conta como presença. O mapa mostra o período de 00:00 a 24:00.",
      );
      const day = model.calendar.days.find(day => day.date === model.options.date);
      if (day)
        paragraph(
          `Colaboradores previstos: ${day.working ?? `total pendente (${day.knownWorking} já definidos)`}; plantões: ${day.duty}; sem horário definido: ${day.withoutClock}; folgas: ${day.off ?? `total pendente (${day.knownOff} já definidas)`}; afastamentos: ${day.absence}; feriados fechados: ${day.holiday}; dias pendentes: ${day.unassigned}.`,
        );
      if (model.operations.days.some(day => day.date === model.options.date && day.status === "PARTIAL"))
        paragraph("Com horário: contagem conhecida. Registros ou relógios pendentes não são presença zero.");
      const plotX = margin + 240,
        plotWidth = available - 240;
      const axis = () => {
        text("Matrícula / nome / cargo / setor", margin, y, 8, true);
        for (let hour = 0; hour <= 24; hour += 2) text(`${String(hour).padStart(2, "0")}:00`, plotX + (hour / 24) * (plotWidth - 28) - 9, y, 7);
        y -= 18;
      };
      axis();
      for (const row of model.presence) {
        const names = wrap(`${row.label}\n${row.role} | ${row.sector}`, 225, 8.5),
          states = wrap(stateText(row.state), plotWidth - 28, 8);
        const rowHeight = Math.max(36, names.length * 12 + 8, row.segments.length ? 0 : states.length * 11 + 8);
        if (y - rowHeight < 45) {
          newPage();
          axis();
        }
        names.forEach((line, i) => {
          text(line, margin, y - i * 12, 8.5);
        });
        for (let hour = 0; hour <= 24; hour++)
          page.drawLine({
            start: { x: plotX + (hour / 24) * (plotWidth - 28), y: y - 20 },
            end: { x: plotX + (hour / 24) * (plotWidth - 28), y: y + 3 },
            thickness: 0.3,
            color: rgb(0.86, 0.89, 0.92),
          });
        page.drawLine({ start: { x: plotX, y: y - 10 }, end: { x: plotX + plotWidth - 28, y: y - 10 }, thickness: 0.4, color: rgb(0.79, 0.83, 0.88) });
        for (const segment of row.segments)
          page.drawRectangle({
            x: plotX + (segment.start / 1440) * (plotWidth - 28),
            y: y - 16,
            width: ((segment.end - segment.start) / 1440) * (plotWidth - 28),
            height: 12,
            color: segment.kind === "WORK" ? rgb(0.14, 0.23, 0.33) : segment.kind === "BREAK" ? rgb(0.78, 0.8, 0.82) : rgb(0.62, 0.73, 0.86),
          });
        if (!row.segments.length)
          for (const [i, line] of states.entries()) {
            text(line, plotX, y - i * 11, 8);
          }
        y -= rowHeight;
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
              segment =>
                `${escalaDuration(segment.start)}-${escalaDuration(segment.end)}${segment.kind === "PAID_BREAK" ? " (remunerada; sem atendimento)" : ""}`,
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
    if (section === "coverage") {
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
          if (y - 55 < 45) newPage();
          text("Escalados na faixa", margin, y);
          page.drawRectangle({ x: margin + 140, y: y - 3, width: (peak.presentTimed / scale) * barWidth, height: 10, color: rgb(0.14, 0.23, 0.33) });
          y -= 20;
          text("Referência", margin, y);
          page.drawRectangle({ x: margin + 140, y: y - 3, width: (peak.required / scale) * barWidth, height: 10, color: rgb(0.62, 0.73, 0.86) });
          y -= 25;
        }
      }
    }
  }
  if (holidayWorkRows?.length) {
    title = "Trabalho em feriado fechado";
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
    title = "Relatório operacional";
    newPage();
    paragraph("Nenhum setor selecionado com dados.");
  }
}
