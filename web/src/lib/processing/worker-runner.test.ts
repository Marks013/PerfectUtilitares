import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { WorkerOptions } from "node:worker_threads";
import { strToU8, zipSync } from "fflate";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// O executor sobe o arquivo compilado em dist/; aqui o pacote é compilado em memória,
// com as mesmas opções do build, para exercitar uma thread de verdade.
const worker = vi.hoisted(() => ({ bundle: "", source: "", options: [] as WorkerOptions[], active: 0, peak: 0 }));
vi.mock("node:worker_threads", async importOriginal => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(_path: string | URL, options: WorkerOptions) {
        super(worker.source, { ...options, eval: true });
        worker.options.push(options);
        worker.active += 1;
        worker.peak = Math.max(worker.peak, worker.active);
        this.once("exit", () => {
          worker.active -= 1;
        });
      }
    },
  };
});

import { parseCompetencyFileName } from "@/lib/reajuste-salarial/competency";
import { SalaryAdjustmentError } from "@/lib/reajuste-salarial/errors";
import { parseSalaryAdvanceScopeSettings } from "@/lib/reajuste-salarial/payroll-scope";
import { XlsxSecurityError } from "@/lib/spreadsheets/xlsx-security";
import { UnimedImportValidationError } from "@/lib/unimed/importer";
import { DEFAULT_JORNADA_BATCH_CONFIG } from "@/lib/jornada/batch-validation";
import { DEFAULT_JORNADA_RULES } from "@/lib/jornada/default-rules";
import { ProcessingWorkerError, processingStageOf } from "./task-errors";
import { PROCESSING_LIMITS, runInWorker } from "./worker-runner";

