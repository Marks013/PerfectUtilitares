import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import {
  enforceSharedRateLimit,
  jsonError,
  methodNotAllowed,
  requireSameOrigin,
} from "@/lib/api/security";
import { resourceCapacityErrorResponse } from "@/lib/api/resource-capacity";
import { getPdfOwnerContext, pdfJobAccessWhere, refreshPdfGuestAccess } from "@/lib/pdf/access";
import {
  PdfPublicCapacityError,
  reservePdfJobForQueue,
} from "@/lib/pdf/capacity";
import { readPdfWorkerCompatibility } from "@/lib/pdf/compression-worker-revision";
import {
  isPdfOfficeExport,
  MAX_PDF_OFFICE_EXPORT_FILES,
  PDF_OFFICE_BATCH_LIMIT_MESSAGE,
} from "@/lib/pdf/constants";
import { createPdfQueuePublisher, PdfQueueUnavailableError } from "@/lib/pdf/queue";
import {
  jpgToPdfOptionsSchema,
  pdfCompressionOptionsSchema,
  pdfManifestSchema,
} from "@/lib/pdf/schema";
import { serializePdfJob } from "@/lib/pdf/serialization";
import { prisma } from "@/lib/prisma";
import { recordUserUsage } from "@/lib/usage/record";

export const runtime = "nodejs";
// PERFECT_PDF_FULL32_V2_2

type RouteContext = {
  params: Promise<{ id: string }>;
};

const MANIFEST_OPERATIONS = new Set([
  "MERGE",
  "SPLIT",
  "ROTATE",
  "DELETE_PAGES",
  "EXTRACT_PAGES",
  "CROP",
  "ORGANIZE",
  "EDIT",
  "ANNOTATE",
  "PDF_TO_JPG",
]);

function readManifest(options: unknown) {
  if (!options || typeof options !== "object" || !("manifest" in options)) {
    return null;
  }

  const parsed = pdfManifestSchema.safeParse(
    (options as { manifest: unknown }).manifest,
  );
  return parsed.success ? parsed.data : null;
}

async function currentJobResponse(jobId: string, owner: Awaited<ReturnType<typeof getPdfOwnerContext>>, status = 202) {
  const current = await prisma.pdfJob.findUnique({
    where: { id: jobId },
    include: { artifacts: { orderBy: { createdAt: "asc" } } },
  });
  if (!current) return jsonError(404, "PDF_JOB_NOT_FOUND", "Trabalho PDF não encontrado.");
  if (current.status === "QUEUED" || current.status === "RUNNING") {
    await refreshPdfGuestAccess(owner, "QUEUED");
  }
  return NextResponse.json({ job: serializePdfJob(current) }, { status });
}

