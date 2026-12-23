import { posix } from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import { strFromU8, unzipSync } from "fflate";
import { EscalaError } from "../errors";
import { SCHEDULE_WORKBOOK_CLOCK_METADATA, WORKBOOK_PAID_BREAK_MARKER } from "./schedule-workbook-contracts";

const spreadsheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationNs = "http://schemas.openxmlformats.org/package/2006/relationships";
const officeNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const relsPath = "xl/_rels/workbook.xml.rels";

export function workbookTechnicalReferences(
  data: { row: unknown[]; line: number }[],
  afterCalendar: number,
  formulas: ReadonlyMap<number, ReadonlySet<number>>,
  readClockReferences: boolean,
) {
  const references = new Map<string, { display: string; reference: string } | null>();
  const trainingDates = new Map<string, Set<string>>();
  for (const { row, line } of data) {
    const cell = row[afterCalendar];
    if (typeof cell !== "string" || !cell.startsWith(SCHEDULE_WORKBOOK_CLOCK_METADATA) || formulas.get(line)?.has(afterCalendar)) continue;
    try {
      const value: Partial<{ registration: string; display: string; reference: string; trainingDates: unknown }> | null = JSON.parse(
        cell.slice(SCHEDULE_WORKBOOK_CLOCK_METADATA.length),
      );
      if (!value || typeof value.registration !== "string") continue;
      // Informational provenance may prevent applying a stale file; it never makes a training day editable.
      if (Array.isArray(value.trainingDates) && value.trainingDates.length <= 42) {
        const dates = trainingDates.get(value.registration) ?? new Set<string>();
        for (const date of value.trainingDates) if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)) dates.add(date);
        trainingDates.set(value.registration, dates);
      }
      if (!readClockReferences || typeof value.display !== "string" || typeof value.reference !== "string") continue;
      const variants = value.reference.startsWith("Varia no mês: ")
        ? value.reference.slice("Varia no mês: ".length).split(/\s+\|\s+(?=T\d+\s)/)
        : [value.reference];
      const display = variants.map(variant =>
        variant
          .split(" — ")[0]
          .replace(/^T\d+\s+/, "")
          .replace(WORKBOOK_PAID_BREAK_MARKER.trim(), "")
          .split(" / ")
          .filter(segment => !segment.includes("(pausa remunerada)"))
          .join(" / ")
          .trim(),
      );
      // A exportação mostra todos os horários, só o da semana (sem o de sábado) ou o atual com o dia da mudança.
      const [current, changed, ...rest] = value.display.split("\n");
      const onlyCurrent = !rest.length && (!changed || /^Última alteração dia \d{2}\/\d{2}$/.test(changed)) && display.includes(current);
      if ([...new Set(display)].join("\n") !== value.display && !onlyCurrent) continue;
      references.set(value.registration, references.has(value.registration) ? null : { display: value.display, reference: value.reference });
    } catch {
      /* Missing or malformed technical data never overrides the visible cell. */
    }
  }
  return { references, trainingDates };
}

/** Called only after the archive passed the bounded spreadsheet security check. */
export function scheduleWorksheetLayout(bytes: Buffer, name: "Escala" | "Horarios") {
  const invalid = (): never => {
    throw new EscalaError(422, "ESCALA_WORKBOOK_CONTENT", "Não foi possível conferir quais dias estão visíveis. Salve novamente o arquivo como XLSX.");
  };
  function xml(file: Uint8Array | undefined) {
    if (!file) return invalid();
    const source = strFromU8(file);
    if (source.includes("\0") || /<!\s*(DOCTYPE|ENTITY)\b/i.test(source)) return invalid();
    return new DOMParser({ onError: invalid }).parseFromString(source, "application/xml");
  }
  try {
    const parts = unzipSync(bytes, { filter: ({ name }) => name === "xl/workbook.xml" || name === relsPath });
    const matching = Array.from(xml(parts["xl/workbook.xml"]).getElementsByTagNameNS(spreadsheetNs, "sheet")).filter(
      sheet => sheet.getAttribute("name") === name,
    );
    const sheet = matching[0],
      id = sheet?.getAttributeNS(officeNs, "id");
    if (matching.length !== 1 || !id || ["hidden", "veryHidden"].includes(sheet.getAttribute("state") ?? "")) return invalid();
    const relations = Array.from(xml(parts[relsPath]).getElementsByTagNameNS(relationNs, "Relationship")).filter(
      rel => rel.getAttribute("Id") === id && rel.getAttribute("Type") === `${officeNs}/worksheet`,
    );
    const target = relations[0]?.getAttribute("Target");
    if (relations.length !== 1 || relations[0].getAttribute("TargetMode") === "External" || !target || /[\\%?#:]/.test(target)) return invalid();
    const worksheet = posix.normalize(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    if (!/^xl\/worksheets\/[a-zA-Z0-9_.-]+\.xml$/.test(worksheet)) return invalid();
    const content = xml(unzipSync(bytes, { filter: ({ name }) => name === worksheet })[worksheet]);
    if (content.documentElement?.localName !== "worksheet" || content.documentElement.namespaceURI !== spreadsheetNs) return invalid();
    const hidden = Array.from(content.getElementsByTagNameNS(spreadsheetNs, "col")).filter(
      col => col.parentNode?.nodeName.split(":").at(-1) === "cols" && ["1", "true"].includes(col.getAttribute("hidden") ?? ""),
    );
    const hiddenColumns = hidden.map(col => {
      const from = Number(col.getAttribute("min")),
        to = Number(col.getAttribute("max"));
      return Number.isInteger(from) && Number.isInteger(to) && from >= 1 && from <= to && to <= 16_384 ? { from, to } : invalid();
    });
    const hiddenRows = new Set<number>();
    const formulas = new Map<number, Set<number>>();
    for (const row of Array.from(content.getElementsByTagNameNS(spreadsheetNs, "row"))) {
      if (row.parentNode?.nodeName.split(":").at(-1) !== "sheetData") continue;
      const line = Number(row.getAttribute("r"));
      if (["1", "true"].includes(row.getAttribute("hidden") ?? "")) {
        if (!Number.isInteger(line) || line < 1 || line > 1_048_576) return invalid();
        hiddenRows.add(line);
      }
      for (const cell of Array.from(row.getElementsByTagNameNS(spreadsheetNs, "c"))) {
        if (!cell.getElementsByTagNameNS(spreadsheetNs, "f").length) continue;
        const address = /^([A-Z]{1,3})([1-9]\d*)$/.exec(cell.getAttribute("r") ?? "");
        if (!address) return invalid();
        const column = [...address[1]].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;
        const formulaLine = Number(address[2]);
        if (column >= 16_384 || formulaLine > 1_048_576 || (line && line !== formulaLine)) return invalid();
        const columns = formulas.get(formulaLine) ?? new Set<number>();
        columns.add(column);
        formulas.set(formulaLine, columns);
      }
    }
    return { hiddenColumns, hiddenRows, formulas };
  } catch {
    return invalid();
  }
}
