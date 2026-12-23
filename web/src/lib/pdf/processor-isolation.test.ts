// The real protocol between pdf-worker and pdf-processor: a Unix socket server,
// the client, the real PDF operation and the validation of what comes back.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  createMany: vi.fn(),
  deleteMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: prismaMocks.transaction,
    pdfArtifact: {
      create: prismaMocks.create,
      createMany: prismaMocks.createMany,
      deleteMany: prismaMocks.deleteMany,
    },
    pdfJob: {
      findUnique: prismaMocks.findUnique,
      update: prismaMocks.update,
      updateMany: prismaMocks.updateMany,
    },
  },
}));
vi.mock("@/lib/system/resource-capacity", () => ({ assertResourceCapacity: vi.fn() }));

import type { PdfOperationResult } from "./operation-runner";
import { processPdfJob } from "./processor";
import { readPdfProcessorHealth, runPdfOperationRemotely } from "./processor-client";
import { checkPdfProcessorResult } from "./processor-output-check";
import { createPdfProcessorServer, drainPdfProcessorServer } from "./processor-server";

const jobId = "job-isolated";
let directory: string;
let socket: string;
let server: Server | undefined;

async function listen(options: Partial<Parameters<typeof createPdfProcessorServer>[0]> = {}) {
  server = createPdfProcessorServer({
    health: () => ({ revision: "rev-1", protocolRevision: "protocol-1" }),
    ...options,
  });
  await new Promise<void>(resolve => server?.listen(socket, resolve));
}

async function storePdf(key: string, pages = 1) {
  const document = await PDFDocument.create();
  for (let page = 0; page < pages; page += 1) document.addPage([200, 200]);
  const contents = await document.save();
  const target = path.join(directory, "storage", key);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
  return contents;
}

const input = { id: "input-isolated-1", originalName: "arquivo.pdf", storageKey: `${jobId}/input/a.pdf`, sizeBytes: 100n };
const rotate = {
  id: jobId,
  operation: "ROTATE" as const,
  options: { manifest: { version: 1, pages: [{ id: "page-1", artifactId: "input-isolated-1", sourcePage: 1, rotation: 90 }] } },
};
const hooks = { onProgress: async () => undefined };

async function stored(key: string, contents = "resultado"): Promise<PdfOperationResult> {
  const artifactId = path.basename(key).split(".")[0] ?? "";
  await mkdir(path.dirname(path.join(directory, "storage", key)), { recursive: true });
  await writeFile(path.join(directory, "storage", key), contents);
  return {
    failedInputs: 0,
    outputs: [
      {
        artifactId,
        mimeType: "application/pdf",
        originalName: "arquivo-girado.pdf",
        sha256: createHash("sha256").update(contents).digest("hex"),
        sizeBytes: BigInt(Buffer.byteLength(contents)),
        storageKey: key,
      },
    ],
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  directory = await mkdtemp(path.join(tmpdir(), "perfect-pdf-isolation-"));
  socket = path.join(directory, "processor.sock");
  vi.stubEnv("PDF_STORAGE_DIR", path.join(directory, "storage"));
  prismaMocks.updateMany.mockResolvedValue({ count: 1 });
  prismaMocks.transaction.mockResolvedValue([]);
});

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  vi.unstubAllEnvs();
  await rm(directory, { force: true, recursive: true });
});

