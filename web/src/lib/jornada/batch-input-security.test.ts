import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { tamperZip } from "@/lib/zip-test-support";
import { parseJornadaBatchXlsx } from "./batch-input";

function workbook(sheet: string) {
  return Buffer.from(zipSync({ "xl/worksheets/sheet1.xml": strToU8(sheet) }));
}

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("Jornada XLSX resource limits", { timeout: 30_000 }, () => {
  // Creating and inflating a 16 MiB DEFLATE fixture can exceed Vitest's
  // default timeout under parallel coverage; keep the security assertion unchanged.
  it("aborts an XML stream that inflates past the allowed size", async () => {
    const zip = workbook(`<worksheet>${" ".repeat(16 * 1024 * 1024)}</worksheet>`);
    expect(zip.length).toBeLessThan(32 * 1024);
    await expect(parseJornadaBatchXlsx(zip)).rejects.toThrow("16 MB descompactados");
  });

  it.each([
    ["4294967295", "A1", "índice de linha"],
    ["3", "XFE3", "índice de coluna"],
    ["3", "ZZZZZZZZ3", "referência de célula"],
  ])("rejects row %s and cell %s before allocating a sparse array", async (row, cell, error) => {
    const zip = workbook(`<worksheet><sheetData><row r="${row}"><c r="${cell}"><v>1</v></c></row></sheetData></worksheet>`);
    await expect(parseJornadaBatchXlsx(zip)).rejects.toThrow(error);
  });

  it("keeps valid sparse positions at Excel's row and column boundaries", async () => {
    const zip = workbook('<worksheet><sheetData><row r="1048576"><c r="XFD1048576"><v>1</v></c></row></sheetData></worksheet>');
    const { rows } = await parseJornadaBatchXlsx(zip);
    expect(rows[1_048_575]?.[16_383]).toBe(1);
  });

  it("não deixa célula ou linha vazia formatada engolir a seguinte", async () => {
    const zip = workbook(
      '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" s="2"/><c r="C1"><v>3</v></c><c r="D1" s="2"/><c r="E1"><v>5</v></c></row>' +
        '<row r="2" s="1"/><row r="3"><c r="A3"><v>9</v></c></row></sheetData></worksheet>',
    );
    const { rows } = await parseJornadaBatchXlsx(zip);
    expect(rows).toEqual([[1, "", 3, "", 5], [], [9]]);
  });

  it.each([
    ["linha sem fechamento", `<worksheet><sheetData>${'<row r="1">'.repeat(20_000)}`],
    ["célula sem fechamento", `<worksheet><sheetData><row r="1">${'<c r="A1">'.repeat(20_000)}</row></sheetData></worksheet>`],
    ["valor sem fechamento", `<worksheet><sheetData><row r="1"><c r="A1">${"<v>".repeat(20_000)}</c></row></sheetData></worksheet>`],
    ["CDATA sem fechamento", `<worksheet><sheetData><row r="1"><c r="A1"><v>${"<![CDATA[".repeat(20_000)}</v></c></row></sheetData></worksheet>`],
  ])("recusa XML malformado em tempo linear: %s", async (_label, sheet) => {
    const started = performance.now();
    await expect(parseJornadaBatchXlsx(workbook(sheet))).rejects.toThrow("XML inválido");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  const sheetName = "xl/worksheets/sheet1.xml";
  const minimal = () =>
    Buffer.from(
      zipSync({
        [sheetName]: strToU8('<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>'),
        "xl/media/image1.png": strToU8("não é usado".repeat(100)),
      }),
    );

  it.each([
    ["arquivo truncado", (zip: Buffer) => zip.subarray(0, zip.length - 30)],
    ["entrada cifrada", (zip: Buffer) => tamperZip(zip, sheetName, "flags")],
    ["método não suportado", (zip: Buffer) => tamperZip(zip, sheetName, "method")],
    ["tamanho declarado menor que o real", (zip: Buffer) => tamperZip(zip, sheetName, "size")],
  ])("recusa %s", async (_label, damage) => {
    await expect(parseJornadaBatchXlsx(damage(minimal()))).rejects.toThrow();
  });

  it("não descompacta itens que não usa", async () => {
    const zip = tamperZip(minimal(), "xl/media/image1.png", "size");
    await expect(parseJornadaBatchXlsx(zip)).resolves.toMatchObject({ rows: [[1]] });
  });
});
