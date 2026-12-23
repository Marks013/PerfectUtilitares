import { Readable } from "node:stream";
import { enforceSharedRateLimit, jsonError, methodNotAllowed } from "@/lib/api/security";
import { and, db } from "@/lib/db";
import { getPdfOwnerContext, pdfJobAccessWhere } from "@/lib/pdf/access";
import { createAttachmentHeader } from "@/lib/pdf/downloads";
import { openPdfStorageDownload } from "@/lib/pdf/storage";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{ artifactId: string; id: string }>;
};

export async function GET(request: Request, context: RouteContext) {
  const owner = await getPdfOwnerContext();
  const rateLimitError = await enforceSharedRateLimit(request, {
    limit: 60,
    windowMs: 60_000,
    keyPrefix: "pdf-output-download",
    authenticated: Boolean(owner.session),
  });
  if (rateLimitError) return rateLimitError;

  const { artifactId, id } = await context.params;
  const access = pdfJobAccessWhere(owner);
  const artifact = await db.orm.public.PdfArtifact.where({ id: artifactId, kind: "OUTPUT" })
    .where(row => row.job.some(job => and(job.id.eq(id), access(job))))
    .first();

  if (!artifact) {
    return jsonError(404, "PDF_OUTPUT_NOT_FOUND", "O arquivo solicitado não está disponível.");
  }

  const download = await openPdfStorageDownload(artifact.storageKey).catch(() => null);
  if (!download) {
    return jsonError(410, "PDF_OUTPUT_EXPIRED", "Este arquivo não está mais disponível para download.");
  }

  const stream = download.handle.createReadStream();
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": createAttachmentHeader(artifact.originalName),
      "Content-Length": String(download.stats.size),
      "Content-Type": artifact.mimeType,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function POST() {
  return methodNotAllowed(["GET"]);
}

export function DELETE() {
  return methodNotAllowed(["GET"]);
}