beforeAll(async () => {
  const directory = await mkdtemp(join(tmpdir(), "processing-worker-"));
  const output = join(directory, "worker.cjs");
  try {
    await promisify(execFile)(process.execPath, ["scripts/build-processing-worker.mjs", output], { cwd: fileURLToPath(new URL("../../..", import.meta.url)) });
    worker.bundle = await readFile(output, "utf8");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

beforeEach(() => {
  worker.source = worker.bundle;
  worker.options = [];
  worker.active = 0;
  worker.peak = 0;
});

function xlsx(sheetData: string) {
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "_rels/.rels": strToU8("<Relationships/>"),
      "xl/workbook.xml": strToU8(
        '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Plan1" sheetId="1" r:id="rId1"/></sheets></workbook>',
      ),
      "xl/_rels/workbook.xml.rels": strToU8(
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
      "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${sheetData}</sheetData></worksheet>`),
    }),
  );
}
const cells = (rows: string[][]) =>
  rows
    .map(
      (row, index) =>
        `<row r="${index + 1}">${row.map((value, column) => `<c r="${String.fromCharCode(65 + column)}${index + 1}" t="inlineStr"><is><t>${value}</t></is></c>`).join("")}</row>`,
    )
    .join("");

const payroll = () =>
  xlsx(
    cells([
      ["0001", "EMPRESA TESTE", "Pág.:", "1"],
      ["FOLHA DE PAGAMENTO"],
      ["Local:", "01 MATRIZ"],
      ["Tipo:", "1", "Colaborador:", "1 - ANA TESTE", "Sit:", "Trabalhando"],
      ["Cargo:", "0001 - OPERADOR"],
      ["565", "01", "Bonus Convenc. SINDECOMU", "", "1,00", "80,00"],
      ["901", "01", "Indenização Compensatória", "", "0,00", "170,00"],
      ["INSS Proc:", "2.000,00"],
    ]),
  );

const jornada = (format: "json" | "pdf") => ({
  buffer: xlsx(
    cells([
      ["matricula", "horarios"],
      ["", ""],
      ["TESTE01", "08:00 às 12:00 e 13:00 às 17:00"],
    ]),
  ),
  fileName: "jornada.xlsx",
  config: { ...DEFAULT_JORNADA_BATCH_CONFIG, usarHorariosAgrupados: true },
  rules: DEFAULT_JORNADA_RULES,
  codigoByHorario: new Map<string, string>(),
  format,
  detalhado: false,
});

function scopeSettings() {
  const form = new FormData();
  form.set("percentage", "4,42");
  form.set("packerPercentage", "2.2655");
  return parseSalaryAdvanceScopeSettings(form);
}
const competency = parseCompetencyFileName("06-2026.xlsx");

describe("processamento em worker (thread real)", () => {
  it("gera o PDF da antecipação e não repassa segredos à thread", async () => {
    process.env.REAJUSTE_ACCESS_COOKIE_SECRET = "segredo";
    const result = await runInWorker("salary-advance-pdf", {
      files: [{ name: "06-2026.xlsx", competency, bytes: payroll() }],
      scopeSettings: scopeSettings(),
      eventSettings: undefined,
      reportType: "detailed",
    });
    delete process.env.REAJUSTE_ACCESS_COOKIE_SECRET;
    if (result.status !== "ok") throw new Error(result.status);
    expect(Buffer.from(result.pdf.subarray(0, 5)).toString()).toBe("%PDF-");
    expect(Object.keys(worker.options[0].env as NodeJS.ProcessEnv)).not.toContain("REAJUSTE_ACCESS_COOKIE_SECRET");
    expect(worker.options[0].resourceLimits?.maxOldGenerationSizeMb).toBe(PROCESSING_LIMITS.maxOldGenerationSizeMb);
  });

  it.each(["json", "pdf"] as const)("confere a jornada em lote e devolve %s", async format => {
    const bytes = Buffer.from(await runInWorker("jornada-batch", jornada(format)));
    if (format === "pdf") expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    else expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({ totalLinhas: 1, validos: 1 });
  });

  it("lê os CSVs da Unimed", async () => {
    const header = "CODIGO;NOME;MATRICULA;CATEGORIA;CPF;DATA DE NASCIMENTO;PLANO;DATA DE INCLUSAO;CNPJ";
    const line = "B1;PESSOA TESTE;1;Titular;52998224725;01/02/1980;UNIPLAN;01/01/2020;";
    const result = await runInWorker("unimed-csv", {
      beneficiaryFiles: [{ name: "MATRIZ.csv", bytes: Buffer.from(`${header}\n${line}`) }],
      invoiceFiles: [],
    });
    expect(result.beneficiaries?.rows).toEqual([expect.objectContaining({ sourceKey: "B1", cpf: "52998224725" })]);
    expect(result.invoiceItems).toBeUndefined();
  });

  it("analisa o FPRE131, gera o PDF do reajuste e apura os eventos", async () => {
    const revision = xlsx(
      cells([
        ["Cadastro", "Nome", "", "", "", "Admissão", "Cargo", "", "", "Salário"],
        ["08 , TIRADENTES"],
        ["1", "ANA TESTE", "", "", "", "01/01/2020", "CAIXA", "", "", "2.143,70"],
        ["Total", "08 , TIRADENTES", "", "", "", "", "00001", "", "", "2.143,70"],
        ["Total Geral", "", "", "", "", "", "00001", "", "", "2.143,70"],
      ]),
    );
    const analysis = await runInWorker("salary-revision-analysis", { name: "FPRE131.xlsx", bytes: revision, fileHash: "a".repeat(64) });
    expect(JSON.parse(Buffer.from(analysis).toString("utf8"))).toMatchObject({ analysis: { employeeCount: 1 } });
    const pdf = await runInWorker("salary-revision-pdf", {
      name: "FPRE131.xlsx",
      bytes: revision,
      percentageBasisPoints: 442n,
      rules: [],
      adjustmentScope: "all",
    });
    expect(Buffer.from(pdf.subarray(0, 5)).toString()).toBe("%PDF-");

    const events = await runInWorker("salary-events", {
      files: [{ name: "06-2026.xlsx", competency, bytes: payroll() }],
      settings: {
        bonusOldValueCents: "8000",
        bonusNewValueCents: "9000",
        sundayOldValueCents: "8500",
        sundayNewValueCents: "9000",
        historicOverrides: [],
      },
      salaryScope: "standard",
      excludeAbsentLatest: false,
      output: "pdf",
    });
    if (events.status !== "pdf") throw new Error(events.status);
    expect(Buffer.from(events.pdf.subarray(0, 5)).toString()).toBe("%PDF-");
    expect(events).toMatchObject({ first: "06-2026", last: "06-2026" });
  });

  it("devolve os erros de domínio com a mesma classe, código, mensagem e etapa", async () => {
    const workbook = await runInWorker("salary-advance-pdf", {
      files: [{ name: "06-2026.xlsx", competency, bytes: Buffer.from("nao e zip") }],
      scopeSettings: scopeSettings(),
      eventSettings: undefined,
      reportType: "detailed",
    }).catch((error: unknown) => error);
    expect(workbook).toBeInstanceOf(XlsxSecurityError);
    expect(processingStageOf(workbook)).toBe("parse");

    const structure = await runInWorker("salary-advance-pdf", {
      files: [{ name: "06-2026.xlsx", competency, bytes: xlsx(cells([["nada"]])) }],
      scopeSettings: scopeSettings(),
      eventSettings: undefined,
      reportType: "detailed",
    }).catch((error: unknown) => error);
    expect(structure).toBeInstanceOf(SalaryAdjustmentError);
    expect(structure).toMatchObject({ code: "REAJUSTE_WORKBOOK_INVALID", status: 400, diagnostics: expect.any(Array) });

    const csv = await runInWorker("unimed-csv", { beneficiaryFiles: [], invoiceFiles: [{ name: "a.csv", bytes: Buffer.from("x;y\n1;2") }] }).catch(
      (error: unknown) => error,
    );
    expect(csv).toBeInstanceOf(UnimedImportValidationError);
    expect(csv).toMatchObject({ code: "UNIMED_INVOICE_FILES_INVALID", message: expect.stringContaining("colunas obrigatórias") });
  });

  it("roda uma thread por vez, para os limites de memória não se somarem no contêiner", async () => {
    worker.source = 'const { parentPort } = require("node:worker_threads"); setTimeout(() => parentPort.postMessage({ ok: true, value: 1 }), 30);';
    const { queue } = PROCESSING_LIMITS;
    const order: string[] = [];
    const run = (label: string, task: Promise<unknown>) => task.then(() => order.push(label));
    const pending = Array.from({ length: 1 + queue + 1 }, () => run("jornada", runInWorker("jornada-batch", jornada("json"))));
    const salary = run("reajuste", runInWorker("salary-revision-analysis", { name: "a.xlsx", bytes: Buffer.from("a"), fileHash: "a" }));
    const settled = await Promise.allSettled(pending);
    await salary;

    expect(settled.filter(item => item.status === "fulfilled")).toHaveLength(1 + queue);
    expect(settled.at(-1)).toMatchObject({ status: "rejected", reason: { name: "ProcessingWorkerError", reason: "busy" } });
    expect(worker.peak).toBe(1);
    // A Jornada é aberta ao público: a fila dela cheia não recusa nem atrasa quem tem login.
    expect(order.indexOf("reajuste")).toBe(1);
  });

  it.each([
    ["timeout", "setInterval(() => {}, 1000);", { timeoutMs: 200 }],
    // Simulado: um --max-old-space-size em NODE_OPTIONS anula o resourceLimits no executor de testes.
    ["memory", 'throw Object.assign(new Error("limite"), { code: "ERR_WORKER_OUT_OF_MEMORY" });', {}],
    ["crashed", 'throw new Error("falha interna");', {}],
    ["crashed", "", {}],
  ] as const)("encerra a thread e libera a vaga em caso de %s", async (reason, source, limits) => {
    console.error = vi.fn();
    worker.source = source;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await runInWorker("jornada-batch", jornada("json"), limits).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ProcessingWorkerError);
      expect(error).toMatchObject({ reason });
    }
    await vi.waitFor(() => expect(worker.active).toBe(0));
  });
});
