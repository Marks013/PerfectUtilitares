"use client";
// PERFECT_PDF_ADAPTIVE_V4_2
// PERFECT_PDF_FULL32_V2_2

import { ArrowLeft, FileText, Loader2, Minimize2, Upload, X } from "lucide-react";
import Link from "next/link";
import type { usePdfCompressWorkspaceController } from "./use-pdf-compress-workspace";
import { formatBytes, getColorModeLabel, getContentKindLabel, getDetectedDpiLabel, getFileKey } from "./pdf-compress-workspace-model";
import { PdfCompressResultsView } from "./pdf-compress-results-view";
import { PdfCompressSettingsView } from "./pdf-compress-settings-view";
import compressStyles from "./styles/compress.module.css";
import shellStyles from "./styles/shell.module.css";

type Model = ReturnType<typeof usePdfCompressWorkspaceController>;

function CompressDropzone({ getRootProps, getInputProps, isDragActive }: Model["dropzone"]) {
  return (
    <div
      {...getRootProps({
        className: `${shellStyles.dropzone} ${shellStyles.dropzoneLarge}`,
        "data-testid": "pdf-dropzone",
        "data-active": isDragActive,
      })}
    >
      <input {...getInputProps({ "aria-label": "Selecionar arquivos PDF" })} />
      <Upload className="size-6" aria-hidden="true" />
      <span>
        Arraste PDFs ou <strong>selecione arquivos</strong>
      </span>
      <small>Até 20 arquivos · 100 MB por arquivo · 500 MB no total</small>
    </div>
  );
}

function CompressFiles({
  selection: { files, inputBytes, removeFile },
  analysis: { analyses, analyzing },
  busy,
  hasSettings,
  hasOutputs,
  processFiles,
}: Pick<Model, "selection" | "analysis"> & Pick<Model["run"], "busy" | "processFiles"> & { hasSettings: boolean; hasOutputs: boolean }) {
  const analysesByFile = new Map(analyses.map(analysis => [analysis.fileKey, analysis]));
  return (
    <section className={compressStyles.compressFiles} data-testid="pdf-compress-files">
      <header>
        <div>
          <strong>
            {files.length} arquivo{files.length === 1 ? "" : "s"}
          </strong>
          <small>{formatBytes(inputBytes)} no total</small>
        </div>
        <button
          type="button"
          className={compressStyles.primaryButton}
          data-testid="pdf-primary-button"
          disabled={busy || analyzing || !hasSettings}
          onClick={processFiles}
        >
          {busy || analyzing ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Minimize2 className="size-4" aria-hidden="true" />}
          {analyzing ? "Analisando" : busy ? "Compactando arquivos" : hasOutputs ? "Comprimir novamente" : "Comprimir arquivos"}
        </button>
      </header>

      <div className={compressStyles.compressFileList}>
        {files.map(file => {
          const key = getFileKey(file);
          const analysis = analysesByFile.get(key);
          return (
            <div key={key} className={compressStyles.compressFileRow} data-testid="pdf-compress-file-row">
              <FileText className="size-5" aria-hidden="true" />
              <span>
                <strong>{file.name}</strong>
                <small>
                  {formatBytes(file.size)}
                  {analysis
                    ? ` · ${analysis.pageCount} página${analysis.pageCount === 1 ? "" : "s"} · ${getContentKindLabel(analysis)} · ${getColorModeLabel(
                        analysis.colorMode,
                      )} · ${getDetectedDpiLabel(analysis)}`
                    : null}
                </small>
              </span>
              <button type="button" disabled={busy || analyzing} aria-label={`Remover ${file.name}`} onClick={() => removeFile(key)}>
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function CompressProgress({ work }: { work: Model["run"]["work"] }) {
  return (
    <section className={shellStyles.processingPanel} data-testid="pdf-processing-panel" aria-live="polite">
      <div>
        <Loader2 className="size-5 animate-spin" aria-hidden="true" />
        <span>
          <strong>{work.detail}</strong>
          <small>Mantenha esta página aberta até concluir.</small>
        </span>
      </div>
      <div
        className={shellStyles.progressTrack}
        role="progressbar"
        aria-label={work.detail}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={work.progress}
      >
        <span style={{ width: `${work.progress}%` }} />
      </div>
      <b>{work.progress}%</b>
    </section>
  );
}

export function PdfCompressWorkspaceView({ dropzone, selection, analysis, options, run, result, messages }: Model) {
  const { files } = selection;
  const { error, setError, warning, setWarning } = messages;
  const { busy, work, jobId, processFiles } = run;
  return (
    <div className={`${shellStyles.workspace} ${compressStyles.compressionWorkspace}`} data-testid="pdf-compression-workspace">
      <header className={shellStyles.workspaceHeader}>
        <div className={shellStyles.workspaceTitle}>
          <Link href="/pdf" className={shellStyles.iconButton} title="Voltar">
            <ArrowLeft className="size-5" aria-hidden="true" />
            <span className="sr-only">Voltar às ferramentas</span>
          </Link>
          <div>
            <p className={shellStyles.eyebrow}>Comprimir PDF</p>
            <h1>Reduza arquivos sem perder legibilidade</h1>
          </div>
        </div>
      </header>

      <CompressDropzone {...dropzone} />

      {files.length > 0 && <PdfCompressSettingsView analysis={analysis} options={options} busy={busy} fileCount={files.length} />}

      {warning ? (
        <div className={`${shellStyles.alert} ${compressStyles.alert}`} data-testid="pdf-alert" role="status">
          {warning}
          <button type="button" onClick={() => setWarning(null)} aria-label="Fechar aviso">
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {error ? (
        <div className={`${shellStyles.alert} ${compressStyles.alert} ${shellStyles.alertDanger}`} data-testid="pdf-alert" role="alert">
          {error}
          <button type="button" onClick={() => setError(null)} aria-label="Fechar erro">
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {files.length ? (
        <CompressFiles
          selection={selection}
          analysis={analysis}
          busy={busy}
          hasSettings={Boolean(options.settings)}
          hasOutputs={Boolean(result.outputs.length)}
          processFiles={processFiles}
        />
      ) : null}

      {busy ? <CompressProgress work={work} /> : null}

      {result.outputs.length && jobId ? <PdfCompressResultsView result={result} work={work} jobId={jobId} settings={options.settings} /> : null}
    </div>
  );
}