export async function POST(request: Request, context: RouteContext) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;

  const owner = await getPdfOwnerContext();
  const rateLimitError = await enforceSharedRateLimit(request, {
    limit: 10,
    windowMs: 60_000,
    keyPrefix: "pdf-job-queue",
    dailyLimit: 15,
    authenticated: Boolean(owner.session),
  });
  if (rateLimitError) return rateLimitError;

  const { id } = await context.params;
  const job = await prisma.pdfJob.findFirst({
    where: { id, ...pdfJobAccessWhere(owner) },
    include: {
      artifacts: {
        where: { kind: "INPUT" },
        select: { id: true, mimeType: true },
      },
    },
  });

  if (!job) {
    return jsonError(404, "PDF_JOB_NOT_FOUND", "Trabalho PDF não encontrado.");
  }

  if (["QUEUED", "RUNNING", "SUCCEEDED"].includes(job.status)) {
    return currentJobResponse(job.id, owner, job.status === "SUCCEEDED" ? 200 : 202);
  }

  if (job.status !== "DRAFT") {
    return jsonError(
      409,
      "PDF_JOB_ALREADY_QUEUED",
      "Este trabalho já foi enviado para processamento.",
    );
  }

  if (!job.artifacts.length) {
    return jsonError(
      400,
      "PDF_INPUT_REQUIRED",
      "Adicione ao menos um arquivo.",
    );
  }

  if (isPdfOfficeExport(job.operation) && job.artifacts.length > MAX_PDF_OFFICE_EXPORT_FILES) {
    return jsonError(409, "PDF_OFFICE_BATCH_LIMIT", PDF_OFFICE_BATCH_LIMIT_MESSAGE);
  }

  const expectedMimeType =
    job.operation === "JPG_TO_PDF"
      ? "image/"
      : job.operation === "WORD_TO_PDF"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : job.operation === "EXCEL_TO_PDF"
          ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : "application/pdf";
  const invalidInputType = job.artifacts.some((artifact) =>
    expectedMimeType.endsWith("/")
      ? !artifact.mimeType.startsWith(expectedMimeType)
      : artifact.mimeType !== expectedMimeType,
  );
  if (invalidInputType) {
    return jsonError(
      400,
      "PDF_INPUT_TYPE_INVALID",
      "Um dos arquivos não corresponde ao formato esperado.",
    );
  }

  const manifest = readManifest(job.options);
  if (MANIFEST_OPERATIONS.has(job.operation) && !manifest) {
    return jsonError(
      400,
      "PDF_MANIFEST_REQUIRED",
      "Aguarde a organização das páginas ser salva antes de finalizar.",
    );
  }

  if (
    job.operation === "JPG_TO_PDF" &&
    !jpgToPdfOptionsSchema.safeParse(job.options ?? {}).success
  ) {
    return jsonError(
      400,
      "JPG_TO_PDF_OPTIONS_INVALID",
      "Revise as opções selecionadas para criar o PDF.",
    );
  }

  if (job.operation === "COMPRESS") {
    const options = pdfCompressionOptionsSchema.safeParse(job.options ?? {});
    if (!options.success) {
      return jsonError(
        400,
        "PDF_COMPRESSION_OPTIONS_INVALID",
        "Revise as opções selecionadas para compactação.",
      );
    }
    const worker = await readPdfWorkerCompatibility();
    if (!worker.ok) {
      return jsonError(503, worker.code, worker.message);
    }
    if (
      options.data.sourceRevision &&
      options.data.sourceRevision !== worker.expectedRevision
    ) {
      return jsonError(
        409,
        "PDF_JOB_REVISION_OUTDATED",
        "O serviço foi atualizado desde a criação deste trabalho. Inicie uma nova compactação com os arquivos originais.",
      );
    }
  }

  let claimed = false;
  try {
    const publish = await createPdfQueuePublisher(job.id, {
      key: job.principalKey,
      tier: owner.session ? "authenticated" : "public",
    });
    claimed = await reservePdfJobForQueue({
      isAuthenticated: Boolean(owner.session),
      jobId: job.id,
      principalKey: job.principalKey,
    }, publish);
  } catch (error) {
    if (error instanceof PdfQueueUnavailableError) {
      Sentry.captureException(error, { tags: { pdfJobId: job.id } });
      return jsonError(
        503,
        "PDF_QUEUE_UNAVAILABLE",
        "O processamento está temporariamente indisponível. Seus arquivos foram mantidos; tente novamente.",
      );
    }
    if (error instanceof PdfPublicCapacityError) {
      return jsonError(429, error.code, error.message, {
        action: { href: "/login", label: "Entrar na conta" },
      });
    }
    const response = resourceCapacityErrorResponse(error);
    if (response) return response;
    throw error;
  }

  if (!claimed) {
    const current = await prisma.pdfJob.findUnique({
      where: { id: job.id },
      select: { status: true },
    });
    if (
      current &&
      ["QUEUED", "RUNNING", "SUCCEEDED"].includes(current.status)
    ) {
      return currentJobResponse(
        job.id,
        owner,
        current.status === "SUCCEEDED" ? 200 : 202,
      );
    }
    return jsonError(
      409,
      "PDF_JOB_ALREADY_QUEUED",
      "Este trabalho já foi enviado para processamento.",
    );
  }

  const sideEffects = await Promise.allSettled([
    prisma.auditLog.create({
      data: {
        action: "PDF_JOB_QUEUED",
        entity: "PdfJob",
        entityId: job.id,
        metadata: {
          operation: job.operation,
          pages: manifest?.pages.length ?? 0,
        },
        userId: owner.session?.user.id ?? null,
      },
    }),
    recordUserUsage({
      userId: owner.session?.user.id,
      module: "PDF",
      operation: job.operation,
      inputBytes: job.inputBytes,
    }),
  ]);
  sideEffects.forEach((result, index) => {
    if (result.status !== "rejected") return;
    Sentry.captureException(result.reason, {
      tags: {
        pdfJobId: job.id,
        pdfQueueSideEffect: index === 0 ? "audit" : "usage",
      },
    });
  });

  const queuedJob = await prisma.pdfJob.findUniqueOrThrow({
    where: { id: job.id },
    include: { artifacts: { orderBy: { createdAt: "asc" } } },
  });

  await refreshPdfGuestAccess(owner, "QUEUED");
  return NextResponse.json(
    { job: serializePdfJob(queuedJob) },
    { status: 202 },
  );
}

export function GET() {
  return methodNotAllowed(["POST"]);
}

export function DELETE() {
  return methodNotAllowed(["POST"]);
}
