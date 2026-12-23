// Runs a PDF operation in the pdf-processor container over a private Unix socket.
import { request, type IncomingMessage } from "node:http";
import { createInterface } from "node:readline";
import type { PdfOperationInput, PdfOperationJob, PdfOperationResult } from "./operation-runner";
import {
  PDF_PROCESSOR_HEALTH_PATH,
  PDF_PROCESSOR_MAX_LINE_BYTES,
  PDF_PROCESSOR_PATH,
  processorEventSchema,
} from "./processor-protocol";
import { PdfProcessingError } from "./processor-support";

export function pdfProcessorSocket() {
  return process.env.PDF_PROCESSOR_SOCKET?.trim() || null;
}

function unavailable() {
  return new PdfProcessingError(
    "PDF_PROCESSOR_UNAVAILABLE",
    "O processador de PDF está indisponível.",
  );
}

export async function runPdfOperationRemotely(
  socketPath: string,
  job: PdfOperationJob,
  inputs: readonly PdfOperationInput[],
  { onProgress, signal }: { onProgress: (progress: number) => Promise<void>; signal?: AbortSignal },
): Promise<PdfOperationResult> {
  signal?.throwIfAborted();
  const body = JSON.stringify({
    jobId: job.id,
    operation: job.operation,
    options: job.options,
    inputs: inputs.map(({ id, originalName, storageKey, sizeBytes }) => (
      { id, originalName, storageKey, sizeBytes: sizeBytes.toString() }
    )),
  });
  const outgoing = request({
    socketPath,
    path: PDF_PROCESSOR_PATH,
    method: "POST",
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
  });
  const abort = () => outgoing.destroy();
  signal?.addEventListener("abort", abort, { once: true });
  let reported: Error | undefined;

  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      outgoing.once("response", resolve);
      outgoing.once("error", reject);
      outgoing.once("close", () => reject(unavailable()));
      outgoing.end(body);
    });
    if (response.statusCode !== 200) {
      response.resume();
      throw unavailable();
    }
    let received = 0;
    response.on("data", (chunk: Buffer) => {
      received = chunk.includes(10) ? 0 : received + chunk.length;
      if (received > PDF_PROCESSOR_MAX_LINE_BYTES) outgoing.destroy();
    });
    for await (const line of createInterface({ input: response, crlfDelay: Infinity })) {
      signal?.throwIfAborted();
      const event = processorEventSchema.parse(JSON.parse(line));
      if (event.type === "progress") {
        await onProgress(event.value);
      } else if (event.type === "failed") {
        // Keep the name and code: they decide the public message and the retry.
        reported = Object.assign(new Error(event.error.message), { name: event.error.name },
          event.error.code ? { code: event.error.code } : {});
        throw reported;
      } else {
        return {
          failedInputs: event.result.failedInputs,
          outputs: event.result.outputs.map((output) => ({ ...output, sizeBytes: BigInt(output.sizeBytes) })),
        };
      }
    }
    throw unavailable();
  } catch (error) {
    signal?.throwIfAborted();
    // A lost connection means the processor crashed or restarted: retry later.
    if (error !== reported && error instanceof Error && "code" in error
      && typeof error.code === "string" && /^E[A-Z]+$|^ERR_/.test(error.code)) {
      throw unavailable();
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    outgoing.destroy();
  }
}

/** Revisions reported by the processor, or null when it does not answer. */
export function readPdfProcessorHealth(socketPath: string, timeoutMs = 5_000) {
  return new Promise<{ revision: string; protocolRevision: string } | null>((resolve) => {
    const outgoing = request({ socketPath, path: PDF_PROCESSOR_HEALTH_PATH, timeout: timeoutMs }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          resolve(response.statusCode === 200 && typeof value.revision === "string"
            && typeof value.protocolRevision === "string"
            ? { revision: value.revision, protocolRevision: value.protocolRevision }
            : null);
        } catch {
          resolve(null);
        }
      });
      response.on("error", () => resolve(null));
    });
    outgoing.on("timeout", () => outgoing.destroy());
    outgoing.on("error", () => resolve(null));
    outgoing.on("close", () => resolve(null));
    outgoing.end();
  });
}
