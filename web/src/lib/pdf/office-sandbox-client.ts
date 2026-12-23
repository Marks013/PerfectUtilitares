import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_PDF_FILE_BYTES } from "./constants";
import { getPdfExecutionAbortSignal, throwIfPdfExecutionAborted } from "./execution-abort";
import { PdfExecutionSemaphore } from "./execution-semaphore";
import { PdfOfficeError } from "./office-error";
import { PDF_OFFICE_FILE_TIMEOUT_SECONDS } from "./office-queue-budget";

const officeSlot = new PdfExecutionSemaphore(1);
class OfficeBusyError extends Error {}

function unavailable() {
  return new PdfOfficeError("OFFICE_SANDBOX_UNAVAILABLE", "O conversor isolado está indisponível. Tente novamente mais tarde.");
}

function invalidOutput() {
  return new PdfOfficeError("OFFICE_OUTPUT_INVALID", "O conversor não entregou um PDF completo.");
}

async function readResponse(response: IncomingMessage) {
  const status = response.statusCode;
  if (status !== 200) {
    response.destroy();
    if (status === 400 || status === 413 || status === 415 || status === 422) {
      throw new PdfOfficeError("OFFICE_SANDBOX_DOCUMENT_REJECTED", "Não foi possível converter este documento. Confira o formato e o tamanho do arquivo.");
    }
    if (status === 504) {
      throw new PdfOfficeError("OFFICE_CONVERSION_TIMEOUT", "A conversão excedeu o tempo permitido.");
    }
    if (status === 429) throw new OfficeBusyError();
    throw unavailable();
  }

  const lengthHeader = response.headers["content-length"];
  const length = Number(lengthHeader);
  if (response.headers["content-type"] !== "application/pdf" || !lengthHeader || !/^\d+$/.test(lengthHeader) || length < 1 || length > MAX_PDF_FILE_BYTES) {
    response.destroy();
    throw invalidOutput();
  }

  const bytes = Buffer.alloc(length);
  let offset = 0;
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk) || offset + chunk.length > length) {
      response.destroy();
      throw invalidOutput();
    }
    chunk.copy(bytes, offset);
    offset += chunk.length;
  }
  if (!response.complete || offset !== length) throw invalidOutput();
  return bytes;
}

async function convert(socketPath: string, inputPath: string) {
  throwIfPdfExecutionAborted();
  if (!path.isAbsolute(socketPath)) {
    throw new PdfOfficeError("OFFICE_TOOL_UNAVAILABLE", "O endereço local do conversor isolado está incorreto.");
  }
  const extension = path.extname(inputPath).toLowerCase();
  const input = await stat(inputPath);
  if ((extension !== ".docx" && extension !== ".xlsx") || !input.isFile() || input.size < 1 || input.size > MAX_PDF_FILE_BYTES) {
    throw new PdfOfficeError("OFFICE_SANDBOX_DOCUMENT_REJECTED", "Envie um documento Word ou Excel válido de até 100 MB.");
  }

  const jobSignal = getPdfExecutionAbortSignal();
  // This deadline covers connection, upload, conversion and slow responses.
  const deadline = AbortSignal.timeout(PDF_OFFICE_FILE_TIMEOUT_SECONDS * 1_000);
  const signal = jobSignal ? AbortSignal.any([jobSignal, deadline]) : deadline;
  try {
    const attempt = () =>
      new Promise<Uint8Array>((resolve, reject) => {
        const transport = request(
          {
            socketPath,
            path: `/convert/${extension.slice(1)}`,
            method: "POST",
            agent: false,
            headers: { "Content-Type": "application/octet-stream", "Content-Length": input.size },
            signal,
          },
          response => {
            void readResponse(response).then(resolve, reject);
          },
        );
        transport.once("error", reject);
        const file = createReadStream(inputPath);
        file.once("error", error => transport.destroy(error));
        transport.once("close", () => file.destroy());
        file.pipe(transport);
      });
    // The response can reach us just before the sandbox has freed its job slot.
    // Retry only its explicit busy response, not an ambiguous conversion failure.
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof OfficeBusyError)) throw error;
      await delay(150, undefined, { signal });
      return await attempt();
    }
  } catch (error) {
    jobSignal?.throwIfAborted();
    if (deadline.aborted) {
      throw new PdfOfficeError("OFFICE_CONVERSION_TIMEOUT", "A conversão excedeu o tempo permitido.");
    }
    if (error instanceof PdfOfficeError) throw error;
    throw unavailable();
  }
}

export function convertOfficeThroughSandbox(socketPath: string, inputPath: string) {
  return officeSlot.run(() => convert(socketPath, inputPath));
}
