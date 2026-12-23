import { strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  prepareXlsxArchive,
  validateXlsxArchive,
  XlsxSecurityError,
} from "./xlsx-security";

function workbook(extra: Record<string, Uint8Array> = {}) {
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "_rels/.rels": strToU8("<Relationships/>"),
      "xl/workbook.xml": strToU8("<workbook/>"),
      "xl/worksheets/sheet1.xml": strToU8("<worksheet/>"),
      ...extra,
    }),
  );
}

describe("shared XLSX archive security", () => {
  it("accepts a bounded workbook", () => {
    expect(validateXlsxArchive(workbook()).entryCount).toBe(4);
  });

  it("supports stricter limits for sensitive import routes", () => {
    expect(() =>
      validateXlsxArchive(workbook(), {
        maxEntryUncompressedBytes: 8,
        maxTotalUncompressedBytes: 32,
      }),
    ).toThrow(/limite/);
  });

  it("normalizes legacy Windows separators after validating the archive", () => {
    const legacy = Buffer.from(
      zipSync({
        "[Content_Types].xml": strToU8("<Types/>"),
        "_rels\\.rels": strToU8("<Relationships/>"),
        "xl\\workbook.xml": strToU8("<workbook/>"),
        "xl\\sheet1.xml": strToU8("<worksheet/>"),
      }),
    );
    const prepared = prepareXlsxArchive(legacy, { strict: true });
    expect(validateXlsxArchive(prepared).usesLegacyPathSeparators).toBe(false);
  });

  it("rejects unsafe paths and strict-profile content", () => {
    expect(() =>
      validateXlsxArchive(workbook({ "../outside.xml": strToU8("x") })),
    ).toThrow(XlsxSecurityError);
    expect(() =>
      validateXlsxArchive(workbook({ "..\\outside.xml": strToU8("x") })),
    ).toThrow(XlsxSecurityError);
    expect(() =>
      validateXlsxArchive(
        workbook({ "xl/vbaProject.bin": strToU8("macro") }),
        { strict: true },
      ),
    ).toThrow(/macros/);
    expect(() =>
      validateXlsxArchive(
        workbook({ "xl/externalLinks/externalLink1.xml": strToU8("link") }),
        { strict: true },
      ),
    ).toThrow(/links externos/);
  });

  it("only opts in to bounded Excel printer settings without allowing other binary parts", () => {
    const options = { strict: true, allowInertPrinterSettings: true };
    const name = "xl/printerSettings/printerSettings1.bin";
    const visualSettings = workbook({ [name]: strToU8("page setup") });
    expect(validateXlsxArchive(visualSettings, options).entryCount).toBe(5);
    expect(() => validateXlsxArchive(visualSettings, { strict: true })).toThrow(/macros/);
    for (const part of ["xl/vbaProject.bin", "xl/embeddings/oleObject1.bin", "xl/printerSettings/other.bin", "xl/externalLinks/externalLink1.xml"]) {
      expect(() => validateXlsxArchive(workbook({ [part]: strToU8("x") }), options)).toThrow(/macros/);
    }
    expect(() => validateXlsxArchive(workbook({ [name]: new Uint8Array(64 * 1024 + 1) }), options)).toThrow(/macros/);
  });
});

// Reescreve o tamanho descompactado declarado (cabeçalho local e diretório central) de uma entrada.
function forgeDeclaredSize(bytes: Buffer, entry: string, size: number) {
  const forged = Buffer.from(bytes);
  for (const [signature, sizeAt, nameAt, lengthAt] of [[0x04034b50, 22, 30, 26], [0x02014b50, 24, 46, 28]]) {
    for (let offset = 0; offset + 46 < forged.length; offset += 1) {
      if (forged.readUInt32LE(offset) !== signature) continue;
      const name = forged.toString("utf8", offset + nameAt, offset + nameAt + forged.readUInt16LE(offset + lengthAt));
      if (name === entry) forged.writeUInt32LE(size, offset + sizeAt);
    }
  }
  return forged;
}

