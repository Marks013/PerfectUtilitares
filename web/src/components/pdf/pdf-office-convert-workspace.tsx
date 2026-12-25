"use client";

import { Archive, ArrowLeft, Check, Download, FileSpreadsheet, FileText, Loader2, RefreshCw, Trash2, Upload } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { type FileRejection, useDropzone } from "react-dropzone";
import { useForm, useWatch } from "react-hook-form";
import { getPdfInputFileLimit } from "@/lib/pdf/constants";
import { PdfImagePagesNotice } from "./pdf-image-pages-notice";
import { PdfJobUnavailableError, PdfOutputMissingError, PdfWorkspaceError, pollPdfJob } from "./pdf-job-polling";
import { PdfWorkspaceResetBoundary } from "./pdf-workspace-reset-boundary";
import type { PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import { discardPdfDraft, uploadPdfInput } from "./pdf-upload-abort";
import { triggerDownload } from "../download-blob";
import { readApiError, formatBytes } from "./pdf-client";
import { usePdfRun } from "./use-pdf-run";
import actionStyles from "./styles/actions.module.css";
import converterStyles from "./styles/office-convert.module.css";
import shellStyles from "./styles/shell.module.css";
import { Button } from "@/components/ui/button";

type OfficeOperation = "PDF_TO_WORD" | "PDF_TO_EXCEL" | "WORD_TO_PDF" | "EXCEL_TO_PDF";

export function PdfOfficeConvertWorkspace(props: { operation: OfficeOperation }) {
  return (
    <PdfWorkspaceResetBoundary>
      {({ reportActivity }, key) => <PdfOfficeConvertWorkspaceSession key={key} {...props} reportActivity={reportActivity} />}
    </PdfWorkspaceResetBoundary>
  );
}
type ApiError = { error?: { message?: string } };
type OutputArtifact = {
  id: string;
  kind: "OUTPUT";
  originalName: string;
  sizeBytes: string;
  metadata?: { officeExport?: { imagePages?: number[] } } | null;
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
    description: "Transforme o PDF em Word editável, reconstruindo textos, tabelas e imagens com atenção à aparência original.",
    extension: ".pdf",
    inputLabel: "PDF",
    mimeType: "application/pdf",
    outputLabel: "Word",
    title: "PDF para Word",
    uploadRoute: "files",
  },
  PDF_TO_EXCEL: {
    accept: { "application/pdf": [".pdf"] },
    description: "Transforme tabelas e colunas do PDF em planilhas Excel editáveis.",
    extension: ".pdf",
    inputLabel: "PDF",
    mimeType: "application/pdf",
    outputLabel: "Excel",
    title: "PDF para Excel",
    uploadRoute: "files",
  },
  WORD_TO_PDF: {
    accept: {
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
    },
    description: "Converta documentos Word em PDF preservando o layout de impressão.",
    extension: ".docx",
    inputLabel: "Word",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    outputLabel: "PDF",
    title: "Word para PDF",
    uploadRoute: "documents",
  },
  EXCEL_TO_PDF: {
    accept: {
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx"],
    },
    description: "Converta planilhas Excel em PDF usando a configuração de impressão.",
    extension: ".xlsx",
    inputLabel: "Excel",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    outputLabel: "PDF",
    title: "Excel para PDF",
    uploadRoute: "documents",
  },
};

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

async function createJob(operation: OfficeOperation, signal: AbortSignal) {
  const response = await fetch("/api/pdf/jobs", {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation }),
  });
  const body = (await response.json()) as { job: { id: string } } | ApiError;
  if (!response.ok || !("job" in body)) {
    throw new PdfWorkspaceError(readApiError(body, "Não foi possível iniciar a conversão."));
  }
  return body.job.id;
}

