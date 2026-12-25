"use client";
// PERFECT_PDF_ADAPTIVE_V4_2
// PERFECT_PDF_FULL32_V2_2

import {
  Archive,
  ArrowLeft,
  Check,
  ChevronDown,
  Download,
  FileSearch,
  FileText,
  Gauge,
  Loader2,
  Minimize2,
  Palette,
  Printer,
  ScanLine,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import Link from "next/link";
import { PDF_COMPRESSION_PRESETS } from "@/lib/pdf/compression-policy";
import type { usePdfCompressWorkspaceController } from "./use-pdf-compress-workspace";
import {
  COLOR_OPTIONS,
  formatBytes,
  getColorModeLabel,
  getContentKindLabel,
  getDetectedDpiLabel,
  getFileKey,
  METHOD_OPTIONS,
  type PdfOutput,
  QUALITY_OPTIONS,
} from "./pdf-compress-workspace-model";
import compressStyles from "./styles/compress.module.css";
import shellStyles from "./styles/shell.module.css";
import { Button } from "@/components/ui/button";

type Model = ReturnType<typeof usePdfCompressWorkspaceController>;
const DPI_OPTIONS = [72, 96, 120, 150, 200, 220, 300] as const;

function unchangedResultHint(output: PdfOutput, settings: Model["settings"]): string | null {
  const compression = output.metadata?.compression;
  const profile = compression?.analysis;
  if (!settings || compression?.outcome !== "UNCHANGED" || !profile?.sourceDpi || profile.contentKind === "VECTOR") return null;
  const method = compression.requested?.method ?? settings.method;
  const profileUsed = compression.requested?.quality ?? settings.preset;
  if (method === "LOSSLESS" || (profileUsed === "AUTOMATIC" && !settings.userOverrides.dpi)) return null;
  const currentLimit = Math.min(profile.sourceDpi, compression.requested?.dpi ?? settings.dpi);
  const smaller = DPI_OPTIONS.filter(dpi => dpi < currentLimit).at(-1);
  if (!smaller) return null;
  if ((profileUsed === "BALANCED" || profileUsed === "PRINT") && currentLimit > PDF_COMPRESSION_PRESETS.SCREEN.dpi) {
    return "Se precisar reduzir mais, experimente o perfil Compacto e confira a legibilidade.";
  }
  return `Se precisar reduzir mais, tente ${smaller} DPI nas opções avançadas e confira a legibilidade.`;
}

export function PdfCompressWorkspaceView({ model }: { model: Model }) {
  const {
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
  } = model;
  const presetLabel = analyzing
    ? "Analisando"
    : settings?.preset === "AUTOMATIC"
      ? "Automático"
      : settings?.preset
        ? QUALITY_OPTIONS.find(option => option.value === settings.preset)?.label
        : settings
          ? "Personalizado"
          : "Análise indisponível";
  const PresetStatusIcon = settings?.preset === null ? SlidersHorizontal : Sparkles;
  const analysesByFile = new Map(analyses.map(analysis => [analysis.fileKey, analysis]));
  const resultCounts = outputs.reduce(
    (counts, output) => {
      const compression = output.metadata?.compression;
      if (compression?.outcome === "COMPRESSED") counts.compressed++;
      if (compression?.outcome === "UNCHANGED") counts.unchanged++;
      if (Number(compression?.sourceSizeBytes) > 0) counts.knownSourceSize++;
      return counts;
    },
    { compressed: 0, unchanged: 0, knownSourceSize: 0 },
  );
  const partialResult = work.phase === "PARTIAL";
  const batchResult = partialResult || outputs.length > 1;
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

      {files.length > 0 && (
        <section className={compressStyles.compressSettings} data-testid="pdf-compress-settings">
          <div className={compressStyles.compressSettingsHeading}>
            <div>
              <strong>Configuração da compactação</strong>
              <small>
                {analyzing
                  ? `Analisando ${analysisProgress?.completed} de ${analysisProgress?.total}`
                  : analyses.length
                    ? "Ajuste inicial calculado conforme o conteúdo enviado."
                    : "Confira o arquivo enviado e tente novamente."}
              </small>
            </div>
            <span data-testid="pdf-compress-settings__status">
              <PresetStatusIcon className="size-3.5" aria-hidden="true" />
              {presetLabel}
            </span>
          </div>

          {analysisSummary && !analyzing ? (
            <div className={compressStyles.compressionDetected} aria-live="polite">
              <div className={compressStyles.compressionDetectedHeading}>
                <FileSearch className="size-5" aria-hidden="true" />
                <span>
                  <strong>Detectado nos arquivos</strong>
                  <small>
                    Amostra de {analysisSummary.sampledPages} de {analysisSummary.pageCount} página
                    {analysisSummary.pageCount === 1 ? "" : "s"}
                  </small>
                </span>
              </div>
              <dl>
                <div>
                  <dt>Conteúdo</dt>
                  <dd>{analysisSummary.contentKind}</dd>
                </div>
                <div>
                  <dt>Tonalidade</dt>
                  <dd>{getColorModeLabel(analysisSummary.colorMode)}</dd>
                </div>
                <div>
                  <dt>Resolução estimada</dt>
                  <dd>
                    {analysisSummary.sourceDpi === null
                      ? "Sem resolução de imagem estimada"
                      : `${analysisSummary.sourceDpi} DPI${files.length > 1 ? " · referência do lote" : ""}`}
                  </dd>
                </div>
              </dl>
            </div>
          ) : analyzing ? (
            <div className={compressStyles.compressionEmpty} aria-live="polite">
              <Loader2 className="size-5 animate-spin" aria-hidden="true" />
              <span>
                <strong>Lendo o conteúdo dos PDFs</strong>
                <small>Detectando páginas, imagens, tonalidade e resolução.</small>
              </span>
            </div>
          ) : (
            <div className={compressStyles.compressionEmpty}>
              <FileSearch className="size-5" aria-hidden="true" />
              <span>
                <strong>Nenhuma configuração aplicada</strong>
                <small>A análise do documento é necessária para ajustar os controles.</small>
              </span>
            </div>
          )}

          {!analyzing && settings && (
            <fieldset className={compressStyles.qualityControl} data-testid="pdf-quality-control">
              <legend className="sr-only">Perfil de compactação</legend>
              <label data-active={settings.preset === "AUTOMATIC"} data-disabled={busy || !analyses.length}>
                <input
                  className="sr-only"
                  type="radio"
                  name="compression-preset"
                  value="AUTOMATIC"
                  checked={settings.preset === "AUTOMATIC"}
                  disabled={busy || !analyses.length}
                  onChange={() => applyDocumentRecommendation(analyses)}
                />
                <span className={compressStyles.qualityControlTitle}>
                  <Sparkles className="size-4" aria-hidden="true" />
                  <strong>Automático</strong>
                </span>
                <small>Escolhe conforme cada documento</small>
              </label>
              {QUALITY_OPTIONS.map(option => {
                const OptionIcon = option.value === "SCREEN" ? Minimize2 : option.value === "PRINT" ? Printer : Gauge;
                return (
                  <label key={option.value} data-active={settings.preset === option.value} data-disabled={busy}>
                    <input
                      className="sr-only"
                      type="radio"
                      name="compression-preset"
                      value={option.value}
                      checked={settings.preset === option.value}
                      disabled={busy}
                      onChange={() => applyPreset(option.value)}
                    />
                    <span className={compressStyles.qualityControlTitle}>
                      <OptionIcon className="size-4" aria-hidden="true" />
                      <strong>{option.label}</strong>
                    </span>
                    <small>{option.description}</small>
                  </label>
                );
              })}
              {settings.preset === null ? (
                <div className={compressStyles.qualityControlCustom} aria-live="polite">
                  <span className={compressStyles.qualityControlTitle}>
                    <SlidersHorizontal className="size-4" aria-hidden="true" />
                    <strong>Personalizado</strong>
                  </span>
                  <small>Alterações manuais aplicadas</small>
                </div>
              ) : null}
            </fieldset>
          )}

          {!analyzing && settings ? (
            <>
              <details className={compressStyles.compressionAdvanced} data-testid="pdf-compression-advanced">
                <summary>
                  <span>
                    <SlidersHorizontal className="size-4" aria-hidden="true" />
                    <span>
                      <strong>Opções avançadas</strong>
                      <small>DPI, tonalidade, qualidade e método</small>
                    </span>
                  </span>
                  <span className={compressStyles.compressionAdvancedState} data-custom={settings.preset === null}>
                    {settings.preset === null ? "Personalizado" : "Opcional"}
                    <ChevronDown className="size-4" aria-hidden="true" />
                  </span>
                </summary>
                <div className={compressStyles.compressionOptions}>
                  <fieldset className={`${compressStyles.compressionOption} ${compressStyles.compressionOptionWide}`}>
                    <legend>
                      <Minimize2 className="size-4" aria-hidden="true" />
                      Tipo de compactação
                    </legend>
                    <div className={compressStyles.compressionMethods}>
                      {METHOD_OPTIONS.map(option => {
                        const MethodIcon = option.value === "AUTO" ? Sparkles : option.value === "LOSSLESS" ? ShieldCheck : ScanLine;
                        return (
                          <label key={option.value} data-active={settings.method === option.value}>
                            <input
                              className="sr-only"
                              type="radio"
                              name="compression-method"
                              value={option.value}
                              checked={settings.method === option.value}
                              disabled={busy}
                              onChange={() => updateSettings({ method: option.value })}
                            />
                            <span className={compressStyles.compressionMethodsTitle}>
                              <MethodIcon className="size-4" aria-hidden="true" />
                              <strong>{option.label}</strong>
                            </span>
                            <small>{option.description}</small>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>

                  <fieldset
                    className={`${compressStyles.compressionOption} ${compressStyles.compressionOptionWide}`}
                    disabled={busy || settings.method === "LOSSLESS"}
                  >
                    <legend>
                      <Palette className="size-4" aria-hidden="true" />
                      Tratamento de cor
                    </legend>
                    <div className={compressStyles.colorModeControl}>
                      {COLOR_OPTIONS.map(option => (
                        <label key={option.value} data-active={settings.colorMode === option.value}>
                          <input
                            className="sr-only"
                            type="radio"
                            name="compression-color-mode"
                            value={option.value}
                            checked={settings.colorMode === option.value}
                            onChange={() => updateSettings({ colorMode: option.value })}
                          />
                          <span
                            className={compressStyles.colorSwatch}
                            data-color={option.value === "KEEP_DETECTED" ? "detected" : option.value.toLowerCase()}
                            aria-hidden="true"
                          />
                          <span>
                            <strong>{option.label}</strong>
                            <small>{option.description}</small>
                          </span>
                        </label>
                      ))}
                    </div>
                  </fieldset>

                  <label className={compressStyles.compressionOption}>
                    <span>
                      <ScanLine className="size-4" aria-hidden="true" />
                      Resolução
                    </span>
                    <select
                      value={settings.dpi}
                      disabled={busy || settings.method === "LOSSLESS"}
                      onChange={event => updateSettings({ dpi: Number(event.target.value) })}
                    >
                      {DPI_OPTIONS.map(dpi => (
                        <option key={dpi} value={dpi}>
                          {dpi} DPI
                        </option>
                      ))}
                    </select>
                    <small>
                      {settings.method === "LOSSLESS"
                        ? "O modo sem perdas não altera a resolução."
                        : settings.preset === "AUTOMATIC" && !settings.userOverrides.dpi
                          ? "O Automático escolhe por arquivo. Se você alterar este valor, ele vira um alvo comum para as imagens do lote."
                          : "Um DPI menor pode reduzir o tamanho, mas também a nitidez. Confira textos pequenos e gráficos."}
                    </small>
                  </label>

                  {settings.colorMode === "MONOCHROME" ? (
                    <label className={compressStyles.compressionOption}>
                      <span>
                        <Gauge className="size-4" aria-hidden="true" />
                        Corte do preto
                        <b>{settings.monochromeThreshold}</b>
                      </span>
                      <input
                        type="range"
                        min={64}
                        max={224}
                        step={4}
                        value={settings.monochromeThreshold}
                        disabled={busy || settings.method === "LOSSLESS"}
                        onChange={event =>
                          updateSettings({
                            monochromeThreshold: Number(event.target.value),
                          })
                        }
                      />
                      <small>Valores maiores deixam mais áreas em preto.</small>
                    </label>
                  ) : (
                    <label className={compressStyles.compressionOption}>
                      <span>
                        <Gauge className="size-4" aria-hidden="true" />
                        Qualidade JPEG
                        <b>{settings.imageQuality}%</b>
                      </span>
                      <input
                        type="range"
                        min={35}
                        max={95}
                        step={1}
                        value={settings.imageQuality}
                        disabled={busy || settings.method === "LOSSLESS"}
                        onChange={event =>
                          updateSettings({
                            imageQuality: Number(event.target.value),
                          })
                        }
                      />
                      <small>Entre 65% e 80% costuma equilibrar tamanho e nitidez.</small>
                    </label>
                  )}
                </div>
              </details>

              <div className={compressStyles.compressionSummary} data-testid="pdf-compression-summary" data-method={settings.method}>
                <strong>
                  {settings.method === "LOSSLESS"
                    ? "Conteúdo original preservado"
                    : settings.method === "AUTO"
                      ? "Estratégia automática por conteúdo"
                      : "Recompressão visual quando segura"}
                </strong>
                <small>
                  {settings.method === "LOSSLESS"
                    ? "Mantém texto pesquisável, elementos gráficos e imagens originais."
                    : settings.method === "AUTO"
                      ? settings.preset === "AUTOMATIC"
                        ? "O servidor analisa cada PDF do lote. Só os ajustes avançados que você alterar são comuns a todos."
                        : settings.colorMode === "KEEP_DETECTED"
                          ? `Imagens: alvo de ${settings.dpi} DPI e qualidade JPEG de ${settings.imageQuality}%. Mantém texto pesquisável e não força conversão de cor.`
                          : `Imagens: alvo de ${settings.dpi} DPI. Tratamento solicitado: ${COLOR_OPTIONS.find(option => option.value === settings.colorMode)?.label}. Mantém texto pesquisável.`
                      : `Alvo: ${settings.dpi} DPI · ${COLOR_OPTIONS.find(option => option.value === settings.colorMode)?.label} · ${
                          settings.colorMode === "MONOCHROME" ? `corte do preto ${settings.monochromeThreshold}` : `qualidade ${settings.imageQuality}%`
                        }. Texto pesquisável e estrutura serão preservados quando possível.`}
                </small>
              </div>
            </>
          ) : null}
        </section>
      )}

      {warning ? (
        <div className={`${shellStyles.alert} ${compressStyles.alert}`} data-testid="pdf-alert" role="status">
          {warning}
          <Button variant="plain" type="button" onClick={() => setWarning(null)} aria-label="Fechar aviso">
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>
      ) : null}
      {error ? (
        <div className={`${shellStyles.alert} ${compressStyles.alert} ${shellStyles.alertDanger}`} data-testid="pdf-alert" role="alert">
          {error}
          <Button variant="plain" type="button" onClick={() => setError(null)} aria-label="Fechar erro">
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      {files.length ? (
        <section className={compressStyles.compressFiles} data-testid="pdf-compress-files">
          <header>
            <div>
              <strong>
                {files.length} arquivo{files.length === 1 ? "" : "s"}
              </strong>
              <small>{formatBytes(inputBytes)} no total</small>
            </div>
            <Button
              variant="plain"
              type="button"
              className={compressStyles.primaryButton}
              data-testid="pdf-primary-button"
              disabled={busy || analyzing || !settings}
              onClick={processFiles}
            >
              {busy || analyzing ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Minimize2 className="size-4" aria-hidden="true" />}
              {analyzing ? "Analisando" : busy ? "Compactando arquivos" : outputs.length ? "Comprimir novamente" : "Comprimir arquivos"}
            </Button>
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
                  <Button variant="plain" type="button" disabled={busy || analyzing} aria-label={`Remover ${file.name}`} onClick={() => removeFile(key)}>
                    <X className="size-4" aria-hidden="true" />
                  </Button>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {busy ? (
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
      ) : null}

      {outputs.length && jobId ? (
        <section
          className={`${shellStyles.outputPanel} ${compressStyles.outputPanel} ${compressStyles.compressionResult}`}
          data-testid="pdf-output-panel"
          aria-labelledby="pdf-compression-result-title"
        >
          <div className={shellStyles.outputPanelHeading} role="status" data-partial={partialResult}>
            <span>{partialResult ? <X className="size-5" aria-hidden="true" /> : <Check className="size-5" aria-hidden="true" />}</span>
            <div>
              <h2 id="pdf-compression-result-title">
                {partialResult
                  ? "Lote concluído com falhas"
                  : work.phase === "UNCHANGED"
                    ? "Nenhuma redução segura foi obtida"
                    : resultCounts.unchanged > 0
                      ? "Lote concluído com originais preservados"
                      : "Compactação concluída com sucesso"}
              </h2>
              <small>
                {work.phase === "UNCHANGED"
                  ? `${formatBytes(outputBytes)} · ${outputs.length === 1 ? "original disponível" : "originais disponíveis"}`
                  : resultCounts.knownSourceSize !== outputs.length
                    ? `${formatBytes(outputBytes)} · comparação de tamanho indisponível`
                    : savedPercent > 0
                      ? `${savedPercent}% menor${batchResult ? " nos arquivos disponíveis" : ""} · ${formatBytes(outputBytes)}`
                      : `Sem redução mensurável · ${formatBytes(outputBytes)}`}
              </small>
              {batchResult && resultCounts.compressed + resultCounts.unchanged > 0 && (
                <small>
                  Com redução: {resultCounts.compressed} · Originais: {resultCounts.unchanged}
                </small>
              )}
            </div>
          </div>
          {work.phase === "UNCHANGED" ? (
            <p className="text-sm app-text-muted">
              {outputs.length === 1 ? "O original está disponível abaixo." : "Os originais estão disponíveis abaixo."} Confira o motivo em cada arquivo.
            </p>
          ) : null}
          <div className={shellStyles.outputList}>
            {outputs.map(output => {
              const originalSize = Number(output.metadata?.compression?.sourceSizeBytes ?? 0);
              const outputSize = Number(output.sizeBytes);
              const reduction = originalSize > 0 ? Math.round((1 - outputSize / originalSize) * 100) : 0;
              const compression = output.metadata?.compression;
              const hint = unchangedResultHint(output, settings);
              return (
                <div key={output.id} className="min-w-0">
                  <a href={`/api/pdf/jobs/${jobId}/outputs/${output.id}`} className={`${shellStyles.outputRow} ${compressStyles.outputRow}`}>
                    <span>
                      <strong>{output.originalName}</strong>
                      <small>
                        {originalSize ? `${formatBytes(originalSize)} → ` : ""}
                        {formatBytes(outputSize)}
                        {compression?.outcome === "UNCHANGED" ? " · original preservado" : reduction > 0 ? ` · ${reduction}% menor` : ""}
                      </small>
                      {compression?.preservation?.semanticValidated ? <small>Estruturas verificadas; aparência conferida em até 5 páginas.</small> : null}
                      {compression?.requested && (compression.strategy === "STRUCTURAL" || compression.strategy === "SKIP") ? (
                        <small>Ajustes visuais não aplicados.</small>
                      ) : null}
                    </span>
                    <span className="sr-only">{compression?.outcome === "UNCHANGED" ? "Baixar arquivo original" : "Baixar arquivo resultante"}</span>
                    <Download className="size-4" aria-hidden="true" />
                  </a>
                  {compression?.outcome === "UNCHANGED" && (compression.planReason || hint) && (
                    <p className={compressStyles.compressionResultAdvice}>
                      {compression.planReason}
                      {compression.planReason && hint ? " " : null}
                      {hint}
                    </p>
                  )}
                  {compression ? (
                    <details className="mt-1 rounded-xl border app-border p-3 text-xs app-text-muted">
                      <summary className="cursor-pointer font-semibold">
                        Detalhes técnicos da compactação
                        <span className="sr-only"> de {output.originalName}</span>
                      </summary>
                      <div className="mt-2 grid gap-2">
                        {compression.strategy ? <small>Método: {compression.strategy}</small> : null}
                        {compression.planReason && compression.outcome !== "UNCHANGED" ? <small>{compression.planReason}</small> : null}
                        {compression?.notApplied?.length ? <small>Não aplicado: {compression.notApplied.join(", ")}</small> : null}
                        {compression?.preservation?.semanticValidated ? (
                          <small>
                            Comparação de texto/OCR, links, formulários, marcadores e metadados concluída. A conferência visual foi feita em uma amostra de até
                            5 páginas.
                          </small>
                        ) : null}
                        {compression?.selectedCandidate ? (
                          <small>
                            Motor efetivo: {compression.selectedCandidate.engine ?? "—"}
                            {compression.selectedCandidate.encoding ? ` · ${compression.selectedCandidate.encoding}` : ""}
                            {compression.selectedCandidate.dpi ? ` · ${compression.selectedCandidate.dpi} DPI` : ""}
                            {compression.selectedCandidate.lossy ? " · transformação visual" : " · otimização preservadora"}
                          </small>
                        ) : null}
                        {compression?.applied ? (
                          <small>
                            Aplicado: {compression.applied.dpi ?? "—"} DPI ·{" "}
                            {compression.applied.colorMode ? getColorModeLabel(compression.applied.colorMode) : "tonalidade preservada"}
                            {compression.applied.imageQuality && compression.selectedCandidate?.encoding === "JPEG"
                              ? ` · JPEG ${compression.applied.imageQuality}%`
                              : ""}
                            {compression.analysis?.hasOcrLayer ? (compression.textLayerPreserved ? " · OCR preservado" : " · OCR não preservado") : ""}
                          </small>
                        ) : compression?.requested && (compression.strategy === "STRUCTURAL" || compression.strategy === "SKIP") ? (
                          <small>Ajustes visuais não aplicados nesta estratégia; estrutura original preservada.</small>
                        ) : null}
                      </div>
                    </details>
                  ) : null}
                </div>
              );
            })}
          </div>
          {outputs.length > 1 ? (
            <a href={`/api/pdf/jobs/${jobId}/outputs/zip`} className={shellStyles.secondaryButton}>
              <Archive className="size-4" aria-hidden="true" />
              Baixar todos em ZIP
            </a>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
