import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { PdfOfficeError } from "./office";
import { officeProcessEnvironment } from "./office-process-environment";
import { resolvePdfStorageKey } from "./storage";
import { bindPdfProcessAbort, throwIfPdfExecutionAborted } from "./execution-abort";

const EXPORT_MESSAGES: Record<string, string> = {
  PDF_OFFICE_PAGE_LIMIT: "Converta PDFs com até 100 páginas. Divida o documento e tente novamente.",
  PDF_OFFICE_PAGE_TOO_LARGE: "Uma página é grande demais para converter. Recorte ou reduza suas dimensões.",
  PDF_OFFICE_PAGE_TOO_COMPLEX: "Uma página contém elementos demais. Divida ou simplifique o PDF.",
  PDF_OFFICE_OCR_FAILED:
    "Não foi possível executar o reconhecimento de texto neste PDF. Envie menos páginas ou imprima o documento como um novo PDF e tente novamente.",
  PDF_OFFICE_OCR_NO_TEXT: "Não foi possível identificar texto em nenhuma página digitalizada. Confira a nitidez do PDF.",
  PDF_OFFICE_OCR_PARTIAL: "Não foi possível confirmar a leitura do conteúdo rasterizado em uma página. Envie uma digitalização mais nítida.",
  PDF_OFFICE_OUTPUT_TOO_LARGE: "O documento convertido ultrapassou 100 MB. Divida o PDF e tente novamente.",
  PDF_OFFICE_RESOURCE_LIMIT: "O PDF ultrapassou os recursos disponíveis para conversão. Divida o documento e tente novamente.",
  PDF_OFFICE_CONVERSION_FAILED: "Não foi possível reconstruir este PDF. Confira se ele abre normalmente e tente converter menos páginas.",
};
const MAX_PROTOCOL_LINE_LENGTH = 4096;

function isPageNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}

export async function convertPdfToOffice({
  jobId,
  storageKey,
  extension,
  onProgress,
  onImagePages,
  timeoutMs = 480_000,
}: {
  jobId: string;
  storageKey: string;
  extension: "docx" | "xlsx";
  onProgress?: (progress: number) => Promise<void> | void;
  /** Pages kept as pictures because their scan could not be read. */
  onImagePages?: (pages: number[]) => void;
  timeoutMs?: number;
}) {
  const workDirectory = resolvePdfStorageKey(`${jobId}/work/${randomUUID()}`);
  await mkdir(workDirectory, { recursive: true, mode: 0o700 });
  const outputPath = path.join(workDirectory, `converted.${extension}`);
  let progressTask = Promise.resolve();
  let imagePages: number[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      throwIfPdfExecutionAborted();
      const child = spawn(
        process.env.PDF_OFFICE_PYTHON || "/opt/pdf-office/bin/python3",
        [process.env.PDF_OFFICE_SCRIPT || path.resolve("src/lib/pdf/office-export.py"), resolvePdfStorageKey(storageKey), outputPath, extension],
        {
          shell: false,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...officeProcessEnvironment(workDirectory), PYTHONDONTWRITEBYTECODE: "1", OMP_THREAD_LIMIT: "1" },
        },
      );
      const abortSignal = bindPdfProcessAbort(child, true);
      let errorCode = "PDF_OFFICE_CONVERSION_FAILED";
      let pending: string | null = "";
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (abortSignal?.aborted) reject(abortSignal.reason);
        else if (error) reject(error);
        else resolve();
      };
      const terminateGroup = () => {
        try {
          if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* The process may already have exited. */
        }
      };
      // Internal OCR timeouts may leave descendants after the converter exits.
      // Keep them in the same group and terminate them before close/cleanup.
      child.once("exit", terminateGroup);
      const timer = setTimeout(
        () => {
          if (abortSignal?.aborted) return;
          // Wait for close before deleting its work directory.
          errorCode = "OFFICE_CONVERSION_TIMEOUT";
          terminateGroup();
        },
        Math.max(1, timeoutMs),
      );
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (errorCode === "OFFICE_CONVERSION_TIMEOUT" || abortSignal?.aborted) return;
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf("\n", start);
          const end = newline === -1 ? chunk.length : newline;
          // Discard an oversized record through its newline, never parse its suffix.
          const line: string | null = pending !== null && pending.length + end - start <= MAX_PROTOCOL_LINE_LENGTH ? pending + chunk.slice(start, end) : null;
          if (newline === -1) {
            pending = line;
            break;
          }
          pending = "";
          start = newline + 1;
          if (!line) continue;
          try {
            const event = JSON.parse(line) as { progress?: number; error?: string; imagePages?: unknown };
            if (Array.isArray(event.imagePages)) imagePages = event.imagePages.filter(isPageNumber);
            if (event.error && Object.hasOwn(EXPORT_MESSAGES, event.error)) errorCode = event.error;
            if (typeof event.progress === "number" && Number.isFinite(event.progress)) {
              const progress = Math.max(0, Math.min(95, event.progress));
              progressTask = progressTask.then(() => onProgress?.(progress)).catch(() => undefined);
            }
          } catch {
            /* Ignore non-protocol output without logging PDF contents. */
          }
        }
      });
      child.once("error", error => {
        const code = "code" in error && typeof error.code === "string" ? error.code : "PDF_OFFICE_CONVERSION_FAILED";
        finish(
          new PdfOfficeError(code === "ENOENT" ? "OFFICE_TOOL_UNAVAILABLE" : code, "O conversor de documentos está indisponível. Tente novamente mais tarde."),
        );
      });
      child.once("close", code => {
        if (code === 0 && errorCode !== "OFFICE_CONVERSION_TIMEOUT") return finish();
        finish(
          new PdfOfficeError(
            errorCode,
            errorCode === "OFFICE_CONVERSION_TIMEOUT"
              ? "A conversão excedeu o tempo permitido. Divida o PDF ou envie menos arquivos."
              : (EXPORT_MESSAGES[errorCode] ?? EXPORT_MESSAGES.PDF_OFFICE_CONVERSION_FAILED),
          ),
        );
      });
    });
    await progressTask;
    const outputStat = await stat(outputPath).catch(() => {
      throw new PdfOfficeError("OFFICE_OUTPUT_MISSING", "A conversão não gerou o documento esperado. Tente novamente com menos páginas.");
    });
    if (!outputStat.size || outputStat.size > 100 * 1024 * 1024) {
      throw new PdfOfficeError("PDF_OFFICE_OUTPUT_TOO_LARGE", EXPORT_MESSAGES.PDF_OFFICE_OUTPUT_TOO_LARGE);
    }
    if (imagePages.length) onImagePages?.(imagePages);
    return new Uint8Array(await readFile(outputPath));
  } finally {
    await progressTask;
    await rm(workDirectory, { recursive: true, force: true });
  }
}