function PdfOfficeConvertWorkspaceSession({ operation, reportActivity }: { operation: OfficeOperation; reportActivity: PdfWorkspaceActivityReporter }) {
  const { isRunning, start } = usePdfRun();
  const resumableJob = useRef<string | null>(null);
  const converter = CONVERTERS[operation];
  const exportingPdf = converter.inputLabel === "PDF";
  const maxFiles = getPdfInputFileLimit(operation);
  const form = useForm<{ files: File[] }>({ defaultValues: { files: [] } });
  const files = useWatch({ control: form.control, name: "files" });
  const [jobId, setJobId] = useState<string | null>(null);
  const [phase, setPhase] = useState<"IDLE" | "UPLOADING" | "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "PAUSED">("IDLE");
  const [progress, setProgress] = useState(0);
  const [detail, setDetail] = useState("");
  const [outputs, setOutputs] = useState<OutputArtifact[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [connectionIssue, setConnectionIssue] = useState<string | null>(null);
  const locked = phase === "UPLOADING" || phase === "QUEUED" || phase === "RUNNING";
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

  function onDrop(acceptedFiles: File[], rejections: FileRejection[]) {
    if (acceptedFiles.length && !protectFiles) {
      const current = form.getValues("files");
      const existing = new Set(current.map(fileKey));
      const next = [...current, ...acceptedFiles.filter(file => !existing.has(fileKey(file)))];
      if (next.length > maxFiles) setError(`Selecione no máximo ${maxFiles} arquivos por conversão.`);
      else if (next.length !== current.length) {
        clearJob();
        form.setValue("files", next);
      }
    }
    const code = rejections[0]?.errors[0]?.code;
    if (!code) return;
    setError(
      code === "file-too-large"
        ? "Cada arquivo pode ter no máximo 100 MB."
        : code === "too-many-files"
          ? `Selecione no máximo ${maxFiles} arquivos por conversão.`
          : `Selecione arquivos ${converter.extension} válidos.`,
    );
  }

  const { getInputProps, getRootProps, isDragActive } = useDropzone({
    accept: converter.accept,
    disabled: protectFiles,
    maxFiles,
    maxSize: 100 * 1024 * 1024,
    multiple: true,
    onDrop,
  });

  const watchConversion = useCallback(
    async (currentJobId: string, signal: AbortSignal, download: boolean) => {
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
    },
    [operation],
  );

  useEffect(() => {
    const currentJobId = new URL(window.location.href).searchParams.get("job");
    if (currentJobId && /^[\w-]{1,128}$/.test(currentJobId)) {
      resumableJob.current = currentJobId;
      setJobId(currentJobId);
      start(({ signal }) => watchConversion(currentJobId, signal, false));
    }
  }, [start, watchConversion]);

  async function sendAndConvert(selected: File[], signal: AbortSignal) {
    let unusedDraft: string | null = null;
    try {
      const currentJobId = await createJob(operation, signal);
      unusedDraft = currentJobId;
      signal.throwIfAborted();
      setJobId(currentJobId);
      const claimedArtifactIds = new Set<string>();
      for (const [index, file] of selected.entries()) {
        setDetail(`Enviando ${file.name}`);
        await uploadPdfInput({
          claimedArtifactIds,
          contentType: converter.mimeType,
          file,
          jobId: currentJobId,
          signal,
          route: converter.uploadRoute,
          onProgress(uploadProgress) {
            setProgress(Math.round(((index + uploadProgress / 100) / selected.length) * 45));
          },
        });
      }

      signal.throwIfAborted();
      unusedDraft = null;
      resumableJob.current = currentJobId;
      setOfficeJobReference(currentJobId);
      setProgress(48);
      await watchConversion(currentJobId, signal, true);
    } catch (caught) {
      if (unusedDraft) void discardPdfDraft(unusedDraft);
      if (signal.aborted) return;
      if (unusedDraft) setJobId(null);
      setError(
        caught instanceof PdfWorkspaceError ? caught.message : "A conversão não foi concluída. Confira se o documento abre normalmente e tente novamente.",
      );
      setPhase("FAILED");
    }
  }

  function convert() {
    const existing = resumableJob.current;
    const selected = form.getValues("files");
    if (isRunning() || (!existing && !selected.length)) return;
    setError(null);
    setOutputs([]);
    if (existing) {
      start(({ signal }) => watchConversion(existing, signal, true));
      return;
    }
    setPhase("UPLOADING");
    setProgress(0);
    start(({ signal }) => sendAndConvert(selected, signal));
  }

  function reset() {
    clearJob();
    form.setValue("files", []);
  }

  const InputIcon = operation === "EXCEL_TO_PDF" ? FileSpreadsheet : FileText;

  return (
    <div className={shellStyles.workspace} data-testid="pdf-workspace">
      <header className={shellStyles.workspaceHeader}>
        <div>
          <Link href="/pdf">
            <ArrowLeft className="size-4" aria-hidden="true" />
            Ferramentas PDF
          </Link>
          <p className={shellStyles.eyebrow}>Conversor de documentos</p>
          <h1>{converter.title}</h1>
        </div>
        <p>{converter.description}</p>
      </header>

      {exportingPdf ? (
        <p>
          Até 100 páginas por PDF. Páginas sem texto selecionável usam reconhecimento de texto (OCR) em português e inglês. Revise o resultado, especialmente em
          digitalizações e layouts complexos.
        </p>
      ) : null}

      <div {...getRootProps()} className={`${shellStyles.dropzone} ${shellStyles.dropzoneConvert}`} data-testid="pdf-dropzone" data-active={isDragActive}>
        <input {...getInputProps({ "aria-label": `Selecionar arquivos ${converter.inputLabel}` })} />
        <Upload className="size-7" aria-hidden="true" />
        <strong>Solte {converter.inputLabel === "PDF" ? "os PDFs" : "os arquivos"} aqui</strong>
        <span>
          ou selecione até {maxFiles} arquivos {converter.extension}
        </span>
      </div>

      {files.length ? (
        <section className={converterStyles.convertFiles} data-testid="pdf-convert-files">
          <header>
            <div>
              <h2>Arquivos selecionados</h2>
              <span>
                {files.length} de {maxFiles}
              </span>
            </div>
            <Button variant="plain" type="button" disabled={protectFiles} onClick={reset}>
              <Trash2 className="size-4" aria-hidden="true" />
              Limpar
            </Button>
          </header>
          <div>
            {files.map(file => (
              <article key={fileKey(file)}>
                <span className={converterStyles.convertFileIcon}>
                  <InputIcon className="size-5" aria-hidden="true" />
                </span>
                <span>
                  <strong>{file.name}</strong>
                  <small>{formatBytes(file.size)}</small>
                </span>
                <Button
                  variant="plain"
                  type="button"
                  title="Remover arquivo"
                  disabled={protectFiles}
                  onClick={() => {
                    clearJob();
                    form.setValue(
                      "files",
                      files.filter(item => fileKey(item) !== fileKey(file)),
                    );
                  }}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </Button>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {locked || phase === "SUCCEEDED" ? (
        <section className={converterStyles.convertProgress} data-testid="pdf-convert-progress" aria-live="polite">
          <div>
            {phase === "SUCCEEDED" ? <Check className="size-5" aria-hidden="true" /> : <Loader2 className="size-5 animate-spin" aria-hidden="true" />}
            <span>
              <strong>{detail}</strong>
              <small>{progress}%</small>
            </span>
          </div>
          <div className={actionStyles.progress}>
            <span style={{ width: `${progress}%` }} />
          </div>
          {connectionIssue ? <p>{connectionIssue}</p> : null}
        </section>
      ) : null}

      {outputs.length && jobId ? (
        <section className={shellStyles.outputPanel} data-testid="pdf-output-panel">
          <div className={shellStyles.outputPanelHeading}>
            <Check className="size-5" aria-hidden="true" />
            <div>
              <strong>Arquivos prontos</strong>
              <span>Baixe individualmente ou reúna tudo em ZIP.</span>
            </div>
          </div>
          <PdfImagePagesNotice outputs={outputs} />
          <div className={shellStyles.outputList}>
            {outputs.map(output => (
              <Button variant="plain" key={output.id} type="button" onClick={() => triggerDownload(`/api/pdf/jobs/${jobId}/outputs/${output.id}`)}>
                <Download className="size-4" aria-hidden="true" />
                <span>{output.originalName}</span>
                <small>{formatBytes(output.sizeBytes)}</small>
              </Button>
            ))}
          </div>
          {outputs.length > 1 ? (
            <Button variant="plain" type="button" onClick={() => triggerDownload(`/api/pdf/jobs/${jobId}/outputs/zip`)}>
              <Archive className="size-4" aria-hidden="true" />
              Baixar ZIP
            </Button>
          ) : null}
        </section>
      ) : null}

      {error ? (
        <div className={actionStyles.workspaceError} data-testid="pdf-workspace__error" role="alert">
          {error}
          {phase === "PAUSED" ? <p>O processamento original pode continuar no servidor. Retome-o para evitar repetir o trabalho.</p> : null}
        </div>
      ) : null}

      <footer className={actionStyles.workspaceFooter}>
        <div>
          <span>{files.length ? `${files.length} arquivo${files.length === 1 ? "" : "s"} para converter` : `Adicione arquivos ${converter.extension}`}</span>
        </div>
        <div>
          {phase === "SUCCEEDED" || phase === "FAILED" || phase === "PAUSED" ? (
            <Button variant="plain" type="button" className={actionStyles.secondaryAction} onClick={reset}>
              <RefreshCw className="size-4" aria-hidden="true" />
              Nova conversão
            </Button>
          ) : null}
          <Button
            variant="plain"
            type="button"
            className={actionStyles.primaryAction}
            data-testid="pdf-primary-action"
            disabled={(!files.length && phase !== "PAUSED") || locked || phase === "SUCCEEDED"}
            onClick={convert}
          >
            {locked ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />}
            {phase === "PAUSED" ? "Retomar acompanhamento" : `Converter para ${converter.outputLabel}`}
          </Button>
        </div>
      </footer>
    </div>
  );
}