describe("isolated PDF processor", () => {
  it("processes a job in the processor and records the verified result", async () => {
    await storePdf(input.storageKey);
    await listen();
    vi.stubEnv("PDF_PROCESSOR_SOCKET", socket);
    const startedAt = new Date();
    prismaMocks.findUnique.mockResolvedValueOnce({
      ...rotate,
      status: "RUNNING",
      inputBytes: 100n,
      artifacts: [{ ...input, kind: "INPUT" }],
    });

    await processPdfJob({ id: jobId, startedAt, recoveryAttempt: 0 });

    const created = prismaMocks.create.mock.calls[0]?.[0].data;
    expect(created).toMatchObject({ jobId, kind: "OUTPUT", mimeType: "application/pdf", pageCount: 1 });
    expect(created.storageKey).toBe(`${jobId}/output/${created.id}.pdf`);
    const output = await readFile(path.join(directory, "storage", created.storageKey));
    expect(created.sha256).toBe(createHash("sha256").update(output).digest("hex"));
    expect((await PDFDocument.load(output)).getPage(0).getRotation().angle).toBe(90);
    expect(prismaMocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SUCCEEDED", outputBytes: BigInt(output.length) }),
      }),
    );
  });

  it("keeps the error code and name the processor reported", async () => {
    const onFailure = vi.fn();
    await listen({
      onFailure,
      run: async () => {
        throw Object.assign(new Error("disco cheio"), { name: "Error", code: "ENOSPC" });
      },
    });

    await expect(runPdfOperationRemotely(socket, rotate, [input], hooks)).rejects.toMatchObject({ code: "ENOSPC", name: "Error" });
    expect(onFailure).toHaveBeenCalledWith("ENOSPC", jobId);
  });

  it("fails only the job when recording progress fails while the processor is still running", async () => {
    await listen({
      run: async (_job, _inputs, { onProgress }) => {
        await onProgress(10);
        return new Promise<never>(() => undefined);
      },
    });
    const failure = new Error("banco indisponível");

    await expect(
      runPdfOperationRemotely(socket, rotate, [input], {
        onProgress: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    // An unhandled stream error would surface on the next turns and stop the worker.
    await new Promise(resolve => setTimeout(resolve, 50));
  });

  it("waits for a processor that is still starting", async () => {
    const result = await stored(`${jobId}/output/${randomUUID()}.pdf`);
    const pending = runPdfOperationRemotely(socket, rotate, [input], hooks, { connectWaitMs: 5_000 });
    setTimeout(() => void listen({ run: async () => result }), 100);

    await expect(pending).resolves.toEqual(result);
  });

  it("lets the running job finish while the processor shuts down", async () => {
    const result = await stored(`${jobId}/output/${randomUUID()}.pdf`);
    let started: () => void = () => undefined;
    const running = new Promise<void>(resolve => {
      started = resolve;
    });
    await listen({
      run: async () => {
        started();
        await new Promise(resolve => setTimeout(resolve, 100));
        return result;
      },
    });
    const pending = runPdfOperationRemotely(socket, rotate, [input], hooks);
    await running;
    const active = server as Server;
    server = undefined;
    const closed = drainPdfProcessorServer(active, 5_000);

    await expect(pending).resolves.toEqual(result);
    await closed;
  });

  it("reports a missing processor as temporarily unavailable", async () => {
    await expect(runPdfOperationRemotely(socket, rotate, [input], hooks, { connectWaitMs: 0 })).rejects.toMatchObject({ code: "PDF_PROCESSOR_UNAVAILABLE" });
    await expect(readPdfProcessorHealth(socket)).resolves.toBeNull();
  });

  it("cancels the operation inside the processor when the worker gives up", async () => {
    let cancelled: () => void = () => undefined;
    const stopped = new Promise<void>(resolve => {
      cancelled = resolve;
    });
    const controller = new AbortController();
    await listen({
      run: async (_job, _inputs, { onProgress, signal }) => {
        signal?.addEventListener("abort", () => cancelled(), { once: true });
        await onProgress(10);
        return new Promise<never>(() => undefined);
      },
    });
    const reason = new Error("PDF_JOB_DELETED");

    await expect(
      runPdfOperationRemotely(socket, rotate, [input], {
        signal: controller.signal,
        onProgress: async () => controller.abort(reason),
      }),
    ).rejects.toBe(reason);
    await stopped;
  });

  it("answers the health check with its revisions", async () => {
    await listen();
    await expect(readPdfProcessorHealth(socket)).resolves.toEqual({ revision: "rev-1", protocolRevision: "protocol-1" });
  });

  it.each([
    [
      "a file of another job",
      async (result: PdfOperationResult) => {
        const other = await stored(`job-other/output/${randomUUID()}.pdf`);
        return { ...result, outputs: other.outputs };
      },
    ],
    [
      "a different content",
      async (result: PdfOperationResult) => {
        await writeFile(path.join(directory, "storage", result.outputs[0]?.storageKey ?? ""), "trocado!!");
        return result;
      },
    ],
    [
      "another file type",
      async (result: PdfOperationResult) => ({
        ...result,
        outputs: result.outputs.map(output => ({ ...output, mimeType: "text/html" })),
      }),
    ],
    [
      "a link instead of a file",
      async (result: PdfOperationResult) => {
        const file = path.join(directory, "storage", result.outputs[0]?.storageKey ?? "");
        await writeFile(path.join(directory, "secret"), "resultado");
        await rm(file);
        await symlink(path.join(directory, "secret"), file);
        return result;
      },
    ],
    ["a partial failure outside compression", async (result: PdfOperationResult) => ({ ...result, failedInputs: 1 })],
  ])("rejects a result that points to %s", async (_label, tamper) => {
    const result = await stored(`${jobId}/output/${randomUUID()}.pdf`);
    await expect(checkPdfProcessorResult(rotate, [input], await tamper(result))).rejects.toMatchObject({ code: "PDF_OUTPUT_INVALID" });
  });

  it("takes the original name and size of a compressed file from the database", async () => {
    const result = await stored(`${jobId}/output/${randomUUID()}.pdf`);
    const compression = { sourceArtifactId: input.id, sourceName: "outro.pdf", sourceSizeBytes: "1", outcome: "COMPRESSED" };
    const checked = await checkPdfProcessorResult({ id: jobId, operation: "COMPRESS", options: {} }, [input], {
      ...result,
      outputs: result.outputs.map(output => ({ ...output, metadata: { compression } })),
    });

    expect(checked.outputs[0]?.metadata).toEqual({
      compression: { ...compression, sourceName: "arquivo.pdf", sourceSizeBytes: "100" },
    });
  });
});
