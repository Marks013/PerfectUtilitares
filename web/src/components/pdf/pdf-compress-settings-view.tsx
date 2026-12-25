"use client";

import { ChevronDown, FileSearch, Gauge, Loader2, Minimize2, Palette, Printer, ScanLine, ShieldCheck, SlidersHorizontal, Sparkles } from "lucide-react";
import type { usePdfCompressWorkspaceController } from "./use-pdf-compress-workspace";
import { COLOR_OPTIONS, DPI_OPTIONS, getColorModeLabel, METHOD_OPTIONS, QUALITY_OPTIONS } from "./pdf-compress-workspace-model";
import compressStyles from "./styles/compress.module.css";

type Model = ReturnType<typeof usePdfCompressWorkspaceController>;
type Ready = { settings: NonNullable<Model["options"]["settings"]>; busy: boolean };

function DetectedContent({ analysisSummary, analyzing, fileCount }: Pick<Model["analysis"], "analysisSummary" | "analyzing"> & { fileCount: number }) {
  return analysisSummary && !analyzing ? (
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
              : `${analysisSummary.sourceDpi} DPI${fileCount > 1 ? " · referência do lote" : ""}`}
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
  );
}

function QualityControl({
  settings,
  busy,
  analyses,
  applyDocumentRecommendation,
  applyPreset,
}: Ready & Pick<Model["analysis"], "analyses"> & Pick<Model["options"], "applyDocumentRecommendation" | "applyPreset">) {
  return (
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
  );
}

function AdvancedOptions({ settings, busy, updateSettings }: Ready & Pick<Model["options"], "updateSettings">) {
  return (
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

          <fieldset className={`${compressStyles.compressionOption} ${compressStyles.compressionOptionWide}`} disabled={busy || settings.method === "LOSSLESS"}>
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
  );
}

export function PdfCompressSettingsView({
  analysis: { analyses, analysisProgress, analysisSummary, analyzing },
  options: { settings, applyPreset, applyDocumentRecommendation, updateSettings },
  busy,
  fileCount,
}: Pick<Model, "analysis" | "options"> & { busy: boolean; fileCount: number }) {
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
  return (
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

      <DetectedContent analysisSummary={analysisSummary} analyzing={analyzing} fileCount={fileCount} />

      {!analyzing && settings && (
        <QualityControl
          settings={settings}
          busy={busy}
          analyses={analyses}
          applyDocumentRecommendation={applyDocumentRecommendation}
          applyPreset={applyPreset}
        />
      )}

      {!analyzing && settings ? <AdvancedOptions settings={settings} busy={busy} updateSettings={updateSettings} /> : null}
    </section>
  );
}
