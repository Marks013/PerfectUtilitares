"use client";

import {
  Archive,
  ArrowLeft,
  Check,
  Download,
  FileSpreadsheet,
  FileText,
  Loader2,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useDropzone } from "react-dropzone";
import { getPdfInputFileLimit } from "@/lib/pdf/constants";
import { PdfJobUnavailableError, PdfOutputMissingError, PdfWorkspaceError, pollPdfJob } from "./pdf-job-polling";
import { PdfWorkspaceResetBoundary } from "./pdf-workspace-reset-boundary";
import type { PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import {
  bindPdfUploadAbort,
  markTransientUpload,
  retryTransientUpload,
  storedUploadReconciler,
} from "./pdf-upload-abort";

type OfficeOperation =
  | "PDF_TO_WORD"
  | "PDF_TO_EXCEL"
  | "WORD_TO_PDF"
  | "EXCEL_TO_PDF";

export function PdfOfficeConvertWorkspace(props: { operation: OfficeOperation }) {
  return (
    <PdfWorkspaceResetBoundary>
      {({ reportActivity }, key) => (
        <PdfOfficeConvertWorkspaceSession
          key={key}
          {...props}
          reportActivity={reportActivity}
        />
      )}
    </PdfWorkspaceResetBoundary>
  );
}
type ApiError = { error?: { message?: string } };
type OutputArtifact = {
  id: string;
  kind: "OUTPUT";
  originalName: string;
  sizeBytes: string;
};
type OfficeArtifact = { id: string; kind: string };

const CONVERTERS: Record<
  OfficeOperation,
  {
    accept: Record<string, string[]>;
    description: string;
    extension: string;
    inputLabel: string;
    mimeType: string;
    outputLabel: string;
    title: string;
    uploadRoute: "documents" | "files";
  }
> = {
  PDF_TO_WORD: {
    accept: { "application/pdf": [".pdf"] },
    description:
      "Transforme o PDF em Word editável, reconstruindo textos, tabelas e imagens com atenção à aparência original.",
    extension: ".pdf",
    inputLabel: "PDF",
    mimeType: "application/pdf",
    outputLabel: "Word",
    title: "PDF para Word",
    uploadRoute: "files",
  },
  PDF_TO_EXCEL: {
    accept: { "application/pdf": [".pdf"] },
    description:
      "Transforme tabelas e colunas do PDF em planilhas Excel editáveis.",
    extension: ".pdf",
    inputLabel: "PDF",
    mimeType: "application/pdf",
    outputLabel: "Excel",
    title: "PDF para Excel",
    uploadRoute: "files",
  },
  WORD_TO_PDF: {
    accept: {
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        [".docx"],
    },
    description:
      "Converta documentos Word em PDF preservando o layout de impressão.",
    extension: ".docx",
    inputLabel: "Word",
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    outputLabel: "PDF",
    title: "Word para PDF",
    uploadRoute: "documents",
  },
  EXCEL_TO_PDF: {
    accept: {
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [
        ".xlsx",
      ],
    },
    description:
      "Converta planilhas Excel em PDF usando a configuração de impressão.",
    extension: ".xlsx",
    inputLabel: "Excel",
    mimeType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    outputLabel: "PDF",
    title: "Excel para PDF",
    uploadRoute: "documents",
  },
};

function readApiError(value: unknown, fallback: string) {
  return (value as ApiError | null)?.error?.message ?? fallback;
}

function setOfficeJobReference(jobId: string | null) {
  const url = new URL(window.location.href);
  if (jobId) url.searchParams.set("job", jobId);
  else url.searchParams.delete("job");
  window.history.replaceState(window.history.state, "", url);
}

async function queueOfficeJob(jobId: string, signal: AbortSignal) {
  try {
    const response = await fetch(`/api/pdf/jobs/${jobId}/queue`, { method: "POST", signal });
    if (response.ok) return;
    const body: unknown = await response.json().catch(() => null);
    throw new PdfWorkspaceError(readApiError(body, "Não foi possível iniciar a conversão. Retome o acompanhamento para conferir o mesmo trabalho."));
  } catch (error) {
    if (signal.aborted || !(error instanceof TypeError)) throw error;
    // A queue request with a lost response may already have succeeded.
    throw new PdfWorkspaceError("A conexão caiu ao iniciar a conversão. Retome o acompanhamento para conferir o mesmo trabalho.");
  }
}

function fileKey(file: File) {
  return `${file.name}-${file.size}-${file.lastModified}`;
}

function formatBytes(value: number | string) {
  const bytes = Number(value);
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function triggerDownload(url: string) {
  const link = document.createElement("a");
  link.href = url;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

async function createJob(operation: OfficeOperation, signal: AbortSignal) {
  const response = await fetch("/api/pdf/jobs", {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation }),
  });
  const body = (await response.json()) as
    | { job: { id: string } }
    | ApiError;
  if (!response.ok || !("job" in body)) {
    throw new PdfWorkspaceError(readApiError(body, "Não foi possível iniciar a conversão."));
  }
  return body.job.id;
}

function uploadFile(args: Parameters<typeof uploadFileOnce>[0]) {
  return retryTransientUpload(() => uploadFileOnce(args), args.signal, {
    reconcile: storedUploadReconciler(args, args.signal, () => undefined),
  });
}

function uploadFileOnce({
  file,
  jobId,
  mimeType,
  onProgress,
  route,
  signal,
}: {
  file: File;
  jobId: string;
  mimeType: string;
  onProgress: (progress: number) => void;
  route: "documents" | "files";
  signal: AbortSignal;
}) {
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", `/api/pdf/jobs/${jobId}/${route}`);
    request.setRequestHeader("Content-Type", mimeType);
    request.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    });
    request.addEventListener("load", () => {
      if (request.status >= 200 && request.status < 300) {
        resolve();
        return;
      }
      let body: ApiError | null = null;
      try {
        body = JSON.parse(request.responseText) as ApiError;
      } catch {
        body = null;
      }
      reject(
        markTransientUpload(
          new PdfWorkspaceError(
            readApiError(
              body,
              `Não foi possível enviar “${file.name}” (erro ${request.status || "de conexão"}).`,
            ),
          ),
          request.status,
          Boolean(body?.error?.message),
        ),
      );
    });
    request.addEventListener("error", () => {
      reject(
        markTransientUpload(
          new PdfWorkspaceError("A conexão foi interrompida durante o envio."),
          0,
          false,
        ),
      );
    });
    bindPdfUploadAbort(request, signal, reject);
    request.send(file);
  });
}

