import { addDays, dayOfWeek } from "./dates";
import { isEscalaPlanningParticipant } from "./eligibility";
import type { EscalaInput } from "./types";
import { vacationCalendar } from "./vacation-advice";
import { vacationStyles, type VacationStyles } from "./export-vacation-styles";
import { column, xml, type ExtraSheet, type ExtraSheets } from "./export-xlsx-writer";

/*
 * Aba "Sugestão de Férias": calculada por fórmulas a partir da aba Escala, para acompanhar a edição no Excel
 * ou no LibreOffice. As fórmulas usam colunas inteiras e a posição abaixo do cabeçalho, sem apontar para
 * células fixas: inserir, excluir ou mover linhas não gera #REF!. O importador lê apenas Escala e Horarios.
 * Os valores gravados junto das fórmulas seguem a mesma conta e atendem quem não recalcula o arquivo.
 */
export const VACATION_SHEET = "Sugestão de Férias";
const DATA_SHEET = "_Ferias";
const FIRST_ROW = 7;
const SPARE_ROWS = 50;
const WEEKDAYS = ["seg", "ter", "qua", "qui", "sex"];
const MONTHS = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
// Folga, feriado, afastamento e trabalho como aparecem na grade; o que não estiver aqui vira "falta informação".
const CODES: [string, "F" | "A" | "T"][] = [["F", "F"], ["FE", "F"], ["FOLGA", "F"], ["F*", "F"], ["FE*", "F"], ["AF", "A"],
  ["T", "T"], ["T8H", "T"], ["T9H", "T"], ["ENC", "T"]];

export type VacationGridRow = { sector: string; registration: string; name: string; codes: string[] };
type Cell = { ref: string; style?: number; value?: string | number; formula?: string };
type Person = VacationGridRow & { mask: string; next: string };

