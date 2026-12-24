// HTTP server of the pdf-processor container. It listens only on a private Unix
// socket and only runs file operations: no database, no queue, no e-mail.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { runWithPdfAbortSignal } from "./execution-abort";
import { runPdfOperation } from "./operation-runner";
import {
  PDF_PROCESSOR_HEALTH_PATH,
  PDF_PROCESSOR_MAX_REQUEST_BYTES,
  PDF_PROCESSOR_PATH,
  processorRequestSchema,
  type PdfProcessorEvent,
  type PdfProcessorRequest,
} from "./processor-protocol";

type ProcessorOptions = {
  health: () => { revision: string; protocolRevision: string };
  onFailure?: (code: string, jobId: string) => void;
  run?: typeof runPdfOperation;
  maxActive?: number;
};

async function readRequest(incoming: IncomingMessage): Promise<PdfProcessorRequest> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += (chunk as Buffer).length;
    if (size > PDF_PROCESSOR_MAX_REQUEST_BYTES) throw new Error("PDF_PROCESSOR_REQUEST_TOO_LARGE");
    chunks.push(chunk as Buffer);
  }
  return processorRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

function send(response: ServerResponse, event: PdfProcessorEvent) {
  if (!response.writableEnded && !response.destroyed) response.write(`${JSON.stringify(event)}\n`);
}

function describeFailure(error: unknown) {
  const code = error instanceof Error && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : undefined;
  return {
    name: error instanceof Error ? error.name.slice(0, 128) : "Error",
    ...(code ? { code } : {}),
    message: (error instanceof Error ? error.message : "Falha no processamento.").slice(0, 2_000),
  };
}

export function createPdfProcessorServer({ health, onFailure, run = runPdfOperation, maxActive = 8 }: ProcessorOptions) {
  let active = 0;

  async function handle(incoming: IncomingMessage, response: ServerResponse) {
    if (incoming.method === "GET" && incoming.url === PDF_PROCESSOR_HEALTH_PATH) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(health()));
      return;
    }
    if (incoming.method !== "POST" || incoming.url !== PDF_PROCESSOR_PATH) {
      response.writeHead(404).end();
      return;
    }
    if (active >= maxActive) {
      response.writeHead(503).end();
      return;
    }

    active += 1;
    const controller = new AbortController();
    // The worker closes the connection to cancel a job.
    response.once("close", () => {
      if (!response.writableFinished) controller.abort(new Error("PDF_PROCESSING_INTERRUPTED"));
    });
    try {
      const request = await readRequest(incoming).catch(() => null);
      if (!request) {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.flushHeaders();
      try {
        const result = await runWithPdfAbortSignal(controller.signal, () =>
          run(
            { id: request.jobId, operation: request.operation, options: request.options },
            request.inputs.map(input => ({ ...input, sizeBytes: BigInt(input.sizeBytes) })),
            {
              signal: controller.signal,
              onProgress: async value => {
                send(response, { type: "progress", value: Math.max(0, Math.min(100, value)) });
              },
            },
          ),
        );
        send(response, {
          type: "done",
          result: {
            failedInputs: result.failedInputs,
            outputs: result.outputs.map(output => ({ ...output, sizeBytes: output.sizeBytes.toString() })),
          },
        });
      } catch (error) {
        const failure = describeFailure(error);
        onFailure?.(failure.code ?? "PDF_PROCESSING_FAILED", request.jobId);
        send(response, { type: "failed", error: failure });
      }
      response.end();
    } finally {
      active -= 1;
    }
  }

  return createServer((incoming, response) => {
    handle(incoming, response).catch(() => response.destroy());
  });
}

/** Stops accepting jobs and lets the running ones finish, up to the grace period. */
export function drainPdfProcessorServer(server: Server, graceMs: number) {
  return new Promise<void>(resolve => {
    const force = setTimeout(() => server.closeAllConnections(), graceMs);
    server.close(() => {
      clearTimeout(force);
      resolve();
    });
    server.closeIdleConnections();
  });
}