function PdfOfficeConvertWorkspaceSession({
  operation,
  reportActivity,
}: {
  operation: OfficeOperation;
  reportActivity: PdfWorkspaceActivityReporter;
}) {
  const processingAbort = useRef<AbortController | null>(null);
  const resumableJob = useRef<string | null>(null);
  const converter = CONVERTERS[operation];
  const exportingPdf = converter.inputLabel === "PDF";
  const maxFiles = getPdfInputFileLimit(operation);
  const [files, setFiles] = useState<File[]>([]);
  const [jobId, setJobId] = useState<string | null>(null);
  const [phase, setPhase] = useState<
    "IDLE" | "UPLOADING" | "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "PAUSED"
  >("IDLE");
  const [progress, setProgress] = useState(0);
  const [detail, setDetail] = useState("");
  const [outputs, setOutputs] = useState<OutputArtifact[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [connectionIssue, setConnectionIssue] = useState<string | null>(null);
  const locked =
    phase === "UPLOADING" || phase === "QUEUED" || phase === "RUNNING";
  const protectFiles = locked || phase === "PAUSED";

  useEffect(() => {
    reportActivity({
      hasWork: Boolean(files.length || jobId || outputs.length),
      processing: locked || phase === "PAUSED",
    });
  }, [files.length, jobId, locked, outputs.length, phase, reportActivity]);

  const clearJob = useCallback(() => {
    resumableJob.current = null;
    setOfficeJobReference(null);
    setJobId(null);
    setOutputs([]);
    setPhase("IDLE");
    setProgress(0);
    setDetail("");
    setError(null);
    setConnectionIssue(null);
  }, []);

  const onDrop = useCallback((acceptedFiles: File[]) => {
    if (!acceptedFiles.length || protectFiles) return;
    const existing = new Set(files.map(fileKey));
    const next = [
      ...files,
      ...acceptedFiles.filter((file) => !existing.has(fileKey(file))),
    ];
    if (next.length > maxFiles) {
      setError(`Selecione no máximo ${maxFiles} arquivos por conversão.`);
      return;
    }
    if (next.length === files.length) return;
    clearJob();
    setFiles(next);
  }, [clearJob, files, maxFiles, protectFiles]);

  const { fileRejections, getInputProps, getRootProps, isDragActive } =
    useDropzone({
      accept: converter.accept,
      disabled: protectFiles,
      maxFiles,
      maxSize: 100 * 1024 * 1024,
      multiple: true,
      onDrop,
    });

  useEffect(() => {
    if (!fileRejections.length) return;
    setError(
      fileRejections[0]?.errors[0]?.code === "file-too-large"
        ? "Cada arquivo pode ter no máximo 100 MB."
        : fileRejections[0]?.errors[0]?.code === "too-many-files"
          ? `Selecione no máximo ${maxFiles} arquivos por conversão.`
          : `Selecione arquivos ${converter.extension} válidos.`,
    );
  }, [converter.extension, fileRejections, maxFiles]);

  const watchConversion = useCallback(async (currentJobId: string, signal: AbortSignal, download: boolean) => {
    let terminal = false;
    let queuedThisTime = false;
    setError(null);
    setConnectionIssue(null);
    setPhase("QUEUED");
    setDetail("Verificando o andamento da conversão");
    try {
      const currentOutputs = await pollPdfJob<OfficeArtifact, OutputArtifact>({
        jobId: currentJobId,
        signal,
        pollIntervalMs: 3_000,
        isOutput: (artifact): artifact is OutputArtifact => artifact.kind === "OUTPUT",
        onConnectionIssue: setConnectionIssue,
        async onDraft() {
          if (queuedThisTime) return;
          await queueOfficeJob(currentJobId, signal);
          queuedThisTime = true;
        },
        onUpdate(job) {
          if (job.operation !== operation) {
            terminal = true;
            throw new PdfWorkspaceError("Esta conversão pertence a outra ferramenta. Inicie uma conversão nesta página.");
          }
          terminal = job.status === "FAILED" || job.status === "CANCELLED" || job.status === "EXPIRED";
          if (job.status === "RUNNING") {
            setPhase("RUNNING");
            setDetail("Convertendo arquivos");
          } else if (job.status === "QUEUED" || job.status === "DRAFT") {
            setPhase("QUEUED");
            setDetail("Aguardando para converter os arquivos");
          }
          setProgress(48 + Math.round(job.progress * 0.52));
        },
      });
      signal.throwIfAborted();
      setPhase("SUCCEEDED");
      setDetail("Conversão concluída");
      setProgress(100);
      setOutputs(currentOutputs);
      if (download) {
        const suffix = currentOutputs.length === 1 ? currentOutputs[0].id : "zip";
        triggerDownload(`/api/pdf/jobs/${currentJobId}/outputs/${suffix}`);
      }
    } catch (caught) {
      if (signal.aborted) return;
      const failed = terminal || caught instanceof PdfOutputMissingError || caught instanceof PdfJobUnavailableError;
      if (failed) {
        resumableJob.current = null;
        setOfficeJobReference(null);
      }
      setError(caught instanceof PdfWorkspaceError ? caught.message : "Não foi possível acompanhar a conversão.");
      setPhase(failed ? "FAILED" : "PAUSED");
    }
  }, [operation]);

  useEffect(() => {
    const currentJobId = new URL(window.location.href).searchParams.get("job");
    if (currentJobId && /^[\w-]{1,128}$/.test(currentJobId)) {
      resumableJob.current = currentJobId;
      setJobId(currentJobId);
      const controller = new AbortController();
      processingAbort.current = controller;
      void watchConversion(currentJobId, controller.signal, false).finally(() => {
        if (processingAbort.current === controller) processingAbort.current = null;
      });
    }
    return () => {
      processingAbort.current?.abort();
      processingAbort.current = null;
    };
  }, [watchConversion]);

  async function convert() {
    const existing = resumableJob.current;
    if (processingAbort.current || (!existing && !files.length)) return;
    const controller = new AbortController();
    processingAbort.current = controller;
    const { signal } = controller;
    setError(null);
    setOutputs([]);

    try {
      if (existing) {
        await watchConversion(existing, signal, true);
        return;
      }
      setPhase("UPLOADING");
      setProgress(0);
      const currentJobId = await createJob(operation, signal);
      signal.throwIfAborted();
      setJobId(currentJobId);
      for (const [index, file] of files.entries()) {
        setDetail(`Enviando ${file.name}`);
        await uploadFile({
          signal,
          file,
          jobId: currentJobId,
          mimeType: converter.mimeType,
          route: converter.uploadRoute,
          onProgress(uploadProgress) {
            setProgress(
              Math.round(
                ((index + uploadProgress / 100) / files.length) * 45,
              ),
            );
          },
        });
      }

      signal.throwIfAborted();
      resumableJob.current = currentJobId;
      setOfficeJobReference(currentJobId);
      setProgress(48);
      await watchConversion(currentJobId, signal, true);
    } catch (caught) {
      if (signal.aborted) return;
      setError(
        caught instanceof PdfWorkspaceError
          ? caught.message
          : "A conversão não foi concluída. Confira se o documento abre normalmente e tente novamente.",
      );
      setPhase("FAILED");
    } finally {
      if (processingAbort.current === controller) processingAbort.current = null;
    }
  }

  function reset() {
    clearJob();
    setFiles([]);
  }

  const InputIcon = operation === "EXCEL_TO_PDF" ? FileSpreadsheet : FileText;

  return (
    <div className="pdf-workspace pdf-convert-workspace">
      <header className="pdf-workspace__header">
        <div>
          <Link href="/pdf" className="pdf-back-link">
            <ArrowLeft className="size-4" aria-hidden="true" />
            Ferramentas PDF
          </Link>
          <p className="pdf-eyebrow">Conversor de documentos</p>
          <h1>{converter.title}</h1>
        </div>
        <p>{converter.description}</p>
      </header>

      {exportingPdf ? (
        <p>
          Até 100 páginas por PDF. Páginas sem texto selecionável usam
          reconhecimento de texto (OCR) em português e inglês. Revise o resultado,
          especialmente em digitalizações e layouts complexos.
        </p>
      ) : null}

      <div
        {...getRootProps()}
        className="pdf-dropzone pdf-convert-dropzone"
        data-active={isDragActive}
      >
        <input {...getInputProps({ "aria-label": `Selecionar arquivos ${converter.inputLabel}` })} />
        <Upload className="size-7" aria-hidden="true" />
        <strong>
          Solte {converter.inputLabel === "PDF" ? "os PDFs" : "os arquivos"} aqui
        </strong>
        <span>ou selecione até {maxFiles} arquivos {converter.extension}</span>
      </div>

      {files.length ? (
        <section className="pdf-convert-files">
          <header>
            <div>
              <h2>Arquivos selecionados</h2>
              <span>{files.length} de {maxFiles}</span>
            </div>
            <button type="button" disabled={protectFiles} onClick={reset}>
              <Trash2 className="size-4" aria-hidden="true" />
              Limpar
            </button>
          </header>
          <div>
            {files.map((file) => (
              <article key={fileKey(file)}>
                <span className="pdf-convert-file__icon">
                  <InputIcon className="size-5" aria-hidden="true" />
                </span>
                <span>
                  <strong>{file.name}</strong>
                  <small>{formatBytes(file.size)}</small>
                </span>
                <button
                  type="button"
                  title="Remover arquivo"
                  disabled={protectFiles}
                  onClick={() => {
                    clearJob();
                    setFiles((current) =>
                      current.filter((item) => fileKey(item) !== fileKey(file)),
                    );
                  }}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </button>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {locked || phase === "SUCCEEDED" ? (
        <section className="pdf-convert-progress" aria-live="polite">
          <div>
            {phase === "SUCCEEDED" ? (
              <Check className="size-5" aria-hidden="true" />
            ) : (
              <Loader2 className="size-5 animate-spin" aria-hidden="true" />
            )}
            <span>
              <strong>{detail}</strong>
              <small>{progress}%</small>
            </span>
          </div>
          <div className="pdf-progress">
            <span style={{ width: `${progress}%` }} />
          </div>
          {connectionIssue ? <p>{connectionIssue}</p> : null}
        </section>
      ) : null}

      {outputs.length && jobId ? (
        <section className="pdf-output-panel">
          <div className="pdf-output-panel__heading">
            <Check className="size-5" aria-hidden="true" />
            <div>
              <strong>Arquivos prontos</strong>
              <span>Baixe individualmente ou reúna tudo em ZIP.</span>
            </div>
          </div>
          <div className="pdf-output-list">
            {outputs.map((output) => (
              <button
                key={output.id}
                type="button"
                onClick={() =>
                  triggerDownload(
                    `/api/pdf/jobs/${jobId}/outputs/${output.id}`,
                  )
                }
              >
                <Download className="size-4" aria-hidden="true" />
                <span>{output.originalName}</span>
                <small>{formatBytes(output.sizeBytes)}</small>
              </button>
            ))}
          </div>
          {outputs.length > 1 ? (
            <button
              type="button"
              className="pdf-zip-button"
              onClick={() =>
                triggerDownload(`/api/pdf/jobs/${jobId}/outputs/zip`)
              }
            >
              <Archive className="size-4" aria-hidden="true" />
              Baixar ZIP
            </button>
          ) : null}
        </section>
      ) : null}

      {error ? (
        <div className="pdf-workspace__error" role="alert">
          {error}
          {phase === "PAUSED" ? <p>O processamento original pode continuar no servidor. Retome-o para evitar repetir o trabalho.</p> : null}
        </div>
      ) : null}

      <footer className="pdf-workspace__footer">
        <div>
          <span>
            {files.length
              ? `${files.length} arquivo${files.length === 1 ? "" : "s"} para converter`
              : `Adicione arquivos ${converter.extension}`}
          </span>
        </div>
        <div>
          {phase === "SUCCEEDED" || phase === "FAILED" || phase === "PAUSED" ? (
            <button
              type="button"
              className="pdf-secondary-action"
              onClick={reset}
            >
              <RefreshCw className="size-4" aria-hidden="true" />
              Nova conversão
            </button>
          ) : null}
          <button
            type="button"
            className="pdf-primary-action"
            disabled={(!files.length && phase !== "PAUSED") || locked || phase === "SUCCEEDED"}
            onClick={() => void convert()}
          >
            {locked ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Check className="size-4" aria-hidden="true" />
            )}
            {phase === "PAUSED" ? "Retomar acompanhamento" : `Converter para ${converter.outputLabel}`}
          </button>
        </div>
      </footer>
    </div>
  );
}
