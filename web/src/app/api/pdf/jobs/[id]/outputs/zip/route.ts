import { ZipArchive } from "archiver";
import { PassThrough, Readable } from "node:stream";
import {
  enforceSharedRateLimit,
  jsonError,
  methodNotAllowed,
} from "@/lib/api/security";
import { getPdfOwnerContext, pdfJobAccessWhere } from "@/lib/pdf/access";
import {
  createAttachmentHeader,
  uniqueDownloadName,
} from "@/lib/pdf/downloads";
import { openPdfStorageDownload } from "@/lib/pdf/storage";
import { orderedPageArtifacts } from "@/lib/pdf/numbered-output";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";

// A split/JPG manifest can produce up to 1,000 files. Bound all open ZIP
// descriptors in this route without reducing that existing per-job limit.
const ZIP_DESCRIPTOR_BUDGET = 2_048;
const ZIP_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
let reservedZipDescriptors = 0;

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function GET(request: Request, context: RouteContext) {
  const owner = await getPdfOwnerContext();
  const rateLimitError = await enforceSharedRateLimit(request, {
    limit: 20,
    windowMs: 60_000,
    keyPrefix: "pdf-output-zip",
    authenticated: Boolean(owner.session),
  });
  if (rateLimitError) return rateLimitError;

  const { id } = await context.params;
  const job = await prisma.pdfJob.findFirst({
    where: { id, ...pdfJobAccessWhere(owner) },
    select: {
      id: true,
      operation: true,
      status: true,
      artifacts: {
        where: { kind: "OUTPUT" },
        orderBy: { createdAt: "asc" },
        select: { originalName: true, storageKey: true },
      },
    },
  });

  if (!job) {
    return jsonError(404, "PDF_JOB_NOT_FOUND", "Trabalho PDF não encontrado.");
  }

  if (job.status !== "SUCCEEDED" || !job.artifacts.length) {
    return jsonError(
      409,
      "PDF_OUTPUT_NOT_READY",
      "Os arquivos ainda não estão prontos para download.",
    );
  }

  const count = job.artifacts.length;
  const headers = {
    "Cache-Control": "private, no-store",
    "Content-Disposition": createAttachmentHeader(`documentos-${job.id.slice(-8)}.zip`),
    "Content-Type": "application/zip",
    "X-Content-Type-Options": "nosniff",
    "X-Output-Count": String(count),
  };
  if (reservedZipDescriptors + count > ZIP_DESCRIPTOR_BUDGET) {
    return jsonError(
      503,
      "PDF_ZIP_BUSY",
      "Há downloads de ZIP em andamento. Tente novamente em instantes.",
    );
  }
  reservedZipDescriptors += count;
  const files: Array<Awaited<ReturnType<typeof openPdfStorageDownload>> & { originalName: string }> = [];
  async function releaseFiles() {
    try {
      await Promise.allSettled(files.map(({ handle }) => handle.close()));
    } finally {
      reservedZipDescriptors -= count;
    }
  }
  try {
    for (const artifact of orderedPageArtifacts(job.operation, job.artifacts)) {
      request.signal.throwIfAborted();
      files.push({ ...await openPdfStorageDownload(artifact.storageKey), originalName: artifact.originalName });
    }
    request.signal.throwIfAborted();
  } catch {
    await releaseFiles();
    return jsonError(
      410,
      "PDF_OUTPUT_EXPIRED",
      "Um ou mais arquivos não estão mais disponíveis para download.",
    );
  }

  const output = new PassThrough();
  const archive = new ZipArchive({
    // Os PDFs normalmente já contêm streams compactados.
    zlib: { level: 1 },
  });
  const usedNames = new Set<string>();

  const fail = (error: Error) => output.destroy(error);
  const timeout = setTimeout(() => fail(new Error("Tempo limite para download do ZIP.")), ZIP_DOWNLOAD_TIMEOUT_MS);
  timeout.unref();
  const abort = () => output.destroy();
  request.signal.addEventListener("abort", abort, { once: true });
  archive.on("error", fail);
  archive.on("warning", fail);
  let source: Readable | undefined;
  output.once("close", () => {
    clearTimeout(timeout);
    request.signal.removeEventListener("abort", abort);
    if (!output.readableEnded) archive.abort();
    source?.destroy();
    void releaseFiles();
  });
  archive.pipe(output);

  const webStream = Readable.toWeb(output) as ReadableStream<Uint8Array>;
  let index = 0;
  function appendNext() {
    if (output.destroyed) return;
    const file = files[index++];
    if (!file) {
      void archive.finalize().catch(fail);
      return;
    }
    try {
      source = file.handle.createReadStream();
      source.once("error", fail);
      archive.append(source, {
        name: uniqueDownloadName(file.originalName, usedNames),
        date: file.stats.mtime,
        mode: file.stats.mode,
      });
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Falha ao ler arquivo do ZIP."));
    }
  }
  archive.on("entry", appendNext);
  appendNext();

  return new Response(webStream, { headers });
}

export function POST() {
  return methodNotAllowed(["GET"]);
}

export function DELETE() {
  return methodNotAllowed(["GET"]);
}
