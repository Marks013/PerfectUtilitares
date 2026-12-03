import { posix } from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import type JSZip from "jszip";

const officeNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const strictOfficeNamespace = "http://purl.oclc.org/ooxml/officeDocument/relationships";
const maxXmlBytes = 16 * 1024 * 1024;

export async function readXlsxXml(entry: JSZip.JSZipObject | null) {
  if (!entry) return null;

  return new Promise<string>((resolve, reject) => {
    const stream = entry.nodeStream();
    const chunks: Buffer[] = [];
    let bytes = 0;
    let exceeded = false;
    stream.once("error", reject);
    stream.once("end", () => {
      if (!exceeded) resolve(Buffer.concat(chunks, bytes).toString("utf8"));
    });
    stream.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxXmlBytes) {
        exceeded = true;
        stream.pause();
        chunks.length = 0;
        reject(new Error("Um XML da planilha excede o limite seguro de 16 MB descompactados."));
        return;
      }
      chunks.push(chunk);
    });
  });
}

export function parseXlsxXml(source: string) {
  const invalid = (): never => {
    throw new Error("O XLSX contém XML inválido. Salve novamente o arquivo no Excel.");
  };
  if (source.includes("\0") || /<!\s*(DOCTYPE|ENTITY)\b/i.test(source)) return invalid();
  return new DOMParser({ onError: invalid }).parseFromString(source, "application/xml");
}

export async function firstXlsxWorksheet(zip: JSZip) {
  const [workbook, relations] = await Promise.all([
    readXlsxXml(zip.file("xl/workbook.xml")),
    readXlsxXml(zip.file("xl/_rels/workbook.xml.rels")),
  ]);
  // Preserve the single-sheet structure previously accepted by the Jornada importer.
  if (workbook === null && relations === null) {
    const sheets = Object.values(zip.files).filter((entry) =>
      !entry.dir && /^xl[/\\](?:worksheets[/\\])?sheet\d+\.xml$/.test(entry.name),
    );
    if (sheets.length === 1) return { name: "Planilha1", entry: sheets[0] };
  }

  if (workbook && relations) {
    const sheets = parseXlsxXml(workbook).getElementsByTagNameNS("*", "sheet");
    const sheet = sheets.item(0);
    const id = sheet?.getAttributeNS(officeNamespace, "id") || sheet?.getAttributeNS(strictOfficeNamespace, "id");
    const name = sheet?.getAttribute("name");
    const matches = Array.from(parseXlsxXml(relations).getElementsByTagNameNS("*", "Relationship"))
      .filter((relation) => id && relation.getAttribute("Id") === id);
    const relation = matches[0];
    const target = relation?.getAttribute("Target");
    const type = relation?.getAttribute("Type");
    if (name && matches.length === 1 && target &&
        (type === `${officeNamespace}/worksheet` || type === `${strictOfficeNamespace}/worksheet`) &&
        relation.getAttribute("TargetMode") !== "External" && !/[\\%?#:]/.test(target) &&
        !Array.from(target).some((char) => char.charCodeAt(0) < 32)) {
      const path = posix.normalize(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
      const entry = /^xl\/worksheets\/[^/]+\.xml$/.test(path) ? zip.file(path) : null;
      if (entry) return { name, entry };
    }
  }

  throw new Error("A primeira planilha não pôde ser identificada no arquivo .xlsx. Salve novamente o arquivo no Excel.");
}
