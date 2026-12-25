import { build } from "esbuild";
import type { WorkerOptions } from "node:worker_threads";
import { strToU8, zipSync } from "fflate";
import { beforeAll, describe, expect, it, vi } from "vitest";
const compiled = vi.hoisted(() => ({ worker: "" }));
vi.mock("node:worker_threads", async importOriginal => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(_filename: string, options: WorkerOptions) {
        super(compiled.worker, { ...options, eval: true });
      }
    },
  };
});
beforeAll(async () => {
  dbFake.query.mockResolvedValue([{ acquired: true }]);
  // Exercise the production worker in a real thread without relying on stale dist files.
  const output = await build({
    entryPoints: ["src/workers/unimed-workbook-worker.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    write: false,
    logLevel: "silent",
  });
  compiled.worker = output.outputFiles[0].text;
});
vi.mock("@/lib/db", () => import("@/test/db-fake"));
import { readAddressWorkbook, readPayrollLoanWorkbook } from "./workbook-processing";
import { parseAddressRows } from "./importer-workbook";
import { dbFake } from "@/test/db-fake";

const SHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
type Cells = (string | number)[][];
const ADDRESSES: Cells = [
  ["CADASTRO", "NOME", "CPF", "ENDERECO", "N", "BAIRRO", "CEP", "CIDADE", "UF", "PIS"],
  [123, "Colaborador de teste", "", "Rua Exemplo", 10, "Centro", "87000000", "Cidade Exemplo", "PR", ""],
];
function sheetXml(rows: Cells) {
  const sheetRows = rows
    .map(
      (row, index) =>
        `<row r="${index + 1}">${row
          .map((value, column) => {
            const ref = `${String.fromCharCode(65 + column)}${index + 1}`;
            return typeof value === "number" ? `<c r="${ref}"><v>${value}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
          })
          .join("")}</row>`,
    )
    .join("");
  return `<worksheet xmlns="${SHEET}"><sheetData>${sheetRows}</sheetData></worksheet>`;
}
function workbook(sheets: Record<string, Cells> = { Endereços: ADDRESSES }) {
  const names = Object.keys(sheets);
  const parts = {
    "[Content_Types].xml":
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ` +
      `ContentType="application/xml"/><Default Extension="rels" ` +
      `ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ` +
      `ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${names
        .map(
          (_, index) =>
            `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ` +
            `ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
        )
        .join("")}` +
      `</Types>`,
    "_rels/.rels": `<Relationships xmlns="${REL}"><Relationship Id="r1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<workbook xmlns="${SHEET}" xmlns:r="${OFFICE}"><sheets>${names.map((name, index) => `<sheet name="${name}" sheetId="${index + 1}" r:id="r${index + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${REL}">${names.map((_, index) => `<Relationship Id="r${index + 1}" Type="${OFFICE}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`,
    ...Object.fromEntries(names.map((name, index) => [`xl/worksheets/sheet${index + 1}.xml`, sheetXml(sheets[name])])),
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, strToU8(value)]))));
}
describe("Unimed real XLSX worker", () => {
  it("reads actual zipped XML and preserves typed cells for the existing address parser", async () => {
    const rows = await readAddressWorkbook(workbook(), new AbortController().signal);
    expect(rows[1][0]).toBe(123);
    const parsed = parseAddressRows("enderecos.xlsx", rows);
    expect(parsed.rows).toEqual([expect.objectContaining({ registration: "123", fullName: "Colaborador de teste", number: "10", state: "PR" })]);
    expect(parsed.rejectedCount).toBe(0);
  });
  it("prefers Planilha1 for payroll loans and accepts GERAL when it is missing", async () => {
    const signal = new AbortController().signal;
    await expect(readPayrollLoanWorkbook(workbook({ GERAL: [["geral"]], " planilha1 ": [["bruto", 7]] }), signal)).resolves.toEqual({
      sheet: " planilha1 ",
      rows: [["bruto", 7]],
    });
    await expect(readPayrollLoanWorkbook(workbook({ Resumo: [["x"]], Geral: [["geral"]] }), signal)).resolves.toEqual({ sheet: "Geral", rows: [["geral"]] });
    await expect(readPayrollLoanWorkbook(workbook({ Resumo: [["x"]] }), signal)).rejects.toMatchObject({
      code: "UNIMED_PAYROLL_LOAN_FILE_INVALID",
      status: 400,
      message: expect.stringContaining("Planilha1"),
    });
  });
  it("reads the largest accepted payroll sheet within the worker memory limit", async () => {
    const row = Array.from({ length: 22 }, (_, column) => (column % 3 ? `Valor sintético ${column}` : 1000 + column));
    const { rows } = await readPayrollLoanWorkbook(workbook({ Planilha1: Array.from({ length: 25_000 }, () => row) }), new AbortController().signal);
    expect(rows).toHaveLength(25_000);
  }, 40_000);
  it("rejects malformed archives without exposing parser or cell internals", async () => {
    await expect(readAddressWorkbook(Buffer.from("private data"), new AbortController().signal)).rejects.toMatchObject({
      code: "UNIMED_ADDRESS_FILE_INVALID",
      status: 400,
    });
    await expect(readPayrollLoanWorkbook(Buffer.from("private data"), new AbortController().signal)).rejects.toMatchObject({
      code: "UNIMED_PAYROLL_LOAN_FILE_INVALID",
      status: 400,
    });
  });
});
