"use client";
// PERFECT_PDF_ADAPTIVE_V4_2
// PERFECT_PDF_FULL32_V2_2

import { PDF_COMPRESSION_PRESETS } from "@/lib/pdf/compression-policy";
import type { usePdfCompressWorkspaceController } from "./pdf-compress-workspace";

type Model = ReturnType<typeof usePdfCompressWorkspaceController>;
const DPI_OPTIONS = [72, 96, 120, 150, 200, 220, 300] as const;

function unchangedResultHint(settings: Model["settings"]): string | null {
  if (!settings) return null;
  const { method, preset, dpi } = settings;
  if (method === "LOSSLESS" || (preset !== "SCREEN" && dpi > PDF_COMPRESSION_PRESETS.SCREEN.dpi)) {
    return "Tente o perfil Compacto se a leitura continuar adequada.";
  }
  if (dpi > DPI_OPTIONS[0]) {
    return "Nas opções avançadas, tente uma resolução menor se a leitura continuar adequada.";
  }
  return null;
}

export function PdfCompressWorkspaceView({ model }: { model: Model }) {
  const { Archive, ArrowLeft, ChevronDown, COLOR_OPTIONS, Check, Download, FileSearch, FileText, Gauge, Link, Loader2, METHOD_OPTIONS, Minimize2, Palette, Printer, QUALITY_OPTIONS, ScanLine, ShieldCheck, SlidersHorizontal, Sparkles, Upload, X, analyses, analysisProgress, analysisSummary, analyzing, applyDocumentRecommendation, applyPreset, busy, error, files, formatBytes, getColorModeLabel, getContentKindLabel, getDetectedDpiLabel, getFileKey, getInputProps, getRootProps, inputBytes, isDragActive, jobId, outputBytes, outputs, processFiles, removeFile, savedPercent, setError, setWarning, settings, updateSettings, warning, work } = model;
  const presetLabel = analyzing
    ? "Analisando"
    : settings?.preset === "AUTOMATIC"
      ? "Automático"
      : settings?.preset
        ? QUALITY_OPTIONS.find((option) => option.value === settings.preset)?.label
        : settings
          ? "Personalizado"
          : "Análise indisponível";
  const PresetStatusIcon = settings?.preset === null ? SlidersHorizontal : Sparkles;
  return (
<div className="pdf-workspace">
      <header className="pdf-workspace__header">
        <div className="pdf-workspace__title">
          <Link href="/pdf" className="pdf-icon-button" title="Voltar">
            <ArrowLeft className="size-5" aria-hidden="true" />
            <span className="sr-only">Voltar às ferramentas</span>
          </Link>
          <div>
            <p className="pdf-eyebrow">Comprimir PDF</p>
            <h1>Reduza arquivos sem perder legibilidade</h1>
          </div>
        </div>
      </header>

      <div
        {...getRootProps({
          className: "pdf-dropzone pdf-dropzone--large",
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

      {files.length > 0 && <section className="pdf-compress-settings">
        <div className="pdf-compress-settings__heading">
          <div>
            <strong>Configuração da compactação</strong>
            <small>
              {analyzing
                ? `Analisando ${analysisProgress.completed} de ${analysisProgress.total}`
                : analyses.length
                  ? "Ajuste inicial calculado conforme o conteúdo enviado."
                  : "Confira o arquivo enviado e tente novamente."}
            </small>
          </div>
          <span className="pdf-compress-settings__status">
            <PresetStatusIcon className="size-3.5" aria-hidden="true" />
            {presetLabel}
          </span>
        </div>

        {analysisSummary && !analyzing ? (
          <div className="pdf-compression-detected" aria-live="polite">
            <div className="pdf-compression-detected__heading">
              <FileSearch className="size-5" aria-hidden="true" />
              <span>
                <strong>Detectado nos arquivos</strong>
                <small>
                  Amostra de {analysisSummary.sampledPages} de{" "}
                  {analysisSummary.pageCount} página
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
                    ? "Não se aplica a vetores"
                    : `${analysisSummary.sourceDpi} DPI`}
                </dd>
              </div>
            </dl>
          </div>
        ) : analyzing ? (
          <div className="pdf-compression-empty" aria-live="polite">
            <Loader2 className="size-5 animate-spin" aria-hidden="true" />
            <span>
              <strong>Lendo o conteúdo dos PDFs</strong>
              <small>
                Detectando páginas, imagens, tonalidade e resolução.
              </small>
            </span>
          </div>
        ) : (
          <div className="pdf-compression-empty">
            <FileSearch className="size-5" aria-hidden="true" />
            <span>
              <strong>Nenhuma configuração aplicada</strong>
              <small>
                A análise do documento é necessária para ajustar os controles.
              </small>
            </span>
          </div>
        )}

        {!analyzing && settings && <fieldset className="pdf-quality-control">
          <legend className="sr-only">Perfil de compactação</legend>
          <label
            data-active={settings.preset === "AUTOMATIC"}
            data-disabled={busy || !analyses.length}
          >
            <input
              className="sr-only"
              type="radio"
              name="compression-preset"
              value="AUTOMATIC"
              checked={settings.preset === "AUTOMATIC"}
              disabled={busy || !analyses.length}
              onChange={() => applyDocumentRecommendation(analyses)}
            />
            <span className="pdf-quality-control__title">
              <Sparkles className="size-4" aria-hidden="true" />
              <strong>Automático</strong>
            </span>
            <small>Escolhe conforme cada documento</small>
          </label>
          {QUALITY_OPTIONS.map((option) => {
            const OptionIcon =
              option.value === "SCREEN"
                ? Minimize2
                : option.value === "PRINT"
                  ? Printer
                  : Gauge;
            return (
              <label
                key={option.value}
                data-active={settings.preset === option.value}
                data-disabled={busy}
              >
                <input
                  className="sr-only"
                  type="radio"
                  name="compression-preset"
                  value={option.value}
                  checked={settings.preset === option.value}
                  disabled={busy}
                  onChange={() => applyPreset(option.value)}
                />
                <span className="pdf-quality-control__title">
                  <OptionIcon className="size-4" aria-hidden="true" />
                  <strong>{option.label}</strong>
                </span>
                <small>{option.description}</small>
              </label>
            );
          })}
          {settings.preset === null ? (
            <div className="pdf-quality-control__custom" aria-live="polite">
              <span className="pdf-quality-control__title">
                <SlidersHorizontal className="size-4" aria-hidden="true" />
                <strong>Personalizado</strong>
              </span>
              <small>Alterações manuais aplicadas</small>
            </div>
          ) : null}
        </fieldset>}

        {!analyzing && settings ? (
          <>
            <details className="pdf-compression-advanced">
              <summary>
                <span>
                  <SlidersHorizontal className="size-4" aria-hidden="true" />
                  <span>
                    <strong>Opções avançadas</strong>
                    <small>DPI, tonalidade, qualidade e método</small>
                  </span>
                </span>
                <span
                  className="pdf-compression-advanced__state"
                  data-custom={settings.preset === null}
                >
                  {settings.preset === null ? "Personalizado" : "Opcional"}
                  <ChevronDown className="size-4" aria-hidden="true" />
                </span>
              </summary>
              <div className="pdf-compression-options">
              <fieldset className="pdf-compression-option pdf-compression-option--wide">
                <legend>
                  <Minimize2 className="size-4" aria-hidden="true" />
                  Tipo de compactação
                </legend>
                <div className="pdf-compression-methods">
                  {METHOD_OPTIONS.map((option) => {
                    const MethodIcon =
                      option.value === "AUTO"
                        ? Sparkles
                        : option.value === "LOSSLESS"
                          ? ShieldCheck
                          : ScanLine;
                    return (
                      <label
                        key={option.value}
                        data-active={settings.method === option.value}
                      >
                        <input
                          className="sr-only"
                          type="radio"
                          name="compression-method"
                          value={option.value}
                          checked={settings.method === option.value}
                          disabled={busy}
                          onChange={() =>
                            updateSettings({ method: option.value })
                          }
                        />
                        <span className="pdf-compression-methods__title">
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
                className="pdf-compression-option pdf-compression-option--wide"
                disabled={busy || settings.method === "LOSSLESS"}
              >
                <legend>
                  <Palette className="size-4" aria-hidden="true" />
                  Tratamento de cor
                </legend>
                <div className="pdf-color-mode-control">
                  {COLOR_OPTIONS.map((option) => (
                    <label
                      key={option.value}
                      data-active={settings.colorMode === option.value}
                    >
                      <input
                        className="sr-only"
                        type="radio"
                        name="compression-color-mode"
                        value={option.value}
                        checked={settings.colorMode === option.value}
                        onChange={() =>
                          updateSettings({ colorMode: option.value })
                        }
                      />
                      <span
                        className="pdf-color-swatch"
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

              <label className="pdf-compression-option">
                <span>
                  <ScanLine className="size-4" aria-hidden="true" />
                  Resolução
                </span>
                <select
                  value={settings.dpi}
                  disabled={busy || settings.method === "LOSSLESS"}
                  onChange={(event) =>
                    updateSettings({ dpi: Number(event.target.value) })
                  }
                >
                  {DPI_OPTIONS.map((dpi) => (
                    <option key={dpi} value={dpi}>
                      {dpi} DPI
                    </option>
                  ))}
                </select>
                <small>Menos DPI reduz mais; 150 DPI mantém boa leitura.</small>
              </label>

              {settings.colorMode === "MONOCHROME" ? (
                <label className="pdf-compression-option">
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
                    onChange={(event) =>
                      updateSettings({
                        monochromeThreshold: Number(event.target.value),
                      })
                    }
                  />
                  <small>Valores maiores deixam mais áreas em preto.</small>
                </label>
              ) : (
                <label className="pdf-compression-option">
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
                    onChange={(event) =>
                      updateSettings({
                        imageQuality: Number(event.target.value),
                      })
                    }
                  />
                  <small>
                    Entre 65% e 80% costuma equilibrar tamanho e nitidez.
                  </small>
                </label>
              )}
              </div>
            </details>

            <div
              className="pdf-compression-summary"
              data-method={settings.method}
            >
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
                      : `Imagens: alvo de ${settings.dpi} DPI. Tratamento solicitado: ${COLOR_OPTIONS.find((option) => option.value === settings.colorMode)?.label}. Mantém texto pesquisável.`
                    : `Alvo: ${settings.dpi} DPI · ${
                        COLOR_OPTIONS.find(
                          (option) => option.value === settings.colorMode,
                        )?.label
                      } · ${
                        settings.colorMode === "MONOCHROME"
                          ? `corte do preto ${settings.monochromeThreshold}`
                          : `qualidade ${settings.imageQuality}%`
                      }. Texto pesquisável e estrutura serão preservados quando possível.`}
              </small>
            </div>
          </>
        ) : null}
      </section>}

      {warning ? (
        <div className="pdf-alert" role="status">
          {warning}
          <button type="button" onClick={() => setWarning(null)} title="Fechar">
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {error ? (
        <div className="pdf-alert pdf-alert--danger" role="alert">
          {error}
          <button type="button" onClick={() => setError(null)} title="Fechar">
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {files.length ? (
        <section className="pdf-compress-files">
          <header>
            <div>
              <strong>
                {files.length} arquivo{files.length === 1 ? "" : "s"}
              </strong>
              <small>{formatBytes(inputBytes)} no total</small>
            </div>
            <button
              type="button"
              className="pdf-primary-button"
              disabled={
                busy || analyzing || !settings
              }
              onClick={() => void processFiles()}
            >
              {busy || analyzing ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <Minimize2 className="size-4" aria-hidden="true" />
              )}
              {analyzing
                ? "Analisando"
                : busy
                  ? "Compactando arquivos"
                  : outputs.length ? "Comprimir novamente" : "Comprimir arquivos"}
            </button>
          </header>

          <div className="pdf-compress-file-list">
            {files.map((file) => (
              <div key={getFileKey(file)} className="pdf-compress-file-row">
                <FileText className="size-5" aria-hidden="true" />
                <span>
                  <strong>{file.name}</strong>
                  <small>
                    {formatBytes(file.size)}
                    {(() => {
                      const analysis = analyses.find(
                        (item) => item.fileKey === getFileKey(file),
                      );
                      if (!analysis) return "";
                      return ` · ${analysis.pageCount} página${
                        analysis.pageCount === 1 ? "" : "s"
                      } · ${getContentKindLabel(analysis)} · ${getColorModeLabel(
                        analysis.colorMode,
                      )} · ${getDetectedDpiLabel(analysis)}`;
                    })()}
                  </small>
                </span>
                <button
                  type="button"
                  disabled={busy || analyzing}
                  title={`Remover ${file.name}`}
                  onClick={() => removeFile(getFileKey(file))}
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {busy ? (
        <section className="pdf-processing-panel" aria-live="polite">
          <div>
            <Loader2 className="size-5 animate-spin" aria-hidden="true" />
            <span>
              <strong>{work.detail}</strong>
              <small>Mantenha esta página aberta até concluir.</small>
            </span>
          </div>
          <div
            className="pdf-progress-track"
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
        <section className="pdf-output-panel">
          <div className="pdf-output-panel__heading">
            <span>
              <Check className="size-5" aria-hidden="true" />
            </span>
            <div>
              <strong>
                {work.phase === "PARTIAL"
                  ? "Alguns arquivos foram compactados"
                  : work.phase === "UNCHANGED"
                    ? "Nenhuma redução segura foi obtida"
                    : "Compactação concluída com sucesso"}
              </strong>
              <small>
                {work.phase === "UNCHANGED"
                  ? `Mantivemos o original para evitar perda de qualidade · ${formatBytes(outputBytes)}`
                  : savedPercent > 0
                    ? `${savedPercent}% menor · ${formatBytes(outputBytes)}`
                    : `Sem redução mensurável · ${formatBytes(outputBytes)}`}
              </small>
            </div>
          </div>
          {work.phase === "UNCHANGED" ? (
            <p className="text-sm app-text-muted" role="status">
              O original está disponível abaixo. {unchangedResultHint(settings)}{" "}
              Confira o motivo nos detalhes de cada arquivo.
            </p>
          ) : null}
          <div className="pdf-output-list">
            {outputs.map((output) => {
              const originalSize = Number(
                output.metadata?.compression?.sourceSizeBytes ?? 0,
              );
              const outputSize = Number(output.sizeBytes);
              const reduction =
                originalSize > 0
                  ? Math.round((1 - outputSize / originalSize) * 100)
                  : 0;
              const compression = output.metadata?.compression;
              return (
                <div key={output.id} className="min-w-0">
                  <a
                    href={`/api/pdf/jobs/${jobId}/outputs/${output.id}`}
                    className="pdf-output-row"
                  >
                  <span>
                    <strong>{output.originalName}</strong>
                    <small>
                      {originalSize ? `${formatBytes(originalSize)} → ` : ""}
                      {formatBytes(outputSize)}
                      {compression?.outcome === "UNCHANGED"
                        ? " · original preservado"
                        : reduction > 0
                          ? ` · ${reduction}% menor`
                          : ""}
                    </small>
                    {compression?.preservation?.semanticValidated ? (
                      <small>Estruturas verificadas; aparência conferida em até 5 páginas.</small>
                    ) : null}
                    {compression?.requested &&
                    (compression.strategy === "STRUCTURAL" || compression.strategy === "SKIP") ? (
                      <small>Ajustes visuais não aplicados; conteúdo original preservado.</small>
                    ) : null}
                  </span>
                  <Download className="size-4" aria-hidden="true" />
                  </a>
                  {compression ? (
                  <details className="mt-1 rounded-xl border app-border p-3 text-xs app-text-muted">
                    <summary className="cursor-pointer font-semibold">
                      Detalhes técnicos da compactação
                      <span className="sr-only"> de {output.originalName}</span>
                    </summary>
                    <div className="mt-2 grid gap-2">
                    {compression.strategy ? <small>Método: {compression.strategy}</small> : null}
                    {compression?.planReason ? (
                      <small>{compression.planReason}</small>
                    ) : null}
                    {compression?.notApplied?.length ? (
                      <small>
                        Não aplicado: {compression.notApplied.join(", ")}
                      </small>
                    ) : null}
                    {compression?.preservation?.semanticValidated ? (
                      <small>
                        Comparação de texto/OCR, links, formulários, marcadores
                        e metadados concluída. A conferência visual foi feita
                        em uma amostra de até 5 páginas.
                      </small>
                    ) : null}
                    {compression?.selectedCandidate ? (
                      <small>
                        Motor efetivo: {compression.selectedCandidate.engine ?? "—"}
                        {compression.selectedCandidate.encoding
                          ? ` · ${compression.selectedCandidate.encoding}`
                          : ""}
                        {compression.selectedCandidate.dpi
                          ? ` · ${compression.selectedCandidate.dpi} DPI`
                          : ""}
                        {compression.selectedCandidate.lossy
                          ? " · transformação visual"
                          : " · otimização preservadora"}
                      </small>
                    ) : null}
                    {compression?.applied ? (
                      <small>
                        Aplicado: {compression.applied.dpi ?? "—"} DPI ·{" "}
                        {compression.applied.colorMode
                          ? getColorModeLabel(compression.applied.colorMode)
                          : "tonalidade preservada"}
                        {compression.applied.imageQuality &&
                        compression.selectedCandidate?.encoding === "JPEG"
                          ? ` · JPEG ${compression.applied.imageQuality}%`
                          : ""}
                        {compression.analysis?.hasOcrLayer
                          ? compression.textLayerPreserved
                            ? " · OCR preservado"
                            : " · OCR não preservado"
                          : ""}
                      </small>
                    ) : compression?.requested &&
                      (compression.strategy === "STRUCTURAL" ||
                        compression.strategy === "SKIP") ? (
                      <small>
                        Ajustes visuais não aplicados nesta estratégia; estrutura
                        original preservada.
                      </small>
                    ) : null}
                    </div>
                  </details>
                  ) : null}
                </div>
              );
            })}
          </div>
          {outputs.length > 1 ? (
            <a
              href={`/api/pdf/jobs/${jobId}/outputs/zip`}
              className="pdf-secondary-button"
            >
              <Archive className="size-4" aria-hidden="true" />
              Baixar todos em ZIP
            </a>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
