import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { parseJornadaBatchXlsx } from "./batch-input";

async function workbook(sheet: string) {
  const zip = new JSZip();
  zip.file("xl/worksheets/sheet1.xml", sheet);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("Jornada XLSX resource limits", { timeout: 30_000 }, () => {
  // Creating and inflating a 16 MiB DEFLATE fixture can exceed Vitest's
  // default timeout under parallel coverage; keep the security assertion unchanged.
  it("aborts an XML stream that inflates past the allowed size", async () => {
    const zip = await workbook(`<worksheet>${" ".repeat(16 * 1024 * 1024)}</worksheet>`);
    expect(zip.length).toBeLessThan(32 * 1024);
    await expect(parseJornadaBatchXlsx(zip)).rejects.toThrow("16 MB descompactados");
  });

  it.each([
    ["4294967295", "A1", "índice de linha"],
    ["3", "XFE3", "índice de coluna"],
    ["3", "ZZZZZZZZ3", "referência de célula"],
  ])("rejects row %s and cell %s before allocating a sparse array", async (row, cell, error) => {
    const zip = await workbook(
      `<worksheet><sheetData><row r="${row}"><c r="${cell}"><v>1</v></c></row></sheetData></worksheet>`,
    );
    await expect(parseJornadaBatchXlsx(zip)).rejects.toThrow(error);
  });

  it("keeps valid sparse positions at Excel's row and column boundaries", async () => {
    const zip = await workbook(
      '<worksheet><sheetData><row r="1048576"><c r="XFD1048576"><v>1</v></c></row></sheetData></worksheet>',
    );
    const { rows } = await parseJornadaBatchXlsx(zip);
    expect(rows[1_048_575]?.[16_383]).toBe(1);
  });

  it("não deixa célula ou linha vazia formatada engolir a seguinte", async () => {
    const zip = await workbook(
      '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" s="2"/><c r="C1"><v>3</v></c><c r="D1" s="2"/><c r="E1"><v>5</v></c></row>'
      + '<row r="2" s="1"/><row r="3"><c r="A3"><v>9</v></c></row></sheetData></worksheet>',
    );
    const { rows } = await parseJornadaBatchXlsx(zip);
    expect(rows).toEqual([[1, "", 3, "", 5], [], [9]]);
  });

  it.each([
    ["linha sem fechamento", "<worksheet><sheetData>" + '<row r="1">'.repeat(20_000)],
    ["célula sem fechamento", '<worksheet><sheetData><row r="1">' + '<c r="A1">'.repeat(20_000) + "</row></sheetData></worksheet>"],
    ["valor sem fechamento", '<worksheet><sheetData><row r="1"><c r="A1">' + "<v>".repeat(20_000) + "</c></row></sheetData></worksheet>"],
    ["CDATA sem fechamento", '<worksheet><sheetData><row r="1"><c r="A1"><v>' + "<![CDATA[".repeat(20_000) + "</v></c></row></sheetData></worksheet>"],
  ])("recusa XML malformado em tempo linear: %s", async (_label, sheet) => {
    const started = performance.now();
    await expect(parseJornadaBatchXlsx(await workbook(sheet))).rejects.toThrow("XML inválido");
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
