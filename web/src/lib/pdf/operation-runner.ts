// PERFECT_PDF_FULL32_V2_2
// PERFECT_PDF_ADAPTIVE_V4_2
// Opens and converts the files of a job. This module never touches the database
// or e-mail: in production it runs inside the pdf-processor container, which has
// no credentials and no network.
import type { PdfOperation } from "@/generated/prisma/client";
import { applyPdfAnnotations } from "@/lib/pdf/annotations";
import { compressPdfFile } from "@/lib/pdf/compression";
import { mapWithConcurrency } from "@/lib/pdf/compression-concurrency";
import { isPdfOfficeExport, MAX_PDF_OFFICE_EXPORT_FILES, PDF_OFFICE_BATCH_LIMIT_MESSAGE } from "@/lib/pdf/constants";
import { buildPdfFromImages } from "@/lib/pdf/images-to-pdf";
import { convertOfficeToPdf } from "@/lib/pdf/office";
import { convertPdfToOffice } from "@/lib/pdf/office-export";
import { renderPdfPagesToJpeg } from "@/lib/pdf/render";
import { jpgToPdfOptionsSchema, pdfCompressionOptionsSchema, pdfToJpgOptionsSchema } from "@/lib/pdf/schema";
import { removePdfStorageKey, writeBinaryOutput, writeOfficeOutput, writePdfOutput } from "@/lib/pdf/storage";
import { buildStructuralPdf, splitStructuralPdf } from "@/lib/pdf/structural";
import { numberedPageName } from "./numbered-output";
import {
  createOutputName,
  parseAnnotations,
  parseManifest,
  PdfProcessingError,
  requireFirstInput,
  requireStructuralManifest,
  STRUCTURAL_OPERATIONS,
} from "./processor-support";

export type PdfOperationJob = { id: string; operation: PdfOperation; options: unknown };

export type PdfOperationInput = { id: string; originalName: string; storageKey: string; sizeBytes: bigint };

type PdfOperationOutput = {
  artifactId: string;
  mimeType: string;
  originalName: string;
  sha256: string;
  sizeBytes: bigint;
  storageKey: string;
  pageCount?: number;
  metadata?: Record<string, unknown>;
};

export type PdfOperationResult = { outputs: PdfOperationOutput[]; failedInputs: number };

export type PdfOperationHooks = {
  onProgress: (progress: number) => Promise<void>;
  signal?: AbortSignal;
};

type WrittenOutput = { artifactId: string; originalName: string; sha256: string; sizeBytes: bigint; storageKey: string };