const sheet = (rows: string) => ({ "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`) });

describe("conteúdo do XLSX antes da leitura", () => {
  it("recusa item que descompacta além do tamanho declarado", () => {
    const bytes = forgeDeclaredSize(workbook({ "xl/big.xml": strToU8("a".repeat(100_000)) }), "xl/big.xml", 500);
    expect(() => prepareXlsxArchive(bytes)).toThrow("tamanho declarado");
  });

  it("recusa um segundo fim de diretório escondido no comentário do ZIP", () => {
    const original = workbook();
    const comment = Buffer.alloc(30);
    comment.writeUInt32LE(0x06054b50, 0);
    comment.writeUInt16LE(999, 20);
    const bytes = Buffer.concat([original, comment]);
    bytes.writeUInt16LE(comment.length, original.length - 2);
    expect(() => validateXlsxArchive(bytes)).toThrow(XlsxSecurityError);
  });

  it.each([
    ["célula no canto da planilha", '<row r="1"><c r="A1"><v>1</v></c></row><row r="1048576"><c r="XFD1048576"><v>1</v></c></row>'],
    ["linha fora do Excel", '<row r="1000000000"><c r="A1"><v>1</v></c></row>'],
    ["referência escondida por aspas", '<row r="1"><c r="A1"><v>1</v></c></row><row r="1048576"><c x=">" r="XFD1048576"><v>1</v></c></row>'],
    ["referência escondida por comentário", '<row r="1"><c r="A1"><v>1</v></c></row><!-- <c a=" --><row r="1048576"><c r="XFD1048576" s="1"><v>1</v></c></row>'],
    ["referência codificada", '<row r="1"><c r="&#88;FD1048576"><v>1</v></c></row>'],
    ["abertura de comentário dentro de um atributo", '<row r="1" a="<!--"><c r="A1"><v>1</v></c></row><row r="1048574"><c r="XFD1048574"><v>1</v></c></row><row r="1048575" b="-->"/>'],
    ["referência com prefixo, que o leitor também aceita", '<row r="1"><c r="A1"><v>1</v></c></row><row r="1048576"><c x:r="XFD1048576"><v>1</v></c></row>'],
  ])("recusa %s", (_label, rows) => {
    expect(() => prepareXlsxArchive(workbook(sheet(rows)))).toThrow(XlsxSecurityError);
  });

  it("confere também a planilha gravada numa parte .rels, que o leitor descompacta", () => {
    const bytes = workbook({ "xl/worksheets/sheet1.xml.rels": strToU8(
      '<worksheet><sheetData><row r="1048576"><c r="XFD1048576"><v>1</v></c></row></sheetData></worksheet>') });
    expect(() => prepareXlsxArchive(bytes)).toThrow(XlsxSecurityError);
  });

  it("aceita a declaração do espaço de nomes r numa linha", () => {
    const bytes = workbook(sheet('<row r="1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c r="A1"><v>1</v></c></row>'));
    expect(() => prepareXlsxArchive(bytes)).not.toThrow();
  });

  it("aceita célula vazia formatada longe dos dados", () => {
    const bytes = workbook(sheet('<row r="1"><c r="A1"><v>1</v></c><c r="XFD1" s="2"/></row><row r="1048576" s="1"/>'));
    expect(() => prepareXlsxArchive(bytes)).not.toThrow();
  });

  it("entrega ao leitor somente os itens do diretório central", () => {
    const hidden = Buffer.from(zipSync({ "xl/worksheets/oculta.xml": strToU8("<worksheet/>") }));
    const hiddenEntry = hidden.subarray(0, hidden.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])));
    const original = workbook();
    const eocd = original.length - 22;
    const centralOffset = original.readUInt32LE(eocd + 16);
    const bytes = Buffer.concat([original.subarray(0, centralOffset), hiddenEntry, original.subarray(centralOffset)]);
    bytes.writeUInt32LE(centralOffset + hiddenEntry.length, bytes.length - 22 + 16);
    const prepared = prepareXlsxArchive(bytes);
    expect(prepared.includes("oculta.xml")).toBe(false);
    expect(Object.keys(unzipSync(prepared)).sort()).toEqual(Object.keys(unzipSync(original)).sort());
  });
});
