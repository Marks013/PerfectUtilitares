import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { readPayrollWorkbookSheets } from "./ooxml-reader";

function workbook(
  sheetXml =
    '<worksheet><sheetData><row r="2"><c r="A2" t="inlineStr"><is><t>Cadastro</t></is></c><c r="B2"><v>42</v></c><c r="C2"><v>00042</v></c></row></sheetData></worksheet>',
  separator = "/",
) {
  return Buffer.from(
    zipSync({
      [`xl${separator}workbook.xml`]: strToU8(
        '<workbook xmlns:r="urn:r"><sheets><sheet name="Plan1" r:id="rId1"/></sheets></workbook>',
      ),
      [`xl${separator}_rels${separator}workbook.xml.rels`]: strToU8(
        '<Relationships><Relationship Id="rId1" Target="sheet1.xml"/></Relationships>',
      ),
      [`xl${separator}sheet1.xml`]: strToU8(
        sheetXml,
      ),
    }),
  );
}

describe("payroll OOXML reader", () => {
  it("reads Windows ZIP paths used by exported payroll workbooks", () => {
    const sheets = readPayrollWorkbookSheets(workbook(undefined, "\\"));
    expect(sheets[0].data[1]).toEqual(["Cadastro", 42, "00042"]);
  });

  it("rejects entries that collide after normalizing Windows ZIP paths", () => {
    const bytes = Buffer.from(zipSync({
      "xl/workbook.xml": strToU8("first"),
      "xl\\workbook.xml": strToU8("second"),
    }));
    expect(() => readPayrollWorkbookSheets(bytes)).toThrow("duplicados após normalização");
  });

  it("reads inline strings and numbers while preserving row positions", () => {
    const sheets = readPayrollWorkbookSheets(workbook());
    expect(sheets).toHaveLength(1);
    expect(sheets[0].sheet).toBe("Plan1");
    expect(sheets[0].data[1]).toEqual(["Cadastro", 42, "00042"]);
  });

  it("keeps the row number after an empty formatted row", () => {
    const sheets = readPayrollWorkbookSheets(workbook(
      '<worksheet><sheetData><row r="1" s="1"/><row r="2"><c r="A2"><v>7</v></c></row></sheetData></worksheet>'));
    expect(sheets[0].data).toEqual([[], [7]]);
  });

  it("rejects extreme worksheet coordinates before creating sparse arrays", () => {
    expect(() =>
      readPayrollWorkbookSheets(
        workbook(
          '<worksheet><sheetData><row r="25001"><c r="A25001"><v>1</v></c></row></sheetData></worksheet>',
        ),
      ),
    ).toThrow("25.000 linhas");
    expect(() =>
      readPayrollWorkbookSheets(
        workbook(
          '<worksheet><sheetData><row r="1"><c r="SS1"><v>1</v></c></row></sheetData></worksheet>',
        ),
      ),
    ).toThrow("512 colunas");
  });

  it.each([
    ["linha", "<worksheet><sheetData>" + '<row r="1">'.repeat(20_000)],
    ["célula", '<worksheet><sheetData><row r="1">' + '<c r="A1">'.repeat(20_000) + "</row></sheetData></worksheet>"],
    ["texto", '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is>' + "<t>".repeat(20_000) + "</is></c></row></sheetData></worksheet>"],
  ])("recusa %s sem fechamento sem travar", (_label, sheetXml) => {
    const started = performance.now();
    expect(() => readPayrollWorkbookSheets(workbook(sheetXml))).toThrow("XML inválido");
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("lê atributos em tempo linear mesmo com um nome enorme", () => {
    const started = performance.now();
    readPayrollWorkbookSheets(workbook(`<worksheet><sheetData><row r="1" ${"a".repeat(200_000)}></row></sheetData></worksheet>`));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("recusa célula com texto longo demais", () => {
    expect(() => readPayrollWorkbookSheets(workbook(
      `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${"A".repeat(1_001)}</t></is></c></row></sheetData></worksheet>`,
    ))).toThrow("1.000 caracteres");
  });

  it("lê o mesmo arquivo uma vez só quando dois leitores usam os mesmos bytes", () => {
    const bytes = workbook('<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>');
    expect(readPayrollWorkbookSheets(bytes)).toBe(readPayrollWorkbookSheets(bytes));
    expect(readPayrollWorkbookSheets(Buffer.from(bytes))).not.toBe(readPayrollWorkbookSheets(bytes));
  });
});
