import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import {
  enforceSharedRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { db } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { getPdfOwnerContext, pdfJobAccessWhere, refreshPdfGuestAccess } from "@/lib/pdf/access";
import { acquirePdfJobLock } from "@/lib/pdf/capacity";
import { getPdfJobExpiry } from "@/lib/pdf/constants";
import { pdfJobUpdateSchema } from "@/lib/pdf/schema";
import { serializePdfJob } from "@/lib/pdf/serialization";
import { removePdfJobFiles } from "@/lib/pdf/storage";
import { zodIssueDetails } from "@/lib/users/schema";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{ id: string }>;
};

function validJobId(id: string) {
  return id.length >= 8 && id.length <= 64;
}

export async function GET(request: Request, context: RouteContext) {
  const owner = await getPdfOwnerContext();
  const rateLimitError = await enforceSharedRateLimit(request, {
    limit: 120,
    windowMs: 60_000,
    keyPrefix: "pdf-job-status",
    authenticated: Boolean(owner.session),
  });
  if (rateLimitError) return rateLimitError;

  const { id } = await context.params;
  if (!validJobId(id)) {
    return jsonError(400, "INVALID_JOB_ID", "Trabalho PDF inválido.");
  }

  const job = await db.orm.public.PdfJob.where({ id })
    .where(pdfJobAccessWhere(owner))
    .include("artifacts", artifacts => artifacts.orderBy(artifact => artifact.createdAt.asc()))
    .first();

  if (!job) {
    return jsonError(404, "PDF_JOB_NOT_FOUND", "Trabalho PDF não encontrado.");
  }

  return NextResponse.json({ job: serializePdfJob(job) });
}

export async function DELETE(request: Request, context: RouteContext) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;

  const owner = await getPdfOwnerContext();
  const rateLimitError = await enforceSharedRateLimit(request, {
    limit: 20,
    windowMs: 60_000,
    keyPrefix: "pdf-job-delete",
    authenticated: Boolean(owner.session),
  });
  if (rateLimitError) return rateLimitError;

  const { id } = await context.params;
  if (!validJobId(id)) {
    return jsonError(400, "INVALID_JOB_ID", "Trabalho PDF inválido.");
  }

  // Expiration blocks use/download, not the owner's retry of physical cleanup.
  const cleanupAccess = pdfJobAccessWhere(owner, { allowExpiredCleanup: true });

  const claim = await db.transaction(
    async tx => {
      await acquirePdfJobLock(tx, id);
      const job = await tx.orm.public.PdfJob.where({ id }).where(cleanupAccess).select("id", "status").first();

      if (!job) {
        return {
          ok: false as const,
          response: jsonError(404, "PDF_JOB_NOT_FOUND", "Trabalho PDF não encontrado."),
        };
      }
      if (job.status === "RUNNING") {
        return {
          ok: false as const,
          response: jsonError(409, "PDF_JOB_RUNNING", "Aguarde o processamento terminar antes de excluir este trabalho."),
        };
      }

      const now = new Date();
      const expired = await tx.orm.public.PdfJob.where({ id: job.id })
        .where(row => row.status.neq("RUNNING"))
        .where(cleanupAccess)
        .updateAndCount({ completedAt: now, expiresAt: now, status: "EXPIRED" });
      return expired
        ? { jobId: job.id, ok: true as const }
        : {
            ok: false as const,
            response: jsonError(409, "PDF_JOB_RUNNING", "Aguarde o processamento terminar antes de excluir este trabalho."),
          };
    },
    { timeout: 15_000 },
  );
  if (!claim.ok) return claim.response;

  try {
    await removePdfJobFiles(claim.jobId);
  } catch (error) {
    Sentry.captureException(error, {
      tags: { pdfJobDeleteCleanup: true, pdfJobId: claim.jobId },
    });
    return jsonError(503, "PDF_STORAGE_CLEANUP_FAILED", "Não foi possível remover os arquivos agora. Tente novamente em instantes.");
  }

  await db.orm.public.PdfJob.where({ id: claim.jobId, status: "EXPIRED" }).deleteAndCount();

  return new NextResponse(null, { status: 204 });
}

export async function PATCH(request: Request, context: RouteContext) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;

  const contentTypeError = requireContentType(request, ["application/json"]);
  if (contentTypeError) return contentTypeError;

  const lengthError = requireMaxContentLength(request, 2 * 1024 * 1024);
  if (lengthError) return lengthError;

  const owner = await getPdfOwnerContext();
  const rateLimitError = await enforceSharedRateLimit(request, {
    limit: 60,
    windowMs: 60_000,
    keyPrefix: "pdf-job-update",
    authenticated: Boolean(owner.session),
  });
  if (rateLimitError) return rateLimitError;

  const { id } = await context.params;
  if (!validJobId(id)) {
    return jsonError(400, "INVALID_JOB_ID", "Trabalho PDF inválido.");
  }

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const parsed = pdfJobUpdateSchema.safeParse(body.data);
  if (!parsed.success) {
    return jsonError(400, "INVALID_PDF_MANIFEST", "Não foi possível salvar a organização das páginas.", zodIssueDetails(parsed.error));
  }

  const response = await db.transaction(
    async tx => {
      await acquirePdfJobLock(tx, id);
      const currentJob = await tx.orm.public.PdfJob.where({ id })
        .where(pdfJobAccessWhere(owner))
        .select("id", "status")
        .include("artifacts", artifacts => artifacts.where({ kind: "INPUT" }).select("id"))
        .first();

      if (!currentJob) {
        return jsonError(404, "PDF_JOB_NOT_FOUND", "Trabalho PDF não encontrado.");
      }
      if (currentJob.status !== "DRAFT") {
        return jsonError(409, "PDF_JOB_LOCKED", "Este trabalho já foi enviado para processamento.");
      }

      const artifactIds = new Set(currentJob.artifacts.map(artifact => artifact.id));
      const referencesUnknownArtifact = parsed.data.manifest.pages.some(page => !artifactIds.has(page.artifactId));
      if (referencesUnknownArtifact) {
        return jsonError(400, "INVALID_PDF_PAGE_SOURCE", "Uma das páginas não pertence aos arquivos deste trabalho.");
      }

      const pageIds = new Set(parsed.data.manifest.pages.map(page => page.id));
      const referencesUnknownPage = parsed.data.annotations.some(annotation => !pageIds.has(annotation.pageId));
      if (referencesUnknownPage) {
        return jsonError(400, "INVALID_PDF_ANNOTATION_PAGE", "Uma das marcações pertence a uma página que não está mais no documento.");
      }

      const job = requireRecord(
        await tx.orm.public.PdfJob.where({ id: currentJob.id })
          .include("artifacts", artifacts => artifacts.orderBy(artifact => artifact.createdAt.asc()))
          .updateFirst({
            // The draft lasts while the person keeps editing it.
            expiresAt: getPdfJobExpiry(),
            options: parsed.data,
          }),
      );
      return NextResponse.json({ job: serializePdfJob(job) });
    },
    { timeout: 15_000 },
  );
  if (response.ok) await refreshPdfGuestAccess(owner, "DRAFT");
  return response;
}

export function POST() {
  return methodNotAllowed(["GET", "PATCH", "DELETE"]);
}
