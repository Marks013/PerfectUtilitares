import type { ModelFields } from "@/lib/db";
import { publicPdfFailure } from "./public-failure";
import { orderedPageArtifacts } from "./numbered-output";

type JobWithArtifacts = ModelFields["PdfJob"] & { artifacts?: ModelFields["PdfArtifact"][] };

export function serializePdfJob(job: JobWithArtifacts) {
  const isPartial = job.status === "SUCCEEDED" && job.errorCode === "PDF_COMPRESSION_PARTIAL";
  const counts = isPartial ? /^(\d{1,2}) de (\d{1,2}) arquivo/.exec(job.errorMessage ?? "") : null;
  const failure = job.errorCode || job.errorMessage ? publicPdfFailure(job.errorCode, job.id) : null;
  const partialMessage = counts
    ? `${counts[1]} de ${counts[2]} arquivo(s) falharam na compactação. Os demais estão disponíveis para download.`
    : "Alguns arquivos não puderam ser compactados. Os demais estão disponíveis para download.";
  return {
    id: job.id,
    operation: job.operation,
    status: job.status,
    progress: job.progress,
    options: job.options,
    errorCode: isPartial ? "PDF_COMPRESSION_PARTIAL" : (failure?.code ?? null),
    errorMessage: isPartial ? partialMessage : (failure?.message ?? null),
    inputBytes: job.inputBytes.toString(),
    outputBytes: job.outputBytes.toString(),
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    expiresAt: job.expiresAt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    artifacts:
      job.artifacts &&
      orderedPageArtifacts(job.operation, job.artifacts).map(artifact => ({
        id: artifact.id,
        kind: artifact.kind,
        originalName: artifact.originalName,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.sizeBytes.toString(),
        pageCount: artifact.pageCount,
        metadata: artifact.metadata,
        createdAt: artifact.createdAt,
      })),
  };
}