const cellXml = ({ ref, style, value = "", formula }: Cell) => {
  const attributes = `r="${ref}"${style === undefined ? "" : ` s="${style}"`}`;
  if (formula) return typeof value === "number" ? `<c ${attributes}><f>${xml(formula)}</f><v>${value}</v></c>`
    : `<c ${attributes} t="str"><f>${xml(formula)}</f><v>${xml(value)}</v></c>`;
  if (value === "") return `<c ${attributes}/>`;
  return typeof value === "number" ? `<c ${attributes}><v>${value}</v></c>`
    : `<c ${attributes} t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
};
const rowXml = (number: number, cells: Cell[], height?: number) => cells.length || height
  ? `<row r="${number}"${height ? ` ht="${height}" customHeight="1"` : ""}>${cells.map(cellXml).join("")}</row>` : "";
const worksheet = (body: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${body}</worksheet>`;

function periodLabel(dates: readonly string[]) {
  const first = dates[0], last = dates.at(-1) ?? first;
  const short = (date: string) => date.split("-").reverse().join("/");
  return first.endsWith("-01") && first.slice(0, 7) === last.slice(0, 7) && addDays(last, 1).endsWith("-01")
    ? `${MONTHS[Number(first.slice(5, 7)) - 1]} de ${first.slice(0, 4)}` : `${short(first)} a ${short(last)}`;
}

/**
 * Dados que a grade não mostra: o que um "NP" significa em cada dia e os dois dias depois do período,
 * com o mesmo critério de vacation-advice.
 */
function hiddenDays(input: EscalaInput, dates: readonly string[], rows: readonly VacationGridRow[]) {
  const lastDate = dates[dates.length - 1];
  const calendar = vacationCalendar(input, dates, lastDate);
  const employees = new Map(input.employees.map(employee => [employee.registration, employee]));
  const assignments = new Map(input.assignments.map(day => [`${day.employeeId}\0${day.date}`, day]));
  const people: Person[] = rows.map(row => {
    const employee = employees.get(row.registration);
    if (!employee || !isEscalaPlanningParticipant(employee)) return { ...row, mask: "?".repeat(dates.length), next: "??" };
    const employed = (date: string) => employee.activeFrom <= date && (!employee.activeUntil || date <= employee.activeUntil);
    const fixedRest = (date: string) => employed(date) && (calendar.fixedWeekend ? [5, 6] : employee.fixedOffDays).includes(dayOfWeek(date));
    const mask = dates.map(date => {
      const kind = employed(date) ? assignments.get(`${employee.id}\0${date}`)?.kind : undefined;
      return kind === "WORK" || kind === "DUTY" ? "T" : !kind && fixedRest(date) ? "F" : "?";
    }).join("");
    const next = [1, 2].map(offset => {
      const date = addDays(lastDate, offset);
      const kind = employed(date) && date > calendar.endDate
        ? employee.planningFuture?.find(day => day.employeeId === employee.id && day.date === date)?.kind : undefined;
      if (calendar.holidays.has(date) || kind === "HOLIDAY" || kind === "OFF" || calendar.closures.has(date)) return "F";
      return kind ? "T" : fixedRest(date) ? "F" : "?";
    }).join("");
    return { ...row, mask, next };
  });
  return { calendar, people };
}

function classify(person: Person, day: number) {
  if (day >= person.codes.length) return person.next[day - person.codes.length];
  const code = person.codes[day].trim().toUpperCase();
  return CODES.find(([known]) => known === code)?.[1] ?? (code === "NP" ? person.mask[day] : "?");
}

function startAnswer(person: Person, day: number, blocked: boolean, dayNumber: number): string | number {
  const [own, second, third] = [0, 1, 2].map(offset => classify(person, day + offset));
  if (own === "F") return "F";
  if (own === "A") return "AF";
  if (blocked || second === "F" || third === "F") return "";
  return [own, second, third].includes("?") ? "?" : dayNumber;
}

/** Colunas da aba visível: três de identificação, dias de segunda a sexta e um respiro entre semanas. */
function dayColumns(dates: readonly string[]) {
  const days: { day: number; date: string; index: number }[] = [];
  const gaps: number[] = [];
  let index = 3, week = "";
  for (const [day, date] of dates.entries()) {
    const weekday = dayOfWeek(date);
    if (weekday > 4) continue;
    const monday = addDays(date, -weekday);
    if (week && week !== monday) gaps.push(index++);
    week = monday;
    days.push({ day, date, index: index++ });
  }
  return { days, gaps, last: index - 1 };
}

function dataSheet(dates: readonly string[], people: readonly Person[], slots: number) {
  const count = dates.length;
  const [matColumn, nameColumn, sectorColumn, labelColumn, maskColumn, nextColumn] = [0, 1, 2, 3, 4, 5].map(offset => column(count + 3 + offset));
  const [regColumn, masksColumn, nextsColumn] = [0, 1, 2].map(offset => column(count + 10 + offset));
  const [codeColumn, kindColumn] = [column(count + 14), column(count + 15)];
  const table = `$${codeColumn}$1:$${kindColumn}$${CODES.length}`;
  const lookup = (values: string, row: number) => `INDEX($${values}:$${values},MATCH($${matColumn}${row},$${regColumn}:$${regColumn},0))&""`;
  const total = Math.max(FIRST_ROW + slots - 1, people.length, CODES.length);
  let previousSector = "";
  const rows = Array.from({ length: total }, (_, index) => {
    const number = index + 1;
    const cells: Cell[] = [];
    if (number === 1) cells.push({ ref: "A1", value: 4, formula: 'IFERROR(MATCH("Matrícula",Escala!$B:$B,0),4)' });
    const slot = number - FIRST_ROW;
    if (slot >= 0 && slot < slots) {
      const person = people[slot];
      const label = person && person.sector !== previousSector ? person.sector : "";
      previousSector = person?.sector ?? "";
      cells.push({ ref: `A${number}`, value: 5 + slot, formula: `$A$1+${slot + 1}` });
      for (let day = 0; day < count + 2; day++) {
        const source = `TRIM(INDEX(Escala!${column(5 + day)}:${column(5 + day)},$A${number}))`;
        cells.push({ ref: `${column(1 + day)}${number}`, value: person ? classify(person, day) : "?",
          formula: day < count ? `IFERROR(VLOOKUP(${source},${table},2,0),IF(${source}="NP",MID($${maskColumn}${number},${day + 1},1),"?"))`
            : `MID($${nextColumn}${number},${day - count + 1},1)` });
      }
      cells.push({ ref: `${matColumn}${number}`, value: person?.registration, formula: `""&INDEX(Escala!$B:$B,$A${number})` });
      for (const [target, source, value] of [[nameColumn, "C", person?.name], [sectorColumn, "A", person?.sector]] as const) {
        cells.push({ ref: `${target}${number}`, value, formula: `IF($${matColumn}${number}="","",INDEX(Escala!$${source}:$${source},$A${number})&"")` });
      }
      cells.push({ ref: `${labelColumn}${number}`, value: label,
        formula: `IF(${sectorColumn}${number}=${sectorColumn}${number - 1},"",${sectorColumn}${number})` });
      cells.push({ ref: `${maskColumn}${number}`, value: person?.mask ?? "?".repeat(count),
        formula: `IFERROR(${lookup(masksColumn, number)},"${"?".repeat(count)}")` });
      cells.push({ ref: `${nextColumn}${number}`, value: person?.next ?? "??", formula: `IFERROR(${lookup(nextsColumn, number)},"??")` });
    }
    const stored = people[index];
    if (stored) cells.push({ ref: `${regColumn}${number}`, value: stored.registration },
      { ref: `${masksColumn}${number}`, value: stored.mask }, { ref: `${nextsColumn}${number}`, value: stored.next });
    const code = CODES[index];
    if (code) cells.push({ ref: `${codeColumn}${number}`, value: code[0] }, { ref: `${kindColumn}${number}`, value: code[1] });
    return rowXml(number, cells);
  }).join("");
  return { xml: worksheet(`<sheetData>${rows}</sheetData>`), columns: { matColumn, nameColumn, labelColumn } };
}

function conditionalRules(ids: VacationStyles["rules"], layout: ReturnType<typeof dayColumns>, painted: ReadonlySet<number>, end: number) {
  let priority = 1;
  const block = (range: string, rules: [string, number][]) => `<conditionalFormatting sqref="${range}">${rules.map(([formula, style]) =>
    `<cfRule type="expression" dxfId="${style}" priority="${priority++}" stopIfTrue="1"><formula>${xml(formula)}</formula></cfRule>`).join("")}</conditionalFormatting>`;
  // Colunas vizinhas com o mesmo fundo dividem as regras; a coluna de feriado fica pintada inteira.
  const groups: { start: number; stop: number; holiday: boolean }[] = [];
  for (let index = 3; index <= layout.last; index++) {
    const holiday = painted.has(index), current = groups.at(-1);
    if (current && current.holiday === holiday) current.stop = index;
    else groups.push({ start: index, stop: index, holiday });
  }
  const sector = `$A${FIRST_ROW}<>""`, filled = `$B${FIRST_ROW}<>""`;
  return groups.map(({ start, stop, holiday }) => {
    const anchor = `${column(start)}${FIRST_ROW}`;
    return block(`${anchor}:${column(stop)}${end}`, ([true, false] as const).flatMap(first => {
      const style = ids[holiday ? "holiday" : "plain"][first ? "sector" : "row"];
      const when = (formula: string) => first ? `AND(${sector},${formula})` : formula;
      return [[when(`ISNUMBER(${anchor})`), ids.start[first ? "sector" : "row"]], [when(`${anchor}="F"`), style.rest],
        [when(`${anchor}="AF"`), style.absence], [when(`${anchor}="?"`), style.unknown], [when(filled), style.blank]] as [string, number][];
    }));
  }).join("") + block(`A${FIRST_ROW}:C${end}`, [[sector, ids.plain.sector.blank], [filled, ids.plain.row.blank]]);
}

function visibleSheet(dates: readonly string[], branch: string, painted: ReadonlySet<string>, blocked: (day: number) => boolean,
  people: readonly Person[], slots: number, ids: VacationStyles, data: ReturnType<typeof dataSheet>["columns"]): ExtraSheet {
  const layout = dayColumns(dates);
  const end = FIRST_ROW + slots - 1;
  const paintedColumns = new Set(layout.days.filter(({ date }) => painted.has(date)).map(({ index }) => index));
  // A legenda ocupa posições fixas mesmo quando o período tem poucos dias úteis.
  const legendColumns = layout.days.map(({ index }) => index);
  while (legendColumns.length < 20) legendColumns.push((legendColumns.at(-1) ?? 2) + 1);
  const legend: [string, number, string][] = [["8", ids.legend.start, "pode começar"], ["F", ids.legend.rest, "folga"],
    ["AF", ids.legend.absence, "afastado"], ["?", ids.legend.unknown, "falta informação"], ["", ids.legend.holiday, "feriado"]];
  const legendCells: Cell[] = legend.flatMap(([mark, style, label], index) => {
    const at = legendColumns[[1, 5, 9, 12, 17][index]];
    return [{ ref: `${column(at)}3`, style, value: mark }, { ref: `${column(at + 1)}3`, style: ids.note, value: label }];
  });
  const days = new Map(layout.days.map(day => [day.index, day.date]));
  const weekdayCells: Cell[] = layout.days.map(({ date, index }) =>
    ({ ref: `${column(index)}5`, style: painted.has(date) ? ids.weekdayHoliday : ids.weekday, value: WEEKDAYS[dayOfWeek(date)] }));
  // Os respiros entre semanas mantêm o traço do cabeçalho.
  const dayCells: Cell[] = Array.from({ length: layout.last - 2 }, (_, offset) => {
    const ref = `${column(offset + 3)}6`, date = days.get(offset + 3);
    return date ? { ref, style: painted.has(date) ? ids.dayHoliday : ids.day, value: Number(date.slice(8)) } : { ref, style: ids.headingGap };
  });
  const titles: Cell[] = ["Setor", "Matrícula", "Colaborador"].map((value, index) => ({ ref: `${column(index)}6`, style: ids.heading, value }));
  const header = rowXml(1, [{ ref: "A1", style: ids.title, value: "Sugestão de início de férias" }], 28)
    + rowXml(2, [{ ref: "A2", style: ids.subtitle, value: `${branch}. ${periodLabel(dates)}. Os quadros verdes mostram o dia em que as férias podem começar.` }], 18)
    + rowXml(3, [{ ref: "A3", style: ids.hint, value: "Só aparecem os dias de segunda a sexta." }, ...legendCells], 20)
    + rowXml(4, [], 8) + rowXml(5, weekdayCells, 16) + rowXml(6, [...titles, ...dayCells], 21);
  let previousSector = "";
  const body = Array.from({ length: slots }, (_, slot) => {
    const number = FIRST_ROW + slot, person = people[slot];
    const sector = person && person.sector !== previousSector ? person.sector : "";
    previousSector = person?.sector ?? "";
    const source = (name: string) => `${DATA_SHEET}!${name}${number}`;
    const cells: Cell[] = [
      { ref: `A${number}`, style: ids.sector, value: sector, formula: source(data.labelColumn) },
      { ref: `B${number}`, style: ids.registration, value: person?.registration, formula: source(data.matColumn) },
      { ref: `C${number}`, style: ids.name, value: person?.name, formula: source(data.nameColumn) },
    ];
    for (const { day, index } of layout.days) {
      const [own, second, third] = [0, 1, 2].map(offset => source(column(1 + day + offset)));
      const open = blocked(day) ? '""' : `IF(OR(${second}="F",${third}="F"),"",IF(OR(${own}="?",${second}="?",${third}="?"),"?",${column(index)}$6))`;
      cells.push({ ref: `${column(index)}${number}`, style: ids.cell, value: person ? startAnswer(person, day, blocked(day), Number(dates[day].slice(8))) : "",
        formula: `IF($B${number}="","",IF(${own}="F","F",IF(${own}="A","AF",${open})))` });
    }
    return rowXml(number, cells, 21);
  }).join("");
  const warning = rowXml(end + 1, [{ ref: `A${end + 1}`, style: ids.warning,
    formula: `IF(COUNTA(Escala!$B:$B)-1>COUNTIF($B$${FIRST_ROW}:$B$${end},"?*"),"Atenção: há pessoas na aba Escala que não aparecem aqui. Baixe a planilha de novo.","")` }]);
  const gaps = new Set(layout.gaps);
  const widths = [17, 11, 27, ...Array.from({ length: Math.max(layout.last, legendColumns[17] + 1) - 2 }, (_, index) => gaps.has(index + 3) ? 1.6 : 4.6)];
  const columns = widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join("");
  const last = column(layout.last);
  return {
    name: VACATION_SHEET,
    definedNames: { "_xlnm.Print_Area": `$A$1:$${last}$${FIRST_ROW + people.length + 4}` },
    xml: worksheet(`<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane xSplit="3" ySplit="${FIRST_ROW - 1}" topLeftCell="D${FIRST_ROW}" activePane="bottomRight" state="frozen"/><selection pane="topRight"/><selection pane="bottomLeft"/><selection pane="bottomRight" activeCell="D${FIRST_ROW}" sqref="D${FIRST_ROW}"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>${columns}</cols><sheetData>${header}${body}${warning}</sheetData><sheetProtection sheet="1" objects="1" scenarios="1" formatColumns="0"/>${conditionalRules(ids.rules, layout, paintedColumns, end)}<printOptions horizontalCentered="1"/><pageMargins left="0.25" right="0.25" top="0.4" bottom="0.4" header="0.15" footer="0.15"/><pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/><headerFooter><oddFooter>&amp;LPerfectUtilitares&amp;RPágina &amp;P de &amp;N</oddFooter></headerFooter>`),
  };
}

export function vacationSuggestionSheets(input: EscalaInput, dates: readonly string[], branch: string,
  rows: readonly VacationGridRow[]): ExtraSheets | undefined {
  if (!rows.length || !dates.some(date => dayOfWeek(date) < 5)) return undefined;
  const { calendar, people } = hiddenDays(input, dates, rows);
  const painted = new Set([...calendar.holidays, ...calendar.closures]);
  const blocked = (day: number) => [0, 1, 2].some(offset => painted.has(addDays(dates[day], offset)));
  const slots = people.length + SPARE_ROWS;
  return styles => {
    const ids = vacationStyles(styles);
    const data = dataSheet(dates, people, slots);
    return { styles: ids.styles, sheets: [
      visibleSheet(dates, branch, painted, blocked, people, slots, ids, data.columns),
      { name: DATA_SHEET, xml: data.xml, hidden: true },
    ] };
  };
}
