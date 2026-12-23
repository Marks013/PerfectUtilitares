// PERFECT_PDF_FULL32_V2_2
// PERFECT_PDF_ADAPTIVE_V4_2
// Database side of a PDF job. The files themselves are opened by
// runPdfOperation, which in production lives in the pdf-processor container.
import { getPdfWorkingSetMultiplier } from "@/lib/pdf/capacity";
import { getPdfResultExpiry } from "@/lib/pdf/constants";
import {
  runPdfOperation,
  type PdfOperationInput,
  type PdfOperationJob,
  type PdfOperationResult,
} from "@/lib/pdf/operation-runner";
import { removePdfStorageKey } from "@/lib/pdf/storage";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { assertResourceCapacity } from "@/lib/system/resource-capacity";
import { pdfProcessorSocket, runPdfOperationRemotely } from "./processor-client";
import { checkPdfProcessorResult, ownOutputKeys } from "./processor-output-check";
import {
  NON_STRUCTURAL_OPERATIONS,
  parseManifest,
  PdfProcessingError,
  type PdfExecution,
  STRUCTURAL_OPERATIONS,
} from "./processor-support";

type RunningExecution = PdfExecution & { status: "RUNNING" };

export async function processPdfJob(
  attempt: PdfExecution,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const execution: RunningExecution = { ...attempt, status: "RUNNING" };
  const job = await prisma.pdfJob.findUnique({
    where: execution,
    include: {
      artifacts: {
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (job?.status !== "RUNNING") {
    return;
  }

  const isStructuralOperation = STRUCTURAL_OPERATIONS.has(job.operation);
  if (!isStructuralOperation && !NON_STRUCTURAL_OPERATIONS.has(job.operation)) {
    throw new PdfProcessingError(
      "OPERATION_NOT_READY",
      "Esta ferramenta ainda não possui um processador disponível.",
    );
  }

  const manifest = isStructuralOperation ? parseManifest(job.options) : null;
  const inputArtifacts = job.artifacts.filter(
    (artifact) => artifact.kind === "INPUT",
  );
  const inputIds = new Set(inputArtifacts.map((artifact) => artifact.id));

  if (!inputArtifacts.length) {
    throw new PdfProcessingError(
      "INPUT_REQUIRED",
      "Adicione ao menos um PDF antes de processar.",
    );
  }

  if (manifest?.pages.some((page) => !inputIds.has(page.artifactId))) {
    throw new PdfProcessingError(
      "INVALID_PAGE_SOURCE",
      "Uma página referencia um arquivo que não pertence ao trabalho.",
    );
  }

  await assertResourceCapacity({
    inputBytes: Number(job.inputBytes),
    multiplier: getPdfWorkingSetMultiplier(job.operation),
  });

  signal?.throwIfAborted();

  const priorOutputs = job.artifacts.filter(
    (artifact) => artifact.kind === "OUTPUT",
  );
  if (priorOutputs.length) {
    await prisma.pdfArtifact.deleteMany({
      where: { id: { in: priorOutputs.map((artifact) => artifact.id) } },
    });
    await Promise.all(
      priorOutputs.map((artifact) =>
        removePdfStorageKey(artifact.storageKey).catch(() => undefined),
      ),
    );
  }

  const result = await executePdfOperation(job, inputArtifacts, execution, signal);

  try {
    signal?.throwIfAborted();
    await persistPdfResult(job, inputArtifacts.length, execution, result);
  } catch (error) {
    await removeOutputs(result.outputs.map((output) => output.storageKey));
    throw error;
  }
}

async function removeOutputs(storageKeys: string[]) {
  await Promise.all(
    storageKeys.map((storageKey) => removePdfStorageKey(storageKey).catch(() => undefined)),
  );
}

async function executePdfOperation(
  job: PdfOperationJob,
  inputs: readonly PdfOperationInput[],
  execution: RunningExecution,
  signal?: AbortSignal,
): Promise<PdfOperationResult> {
  const hooks = { onProgress: (progress: number) => updateProgress(execution, progress), signal };
  const socket = pdfProcessorSocket();
  if (!socket) return runPdfOperation(job, inputs, hooks);

  const result = await runPdfOperationRemotely(socket, job, inputs, hooks);
  try {
    return await checkPdfProcessorResult(job, inputs, result);
  } catch (error) {
    await removeOutputs(ownOutputKeys(job.id, result));
    throw error;
  }
}

async function updateProgress(execution: RunningExecution, progress: number) {
  await prisma.pdfJob.updateMany({
    where: execution,
    data: { progress: Math.max(1, Math.min(99, Math.round(progress))) },
  });
}

async function persistPdfResult(
  job: PdfOperationJob,
  inputCount: number,
  execution: RunningExecution,
  { outputs, failedInputs }: PdfOperationResult,
) {
  const data = outputs.map((output) => ({
    id: output.artifactId,
    jobId: job.id,
    kind: "OUTPUT" as const,
    mimeType: output.mimeType,
    originalName: output.originalName,
    pageCount: output.pageCount,
    sha256: output.sha256,
    sizeBytes: output.sizeBytes,
    storageKey: output.storageKey,
    metadata: output.metadata as Prisma.InputJsonValue | undefined,
  }));
  const producesOneFile = job.operation === "JPG_TO_PDF"
    || (STRUCTURAL_OPERATIONS.has(job.operation) && job.operation !== "SPLIT" && job.operation !== "PDF_TO_JPG");
  const [first] = data;

  await prisma.$transaction([
    producesOneFile && first
      ? prisma.pdfArtifact.create({ data: first })
      : prisma.pdfArtifact.createMany({ data }),
    prisma.pdfJob.update({
      where: execution,
      data: {
        expiresAt: getPdfResultExpiry(),
        completedAt: new Date(),
        errorCode: failedInputs ? "PDF_COMPRESSION_PARTIAL" : null,
        errorMessage: failedInputs
          ? `${failedInputs} de ${inputCount} arquivo(s) falharam; os demais foram concluídos e estão disponíveis para download.`
          : null,
        outputBytes: outputs.reduce((total, output) => total + output.sizeBytes, BigInt(0)),
        progress: 100,
        status: "SUCCEEDED",
      },
    }),
  ]);
}
