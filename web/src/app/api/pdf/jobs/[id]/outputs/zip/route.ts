import { Readable } from "node:stream";
import { enforceSharedRateLimit, jsonError, methodNotAllowed } from "@/lib/api/security";
import { db } from "@/lib/db";
import { getPdfOwnerContext, pdfJobAccessWhere } from "@/lib/pdf/access";
import { createAttachmentHeader, uniqueDownloadName } from "@/lib/pdf/downloads";
import { openPdfStorageDownload } from "@/lib/pdf/storage";
import { orderedPageArtifacts } from "@/lib/pdf/numbered-output";
import { createZipStream } from "@/lib/pdf/zip-stream";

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
  const job = await db.orm.public.PdfJob.where({ id })
    .where(pdfJobAccessWhere(owner))
    .select("id", "operation", "status")
    .include("artifacts", artifacts =>
      artifacts
        .where({ kind: "OUTPUT" })
        .orderBy(artifact => artifact.createdAt.asc())
        .select("originalName", "storageKey"),
    )
    .first();

  if (!job) {
    return jsonError(404, "PDF_JOB_NOT_FOUND", "Trabalho PDF não encontrado.");
  }

  if (job.status !== "SUCCEEDED" || !job.artifacts.length) {
    return jsonError(409, "PDF_OUTPUT_NOT_READY", "Os arquivos ainda não estão prontos para download.");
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
    return jsonError(503, "PDF_ZIP_BUSY", "Há downloads de ZIP em andamento. Tente novamente em instantes.");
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
      files.push({ ...(await openPdfStorageDownload(artifact.storageKey)), originalName: artifact.originalName });
    }
    request.signal.throwIfAborted();
  } catch {
    await releaseFiles();
    return jsonError(410, "PDF_OUTPUT_EXPIRED", "Um ou mais arquivos não estão mais disponíveis para download.");
  }

  const usedNames = new Set<string>();
  const output = createZipStream(
    files.map(file => ({
      name: uniqueDownloadName(file.originalName, usedNames),
      open: () => file.handle.createReadStream(),
      mtime: file.stats.mtime,
      mode: file.stats.mode,
    })),
  );

  const timeout = setTimeout(() => output.destroy(new Error("Tempo limite para download do ZIP.")), ZIP_DOWNLOAD_TIMEOUT_MS);
  timeout.unref();
  const abort = () => output.destroy();
  request.signal.addEventListener("abort", abort, { once: true });
  output.once("close", () => {
    clearTimeout(timeout);
    request.signal.removeEventListener("abort", abort);
    void releaseFiles();
  });

  const webStream = Readable.toWeb(output) as ReadableStream<Uint8Array>;

  return new Response(webStream, { headers });
}

export function POST() {
  return methodNotAllowed(["GET"]);
}

export function DELETE() {
  return methodNotAllowed(["GET"]);
}