export async function runPdfOperation(
  job: PdfOperationJob,
  inputArtifacts: readonly PdfOperationInput[],
  { onProgress, signal }: PdfOperationHooks,
): Promise<PdfOperationResult> {
  const reportProgress = (progress: number) => {
    signal?.throwIfAborted();
    return onProgress(progress);
  };
  const manifest = STRUCTURAL_OPERATIONS.has(job.operation) ? parseManifest(job.options) : null;
  const artifactsById = new Map(inputArtifacts.map((artifact) => [artifact.id, artifact]));
  const writtenStorageKeys: string[] = [];
  const written = <T extends WrittenOutput>(output: T) => {
    writtenStorageKeys.push(output.storageKey);
    return output;
  };
  const finished = (outputs: PdfOperationOutput[], failedInputs = 0) => {
    signal?.throwIfAborted();
    return { outputs, failedInputs };
  };

  try {
    if (job.operation === "COMPRESS") {
      const options = pdfCompressionOptionsSchema.parse(job.options ?? {});
      const configuredConcurrency = Number(process.env.PDF_COMPRESSION_FILE_CONCURRENCY ?? 2);
      const fileConcurrency = Number.isInteger(configuredConcurrency) && configuredConcurrency >= 1 && configuredConcurrency <= 4
        ? configuredConcurrency
        : 2;
      const itemProgress = new Map<string, number>();
      const results = await mapWithConcurrency(
        [...inputArtifacts],
        fileConcurrency,
        async (input) => {
          const baseName = input.originalName.replace(/\.pdf$/i, "");
          let lastPersisted = -10;
          try {
            const output = await compressPdfFile({
              inputStorageKey: input.storageKey,
              jobId: job.id,
              onProgress: async (progress) => {
                itemProgress.set(input.id, progress);
                if (progress < 100 && progress - lastPersisted < 5) return;
                lastPersisted = progress;
                const aggregate = inputArtifacts.reduce(
                  (total, artifact) => total + (itemProgress.get(artifact.id) ?? 0),
                  0,
                ) / inputArtifacts.length;
                await reportProgress(5 + aggregate * 0.85);
              },
              options,
              outputName: `${baseName || "documento"}-comprimido.pdf`,
            });
            itemProgress.set(input.id, 100);
            written(output);
            return { ok: true as const, input, output };
          } catch (error) {
            itemProgress.set(input.id, 100);
            return { ok: false as const, input, error };
          }
        },
      );
      const succeeded = results.filter((result) => result.ok);
      if (!succeeded.length) {
        const originalError = results.find((result) => !result.ok)?.error;
        if (originalError) throw originalError;
        throw new PdfProcessingError("PDF_COMPRESSION_BATCH_FAILED", "Nenhum arquivo do lote pôde ser compactado.");
      }
      return finished(
        succeeded.map(({ input, output }) => ({
          artifactId: output.artifactId,
          mimeType: "application/pdf",
          originalName: output.originalName,
          sha256: output.sha256,
          sizeBytes: output.sizeBytes,
          storageKey: output.storageKey,
          metadata: {
            compression: {
              sourceArtifactId: input.id,
              sourceName: input.originalName,
              sourceSizeBytes: input.sizeBytes.toString(),
              outcome: output.outcome,
              strategy: output.strategy,
              planReason: output.planReason,
              analysis: output.analysis,
              requested: output.requestedOptions,
              applied: output.appliedOptions,
              selectedCandidate: output.selectedCandidate,
              notApplied: output.notApplied,
              preservation: output.preservation,
              textLayerPreserved: output.textLayerPreserved,
            },
          },
        })),
        results.length - succeeded.length,
      );
    }

    if (job.operation === "JPG_TO_PDF") {
      const options = jpgToPdfOptionsSchema.parse(job.options ?? {});
      const outputBytes = await buildPdfFromImages({
        imageMode: options.imageMode,
        inputs: [...inputArtifacts],
        margin: options.margin,
        pageSize: options.pageSize,
        onProgress: reportProgress,
      });
      const firstInput = requireFirstInput(inputArtifacts);
      const output = written(await writePdfOutput(
        job.id,
        `${firstInput.originalName.replace(/\.(?:jpe?g|png|webp)$/i, "") || "imagens"}.pdf`,
        outputBytes,
      ));
      return finished([{ ...output, mimeType: "application/pdf", pageCount: inputArtifacts.length }]);
    }

    if (isPdfOfficeExport(job.operation)) {
      if (inputArtifacts.length > MAX_PDF_OFFICE_EXPORT_FILES) {
        throw new PdfProcessingError("PDF_OFFICE_BATCH_LIMIT", PDF_OFFICE_BATCH_LIMIT_MESSAGE);
      }
      const extension = job.operation === "PDF_TO_WORD" ? "docx" : "xlsx";
      const mimeType = extension === "docx"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
      const outputs: PdfOperationOutput[] = [];
      const deadline = Date.now() + 480_000;
      for (const [index, input] of inputArtifacts.entries()) {
        let imagePages: number[] = [];
        const bytes = await convertPdfToOffice({
          jobId: job.id, storageKey: input.storageKey, extension,
          timeoutMs: deadline - Date.now(),
          onImagePages: (pages) => { imagePages = pages; },
          onProgress: (progress) => reportProgress(5 + ((index + progress / 100) / inputArtifacts.length) * 90),
        });
        const baseName = input.originalName.replace(/\.pdf$/i, "") || "documento";
        const output = written(await writeOfficeOutput(job.id, `${baseName}.${extension}`, extension, bytes));
        outputs.push({
          ...output,
          mimeType,
          ...(imagePages.length ? { metadata: { officeExport: { imagePages } } } : {}),
        });
      }
      return finished(outputs);
    }

    if (job.operation === "WORD_TO_PDF" || job.operation === "EXCEL_TO_PDF") {
      const outputs: PdfOperationOutput[] = [];
      await reportProgress(5);

      for (const [index, input] of inputArtifacts.entries()) {
        const inputProgressStart = 5 + (index / inputArtifacts.length) * 85;
        const inputProgressSpan = 85 / inputArtifacts.length;
        const baseName = input.originalName.replace(/\.(?:pdf|docx|xlsx)$/i, "") || "documento";
        const bytes = await convertOfficeToPdf({
          jobId: job.id,
          onProgress: (progress) =>
            reportProgress(inputProgressStart + (progress / 100) * inputProgressSpan),
          storageKey: input.storageKey,
        });
        const output = written(await writePdfOutput(job.id, `${baseName}.pdf`, bytes));
        outputs.push({ ...output, mimeType: "application/pdf" });
        await reportProgress(inputProgressStart + inputProgressSpan);
      }
      return finished(outputs);
    }

    if (job.operation === "PDF_TO_JPG") {
      const savedOptions = job.options && typeof job.options === "object" && !Array.isArray(job.options)
        ? job.options as Record<string, unknown> : {};
      const options = pdfToJpgOptionsSchema.parse(savedOptions.jpg ?? savedOptions);
      const outputs: PdfOperationOutput[] = [];
      const firstInput = requireFirstInput(inputArtifacts);
      await renderPdfPagesToJpeg({
        dpi: options.dpi,
        inputs: artifactsById,
        manifest: requireStructuralManifest(manifest),
        quality: options.quality,
        onProgress: reportProgress,
        async onOutput(_instruction, bytes, outputIndex) {
          const output = written(await writeBinaryOutput(
            job.id,
            numberedPageName(firstInput.originalName, outputIndex + 1, "jpg"),
            "jpg",
            bytes,
          ));
          outputs[outputIndex] = { ...output, mimeType: "image/jpeg", pageCount: 1 };
        },
      });
      return finished(outputs);
    }

    if (job.operation === "SPLIT") {
      const outputs: PdfOperationOutput[] = [];
      const firstInput = requireFirstInput(inputArtifacts);

      await splitStructuralPdf({
        inputs: artifactsById,
        manifest: requireStructuralManifest(manifest),
        onProgress: reportProgress,
        async onOutput(_instruction, bytes, outputIndex) {
          const output = written(await writePdfOutput(
            job.id,
            numberedPageName(firstInput.originalName, outputIndex + 1, "pdf"),
            bytes,
          ));
          outputs[outputIndex] = { ...output, mimeType: "application/pdf", pageCount: 1 };
        },
      });
      return finished(outputs);
    }

    const structuralBytes = await buildStructuralPdf({
      inputs: artifactsById,
      manifest: requireStructuralManifest(manifest),
      onProgress: reportProgress,
    });
    const outputBytes =
      job.operation === "EDIT" || job.operation === "ANNOTATE"
        ? await applyPdfAnnotations({
            annotations: parseAnnotations(job.options),
            manifest: requireStructuralManifest(manifest),
            pdfBytes: structuralBytes,
          })
        : structuralBytes;
    const firstInput = requireFirstInput(inputArtifacts);
    const output = written(await writePdfOutput(
      job.id,
      createOutputName(firstInput.originalName, job.operation),
      outputBytes,
    ));
    return finished([{
      ...output,
      mimeType: "application/pdf",
      pageCount: requireStructuralManifest(manifest).pages.length,
    }]);
  } catch (error) {
    await Promise.all(
      writtenStorageKeys.map((storageKey) =>
        removePdfStorageKey(storageKey).catch(() => undefined),
      ),
    );
    throw error;
  }
}
