import { strToU8, zipSync } from "fflate";

const wordNamespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const sheetNamespace = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const schema = "http://schemas.openxmlformats.org";
const relationNamespace = schema + "/officeDocument/2006/relationships";
export const officeFixtureText = "Ação, revisão e informação";
export const officeFormats = [
  { tool: "word-para-pdf", extension: "docx", root: "word/document.xml", mainType: "wordprocessingml.document" },
  { tool: "excel-para-pdf", extension: "xlsx", root: "xl/workbook.xml", mainType: "spreadsheetml.sheet" },
] as const;

export function officeFile(
  { extension, mainType, root }: (typeof officeFormats)[number],
  { stem = "office-sintetico", text = officeFixtureText }: { stem?: string; text?: string } = {},
) {
  const mimeType = "application/vnd.openxmlformats-officedocument." + mainType;
  const xmlText = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const entries: Record<string, string> = {
    "[Content_Types].xml":
      `<Types xmlns="${schema}/package/2006/content-types"><Default Extension="rels" ` +
      `ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/${root}" ` +
      `ContentType="${mimeType}` +
      `.main+xml"/>${
        extension === "xlsx"
          ? '<Override PartName="/xl/worksheets/sheet1.xml" ' + 'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
          : ""
      }` +
      `</Types>`,
    "_rels/.rels": `<Relationships xmlns="${schema}/package/2006/relationships"><Relationship Id="rId1" Type="${relationNamespace}/officeDocument" Target="${root}"/></Relationships>`,
  };
  if (extension === "docx") {
    entries[root] =
      `<w:document xmlns:w="${wordNamespace}"><w:body><w:p><w:r><w:t>${xmlText}</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;
  } else {
    entries[root] =
      `<workbook xmlns="${sheetNamespace}" xmlns:r="${relationNamespace}"><sheets><sheet name="Sintética" sheetId="1" r:id="rId1"/></sheets><calcPr fullCalcOnLoad="1"/></workbook>`;
    entries["xl/_rels/workbook.xml.rels"] =
      `<Relationships xmlns="${schema}/package/2006/relationships"><Relationship Id="rId1" Type="${relationNamespace}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
    entries["xl/worksheets/sheet1.xml"] =
      `<worksheet xmlns="${sheetNamespace}"><cols><col min="1" max="1" width="48" customWidth="1"/></cols><sheetData><row ` +
      `r="1"><c r="A1" t="inlineStr"><is><t>${xmlText}</t></is></c></row><row r="2"><c r="A2"><f>SUM(120,5)</f><v>0</v></c>` +
      `</row></sheetData><pageSetup paperSize="9" orientation="portrait"/></worksheet>`;
  }
  const bytes = zipSync(Object.fromEntries(Object.entries(entries).map(([name, content]) => [name, strToU8(content)])));
  return { name: `${stem}.${extension}`, mimeType, buffer: Buffer.from(bytes) };
}
