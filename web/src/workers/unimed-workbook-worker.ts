import { parentPort, workerData } from "node:worker_threads";
import { serialize } from "node:v8";
import readXlsxFile, { readSheet, type Row } from "read-excel-file/node";
import { prepareUnimedXlsxArchive } from "@/lib/unimed/xlsx-security";

const PAYROLL_SHEETS = ["PLANILHA1", "GERAL"];

/** Planilha1 is the raw export; a complete GERAL sheet is accepted when it is missing. */
async function readPayrollSheet(bytes: Buffer) {
  const workbook = await readXlsxFile(bytes);
  const byName = (name: string) => workbook.find((item) => item.sheet.trim().toLocaleUpperCase("pt-BR") === name);
  return PAYROLL_SHEETS.map(byName).find((item) => item !== undefined);
}

async function main() {
  if (!parentPort) throw new Error("Unimed workbook worker requires a parent port.");
  try {
    if (!(workerData?.buffer instanceof Uint8Array) || workerData.buffer.byteLength > 10 * 1024 * 1024) {
      throw new Error("Invalid workbook input.");
    }
    const bytes = prepareUnimedXlsxArchive(
      Buffer.from(workerData.buffer.buffer, workerData.buffer.byteOffset, workerData.buffer.byteLength),
    );
    let rows: Row[];
    let sheet: string | undefined;
    if (workerData.source === "PAYROLL_LOANS") {
      const found = await readPayrollSheet(bytes);
      if (!found) {
        parentPort.postMessage({ ok: false, code: "SHEET_NOT_FOUND" });
        return;
      }
      rows = found.data;
      sheet = found.sheet;
    } else {
      // Only the first worksheet is part of the address import contract.
      rows = await readSheet(bytes, 1);
    }
    if (!rows.length || rows.length > 100_000) {
      throw new Error("Workbook output exceeds its safe resource budget.");
    }
    if (serialize(rows).byteLength > 32 * 1024 * 1024) {
      parentPort.postMessage({ ok: false, code: "OUTPUT_TOO_LARGE" });
      return;
    }
    parentPort.postMessage({ ok: true, rows, sheet });
  } catch {
    // Archive paths, XML, cells and parser internals must not enter logs or responses.
    parentPort.postMessage({ ok: false });
  } finally {
    parentPort.close();
  }
}
void main();
