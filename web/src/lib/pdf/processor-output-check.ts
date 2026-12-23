// The processor opens hostile files. Before anything it reports reaches the
// database, confirm that each file belongs to this job and is what it claims.
import { createHash } from "node:crypto";
import type { PdfOperationInput, PdfOperationJob, PdfOperationResult } from "./operation-runner";
import { PdfProcessingError } from "./processor-support";
import { openPdfStorageDownload } from "./storage";

const OUTPUT_TYPES = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
} as const;

function expectedExtension(operation: string): keyof typeof OUTPUT_TYPES {
  if (operation === "PDF_TO_JPG") return "jpg";
  if (operation === "PDF_TO_WORD") return "docx";
  if (operation === "PDF_TO_EXCEL") return "xlsx";
  return "pdf";
}

function invalid(): never {
  throw new PdfProcessingError("PDF_OUTPUT_INVALID", "O processamento não gerou um resultado válido.");
}

async function assertStoredFile(storageKey: string, sizeBytes: bigint, sha256: string) {
  const { handle, stats } = await openPdfStorageDownload(storageKey).catch(invalid);
  try {
    if (BigInt(stats.size) !== sizeBytes) invalid();
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    if (hash.digest("hex") !== sha256) invalid();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Keys that are safe to delete: files inside this job's own output folder. */
export function ownOutputKeys(jobId: string, result: PdfOperationResult) {
  const pattern = /^[0-9a-f-]{36}\.(?:pdf|jpg|docx|xlsx)$/;
  const prefix = `${jobId}/output/`;
  return result.outputs
    .map((output) => output.storageKey)
    .filter((key) => key.startsWith(prefix) && pattern.test(key.slice(prefix.length)));
}

export async function checkPdfProcessorResult(
  job: PdfOperationJob,
  inputs: readonly PdfOperationInput[],
  result: PdfOperationResult,
): Promise<PdfOperationResult> {
  const extension = expectedExtension(job.operation);
  const inputsById = new Map(inputs.map((input) => [input.id, input]));
  const seen = new Set<string>();
  if (!result.outputs.length) invalid();
  if (result.failedInputs && (job.operation !== "COMPRESS" || result.failedInputs >= inputs.length)) invalid();

  const outputs = [];
  for (const output of result.outputs) {
    if (seen.has(output.artifactId)
      || output.storageKey !== `${job.id}/output/${output.artifactId}.${extension}`
      || output.mimeType !== OUTPUT_TYPES[extension]
      || output.sizeBytes <= 0n) invalid();
    seen.add(output.artifactId);
    await assertStoredFile(output.storageKey, output.sizeBytes, output.sha256);

    const compression = output.metadata?.compression;
    if (job.operation !== "COMPRESS") {
      outputs.push({ ...output, metadata: undefined });
      continue;
    }
    if (!compression || typeof compression !== "object") invalid();
    const source = inputsById.get((compression as { sourceArtifactId?: string }).sourceArtifactId ?? "");
    if (!source) invalid();
    // Names and sizes of the originals come from the database, not the processor.
    outputs.push({
      ...output,
      metadata: {
        compression: {
          ...compression,
          sourceName: source.originalName,
          sourceSizeBytes: source.sizeBytes.toString(),
        },
      },
    });
  }
  return { outputs, failedInputs: result.failedInputs };
}
