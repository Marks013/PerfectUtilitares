import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PDFDocument } from "pdf-lib";
import { resolvePdfStorageKey } from "@/lib/pdf/storage";
import { bindPdfProcessAbort, terminatePdfProcess, throwIfPdfExecutionAborted } from "./execution-abort";
import { PdfOfficeError } from "./office-error";
import { officeProcessEnvironment } from "./office-process-environment";
import { convertOfficeThroughSandbox } from "./office-sandbox-client";

export { PdfOfficeError } from "./office-error";

function runLibreOffice(args: string[], profileDirectory: string) {
  return new Promise<void>((resolve, reject) => {
    const binary = process.env.LIBREOFFICE_BIN || "soffice";
    throwIfPdfExecutionAborted();
    const child = spawn(binary, args, {
      env: officeProcessEnvironment(profileDirectory),
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe"],
    });
    const abortSignal = bindPdfProcessAbort(child, true);
    let errorOutput = "";
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (abortSignal?.aborted) reject(abortSignal.reason);
      else callback();
    };
    let timedOut = false;
    const terminateGroup = () => terminatePdfProcess(child, true);
    child.once("exit", terminateGroup);
    const timeout = setTimeout(() => {
      if (abortSignal?.aborted) return;
      timedOut = true;
      terminateGroup();
    }, 180_000);

    child.stderr.on("data", (chunk: Buffer) => {
      if (errorOutput.length < 8_000) errorOutput += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      finish(() =>
        reject(
          error && "code" in error && error.code === "ENOENT"
            ? new PdfOfficeError(
                "OFFICE_TOOL_UNAVAILABLE",
                "O conversor de documentos não está instalado no servidor.",
              )
            : error,
        ),
      );
    });
    child.once("close", (code) => {
      finish(() => {
        if (timedOut) {
          reject(new PdfOfficeError("OFFICE_CONVERSION_TIMEOUT", "A conversão excedeu o tempo permitido."));
          return;
        }
        if (code === 0) {
          resolve();
          return;
        }
        reject(
          new PdfOfficeError(
            "OFFICE_CONVERSION_FAILED",
            "O documento não pôde ser convertido para PDF.",
            errorOutput.trim(),
          ),
        );
      });
    });
  });
}

async function convertLocally(inputPath: string, jobId: string) {
  const workKey = `${jobId}/work/${randomUUID()}`;
  const workDirectory = resolvePdfStorageKey(workKey);
  const profileDirectory = path.join(workDirectory, "profile");
  const outputDirectory = path.join(workDirectory, "output");
  try {
    throwIfPdfExecutionAborted();
    await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
    await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
    await runLibreOffice(
      [
        "--headless",
        "--nologo",
        "--nodefault",
        "--nolockcheck",
        "--nofirststartwizard",
        `-env:UserInstallation=${pathToFileURL(profileDirectory).href}`,
        "--convert-to",
        "pdf",
        "--outdir",
        outputDirectory,
        inputPath,
      ],
      profileDirectory,
    );
    const outputName = (await readdir(outputDirectory)).find((fileName) =>
      fileName.toLowerCase().endsWith(".pdf"),
    );
    if (!outputName) {
      throw new PdfOfficeError(
        "OFFICE_OUTPUT_MISSING",
        "A conversão não gerou um arquivo PDF.",
      );
    }
    return new Uint8Array(
      await readFile(path.join(outputDirectory, outputName)),
    );
  } finally {
    await rm(workDirectory, { force: true, recursive: true }).catch(
      () => undefined,
    );
  }
}

export async function convertOfficeToPdf({
  jobId, onProgress, storageKey,
}: {
  jobId: string;
  onProgress?: (progress: number) => Promise<void> | void;
  storageKey: string;
}) {
  throwIfPdfExecutionAborted();
  const inputPath = resolvePdfStorageKey(storageKey);
  const socketPath = process.env.PDF_OFFICE_SOCKET;
  if (socketPath === undefined && process.env.NODE_ENV === "production") {
    throw new PdfOfficeError("OFFICE_TOOL_UNAVAILABLE", "O conversor isolado não está configurado neste ambiente.");
  }
  await onProgress?.(10);
  await onProgress?.(20);
  const output = socketPath === undefined
    ? await convertLocally(inputPath, jobId)
    : await convertOfficeThroughSandbox(socketPath, inputPath);
  throwIfPdfExecutionAborted();
  await onProgress?.(70);
  await onProgress?.(85);
  try {
    const document = await PDFDocument.load(output, { updateMetadata: false });
    if (!document.getPageCount()) throw new Error("PDF sem páginas");
  } catch (error) {
    throw new PdfOfficeError(
      "OFFICE_OUTPUT_INVALID",
      "A conversão gerou um PDF inválido ou vazio.",
      error instanceof Error ? error.message : String(error),
    );
  }
  await onProgress?.(95);
  return output;
}
