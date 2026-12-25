"use client";

import { Archive, Check, Download, X } from "lucide-react";
import { PDF_COMPRESSION_PRESETS } from "@/lib/pdf/compression-policy";
import type { usePdfCompressWorkspaceController } from "./use-pdf-compress-workspace";
import { DPI_OPTIONS, formatBytes, getColorModeLabel, type PdfOutput } from "./pdf-compress-workspace-model";
import compressStyles from "./styles/compress.module.css";
import shellStyles from "./styles/shell.module.css";

type Model = ReturnType<typeof usePdfCompressWorkspaceController>;

function unchangedResultHint(output: PdfOutput, settings: Model["options"]["settings"]): string | null {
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

export function PdfCompressResultsView({
  result: { outputs, outputBytes, savedPercent },
  work,
  jobId,
  settings,
}: Pick<Model, "result"> & { work: Model["run"]["work"]; jobId: string; settings: Model["options"]["settings"] }) {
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
                        Comparação de texto/OCR, links, formulários, marcadores e metadados concluída. A conferência visual foi feita em uma amostra de até 5
                        páginas.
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
  );
}
