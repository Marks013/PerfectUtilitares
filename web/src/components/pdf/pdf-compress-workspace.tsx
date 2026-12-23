"use client";
// PERFECT_PDF_FULL32_V2_2
// PERFECT_PDF_REVALIDATION_V1_2

import { useMutation } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { type FileRejection, useDropzone } from "react-dropzone";
import { useForm, useWatch } from "react-hook-form";
import {
  deriveCompressionRecommendation,
  type CompressionColorMode,
  type PdfCompressionAnalysis,
} from "@/lib/pdf/client-compression-analysis";
import { MAX_PDF_JOB_FILES } from "@/lib/pdf/constants";
import { analyzeCompressionFiles, mapClientWithConcurrency } from "./pdf-compress-analysis";
import { triggerDownload } from "../download-blob";
import {
  applyCompressionSettingsPatch,
  type CompressionQuality,
  type CompressionSettings,
  type CompressionSettingsPatch,
  type ApiError,
  type PdfOutput,
  type PdfJob,
  type WorkState,
  COMPRESSION_PRESETS,
  NO_OVERRIDES,
  readApiError,
  getFileKey,
  getMedianRounded,
  getCompressionSelectionError,
  resolveCompressionCompletion,
  fileLimitMessage,
} from "./pdf-compress-workspace-model";
import { PdfCompressWorkspaceView } from "./pdf-compress-workspace-view";
import { PdfWorkspaceError, pollPdfJob } from "./pdf-job-polling";
import { discardPdfDraft, uploadPdfInput } from "./pdf-upload-abort";
import { PdfWorkspaceResetBoundary } from "./pdf-workspace-reset-boundary";
import type { PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import { usePdfRun } from "./use-pdf-run";

type CompressForm = { files: File[]; settings: CompressionSettings | null };

export function usePdfCompressWorkspaceController() {
  const run = usePdfRun();
  const form = useForm<CompressForm>({ defaultValues: { files: [], settings: null } });
  const { files, settings } = useWatch({ control: form.control }) as CompressForm;
  const [analyses, setAnalyses] = useState<PdfCompressionAnalysis[]>([]);
  const [analysisProgress, setAnalysisProgress] = useState<{ completed: number; total: number } | null>(null);
  const analyzing = analysisProgress !== null;
  const analysisAbort = useRef<AbortController | null>(null);
  const analysisCache = useRef(new WeakMap<File, PdfCompressionAnalysis>());
  const analysis = useMutation({
    mutationFn: ({ files, signal }: { files: File[]; signal: AbortSignal }) =>
      analyzeCompressionFiles(files, {
        signal,
        cache: analysisCache.current,
        onProgress: (completed) => setAnalysisProgress({ completed, total: files.length }),
      }),
  });
  useEffect(() => () => analysisAbort.current?.abort(), []);
  const [jobId, setJobId] = useState<string | null>(null);
  const [outputs, setOutputs] = useState<PdfOutput[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [work, setWork] = useState<WorkState>({
    phase: "IDLE",
    progress: 0,
    detail: "",
  });
  const busy = work.phase === "UPLOADING" || work.phase === "QUEUED" || work.phase === "RUNNING";

  function invalidateResult() {
    setOutputs([]);
    setJobId(null);
    setWork({ phase: "IDLE", progress: 0, detail: "" });
  }

  function applyPreset(preset: Exclude<CompressionQuality, "AUTOMATIC">) {
    form.setValue("settings", {
      preset,
      ...COMPRESSION_PRESETS[preset],
      userOverrides: { ...NO_OVERRIDES },
    });
    invalidateResult();
  }

  function applyDocumentRecommendation(currentAnalyses: PdfCompressionAnalysis[]) {
    if (!currentAnalyses.length) return;
    form.setValue("settings", {
      ...(currentAnalyses.length === 1 ? deriveCompressionRecommendation(currentAnalyses) : COMPRESSION_PRESETS.BALANCED),
      preset: "AUTOMATIC",
      method: "AUTO",
      userOverrides: { ...NO_OVERRIDES },
    });
    invalidateResult();
  }

  function updateSettings(next: CompressionSettingsPatch) {
    const current = form.getValues("settings");
    if (current) form.setValue("settings", applyCompressionSettingsPatch(current, next));
    invalidateResult();
  }

  function analyzeFiles(nextFiles: File[]) {
    analysisAbort.current?.abort();
    form.setValue("settings", null);
    if (!nextFiles.length) {
      setAnalyses([]);
      setAnalysisProgress(null);
      return;
    }
    const controller = new AbortController();
    analysisAbort.current = controller;
    setAnalysisProgress({ completed: 0, total: nextFiles.length });
    analysis.mutate(
      { files: nextFiles, signal: controller.signal },
      {
        onSuccess({ analyses: nextAnalyses, failed }) {
          if (controller.signal.aborted) return;
          setAnalyses(nextAnalyses);
          if (nextAnalyses.length) applyDocumentRecommendation(nextAnalyses);
          // The server analyzes the file again, so a browser failure does not
          // stop the compression: it starts from the balanced preset.
          else applyPreset("BALANCED");
          if (failed) {
            setWarning(`${failed} arquivo(s) não puderam ser pré-analisados no navegador. A análise final será feita no servidor.`);
          }
          setAnalysisProgress(null);
        },
        onError() {
          if (controller.signal.aborted) return;
          setAnalyses([]);
          setError("Não foi possível analisar este PDF. Remova o arquivo e tente novamente.");
          setAnalysisProgress(null);
        },
      },
    );
  }

  function onDrop(acceptedFiles: File[], rejections: FileRejection[]) {
    if (acceptedFiles.length && !run.isRunning()) {
      const next = new Map(form.getValues("files").map((file) => [getFileKey(file), file]));
      acceptedFiles.forEach((file) => {
        next.set(getFileKey(file), file);
      });
      const nextFiles = [...next.values()];
      const problem = getCompressionSelectionError(nextFiles);
      setError(problem);
      if (!problem) {
        setWarning(null);
        invalidateResult();
        form.setValue("files", nextFiles);
        analyzeFiles(nextFiles);
      }
    }
    const code = rejections[0]?.errors[0]?.code;
    if (!code) return;
    if (code === "too-many-files") setError(fileLimitMessage);
    else if (code === "file-too-large") setError("Cada PDF pode ter no máximo 100 MB.");
    else setError("Selecione somente arquivos PDF válidos.");
  }

  function removeFile(fileKey: string) {
    const nextFiles = form.getValues("files").filter((file) => getFileKey(file) !== fileKey);
    setError(null);
    // The warning counts files of the previous selection.
    setWarning(null);
    invalidateResult();
    form.setValue("files", nextFiles);
    analyzeFiles(nextFiles);
  }

  const { getInputProps, getRootProps, isDragActive } = useDropzone({
    accept: { "application/pdf": [".pdf"] },
    disabled: busy || analyzing,
    maxFiles: MAX_PDF_JOB_FILES,
    maxSize: 100 * 1024 * 1024,
    onDrop,
  });

  const inputBytes = useMemo(() => files.reduce((total, file) => total + file.size, 0), [files]);
  const outputBytes = useMemo(() => outputs.reduce((total, output) => total + Number(output.sizeBytes), 0), [outputs]);
  const matchedInputBytes = useMemo(() => outputs.reduce((total, output) => total + Number(output.metadata?.compression?.sourceSizeBytes ?? 0), 0), [outputs]);
  const savedPercent = matchedInputBytes > 0 ? Math.round((1 - outputBytes / matchedInputBytes) * 100) : 0;
  const analysisSummary = useMemo(() => {
    if (!analyses.length) return null;
    const sourceDpis = analyses
      .map((analysis) => analysis.sourceDpi)
      .filter((dpi): dpi is number => dpi !== null)
      .sort((left, right) => left - right);
    const sourceDpi = getMedianRounded(sourceDpis);
    const contentKind = analyses.some((analysis) => analysis.contentKind === "SCANNED" || analysis.contentKind === "SCANNED_OCR")
      ? "Documento digitalizado"
      : analyses.some((analysis) => analysis.contentKind === "MIXED")
        ? "Conteúdo misto"
        : "Texto e vetores";
    const colorMode: CompressionColorMode = analyses.some((analysis) => analysis.colorMode === "COLOR")
      ? "COLOR"
      : analyses.some((analysis) => analysis.colorMode === "GRAYSCALE")
        ? "GRAYSCALE"
        : "MONOCHROME";

    return {
      pageCount: analyses.reduce((total, analysis) => total + analysis.pageCount, 0),
      sampledPages: analyses.reduce((total, analysis) => total + analysis.sampledPages, 0),
      sourceDpi,
      contentKind,
      colorMode,
    };
  }, [analyses]);

  async function compress(files: File[], settings: CompressionSettings, pollController: AbortController) {
    let unusedDraft: string | null = null;

    try {
      const createResponse = await fetch("/api/pdf/jobs", {
        signal: pollController.signal,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "COMPRESS",
          options: {
            quality: settings.preset ?? "CUSTOM",
            method: settings.method,
            dpi: settings.dpi,
            colorMode: settings.colorMode,
            imageQuality: settings.imageQuality,
            monochromeThreshold: settings.monochromeThreshold,
            userOverrides: settings.userOverrides,
            preserveTextLayer: true,
            allowSemanticLoss: false,
          },
        }),
      });
      const createBody = (await createResponse.json()) as { job: { id: string } } | ApiError;
      if (!createResponse.ok || !("job" in createBody)) {
        throw new PdfWorkspaceError(readApiError(createBody, "Não foi possível iniciar a compressão."));
      }

      const currentJobId = createBody.job.id;
      unusedDraft = currentJobId;
      pollController.signal.throwIfAborted();
      setJobId(currentJobId);

      const claimedArtifactIds = new Set<string>();
      const uploadProgress = new Map<number, number>();
      await mapClientWithConcurrency(files, 3, async (file, index) => {
        pollController.signal.throwIfAborted();
        uploadProgress.set(index, 0);
        setWork({
          phase: "UPLOADING",
          progress: Math.round([...uploadProgress.values()].reduce((sum, value) => sum + value, 0) / files.length),
          detail: `Enviando ${file.name}`,
        });
        await uploadPdfInput({
          claimedArtifactIds,
          contentType: "application/pdf",
          file,
          jobId: currentJobId,
          onProgress(fileProgress) {
            if (pollController.signal.aborted) return;
            uploadProgress.set(index, fileProgress);
            const totalProgress = [...uploadProgress.values()].reduce((sum, value) => sum + value, 0);
            setWork({
              phase: "UPLOADING",
              progress: Math.round(totalProgress / files.length),
              detail: `Enviando ${file.name}`,
            });
          },
          // A dropped connection fails the whole batch at once.
          retryDroppedConnection: false,
          signal: pollController.signal,
        });
        uploadProgress.set(index, 100);
      });

      const queueResponse = await fetch(`/api/pdf/jobs/${currentJobId}/queue`, {
        signal: pollController.signal,
        method: "POST",
      });
      const queueBody = (await queueResponse.json()) as { job: PdfJob } | ApiError;
      if (!queueResponse.ok || !("job" in queueBody)) {
        throw new PdfWorkspaceError(readApiError(queueBody, "Não foi possível iniciar a compressão."));
      }

      unusedDraft = null;
      setWork({
        phase: "QUEUED",
        progress: queueBody.job.progress,
        detail: "Aguardando processamento",
      });

      let finalErrorCode: string | null = null;
      const nextOutputs = await pollPdfJob({
        jobId: currentJobId,
        signal: pollController.signal,
        isOutput: (artifact): artifact is PdfOutput =>
          typeof artifact === "object" && artifact !== null && "kind" in artifact && (artifact as { kind?: unknown }).kind === "OUTPUT",
        onConnectionIssue: (message) => {
          setWarning(message);
        },
        onUpdate: (job, currentOutputs) => {
          finalErrorCode = job.errorCode ?? null;
          setOutputs(currentOutputs);
          if (job.status === "RUNNING") {
            setWork({
              phase: "RUNNING",
              progress: job.progress,
              detail: "Analisando e compactando os arquivos",
            });
            return;
          }
          if (job.status === "SUCCEEDED") {
            const completion = resolveCompressionCompletion(currentOutputs, job.errorCode);
            setWork({
              phase: completion.phase,
              progress: 100,
              detail: completion.detail,
            });
            if (job.errorMessage) setWarning(job.errorMessage);
            return;
          }
          setWork({
            phase: "QUEUED",
            progress: job.progress,
            detail: "Aguardando processamento",
          });
        },
      });

      pollController.signal.throwIfAborted();
      setOutputs(nextOutputs);
      const completion = resolveCompressionCompletion(nextOutputs, finalErrorCode);
      setWork({
        phase: completion.phase,
        progress: 100,
        detail: completion.detail,
      });
      const firstOutput = nextOutputs[0];
      if (!firstOutput) {
        throw new PdfWorkspaceError("A compressão terminou sem gerar um arquivo para download.");
      }
      if (completion.autoDownload) {
        triggerDownload(nextOutputs.length > 1 ? `/api/pdf/jobs/${currentJobId}/outputs/zip` : `/api/pdf/jobs/${currentJobId}/outputs/${firstOutput.id}`);
      }
    } catch (caught) {
      const leftWorkspace = pollController.signal.aborted;
      // One rejected upload does not stop the other workers in Promise.all.
      pollController.abort();
      if (unusedDraft) void discardPdfDraft(unusedDraft);
      if (leftWorkspace) return;
      if (unusedDraft) setJobId(null);
      setWork({ phase: "IDLE", progress: 0, detail: "" });
      setError(caught instanceof PdfWorkspaceError ? caught.message : "Não foi possível comprimir os PDFs.");
    }
  }

  function processFiles() {
    const { files, settings } = form.getValues();
    // React state alone cannot stop two clicks before the next render.
    if (!files.length || busy || run.isRunning() || analyzing || !settings) return;
    setWork({ phase: "UPLOADING", progress: 0, detail: "Preparando o envio dos arquivos" });
    setError(null);
    setWarning(null);
    setOutputs([]);
    run.start((controller) => compress(files, settings, controller));
  }

  return {
    analyses,
    analysisProgress,
    analysisSummary,
    analyzing,
    applyDocumentRecommendation,
    applyPreset,
    busy,
    error,
    files,
    getInputProps,
    getRootProps,
    inputBytes,
    isDragActive,
    jobId,
    outputBytes,
    outputs,
    processFiles,
    removeFile,
    savedPercent,
    setError,
    setWarning,
    settings,
    updateSettings,
    warning,
    work,
  };
}

function PdfCompressWorkspaceSession({ reportActivity }: { reportActivity: PdfWorkspaceActivityReporter }) {
  const model = usePdfCompressWorkspaceController();
  useEffect(() => {
    reportActivity({
      hasWork: Boolean(model.files.length || model.outputs.length || model.jobId),
      processing: model.busy,
    });
  }, [model.busy, model.files.length, model.jobId, model.outputs.length, reportActivity]);
  return <PdfCompressWorkspaceView model={model} />;
}

export function PdfCompressWorkspace() {
  return (
    <PdfWorkspaceResetBoundary>
      {({ reportActivity }, key) => <PdfCompressWorkspaceSession key={key} reportActivity={reportActivity} />}
    </PdfWorkspaceResetBoundary>
  );
}
