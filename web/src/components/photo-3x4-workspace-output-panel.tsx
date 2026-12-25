"use client";

import { Archive, Download, Loader2, RotateCcw, Scissors } from "lucide-react";
import { dangerNotice, textFieldClass } from "@/components/ui/classes";
import { maxPhotoBorderWidth, PHOTO_DEFAULTS, photoBorderWidthError, photoSettingsSchema } from "@/lib/photos/schema";
import type { usePhoto3x4WorkspaceController } from "./use-photo-3x4-workspace";
import { downloadResult, getPhotoFormErrorMessages, PhotoWorkspaceError } from "./photo-3x4-workspace-model";
import buttonsStyles from "./photo-3x4/buttons.module.css";
import studioStyles from "./photo-3x4/studio.module.css";
import outputStyles from "./photo-3x4/output-panel.module.css";
import { LabelField } from "@/components/ui/field";
import { Button } from "@/components/ui/button";

type Model = ReturnType<typeof usePhoto3x4WorkspaceController>;
type Props = Pick<
  Model,
  | "form"
  | "hasFiles"
  | "isBatch"
  | "isBusy"
  | "processZip"
  | "resetAdjustments"
  | "setSelectedEditorState"
  | "singleResult"
  | "watchedAddBorder"
  | "watchedQuality"
  | "zipResult"
> & {
  brightness: number;
  contrast: number;
  downloadCurrentPhoto: () => void;
  isProcessingPhoto: boolean;
  isProcessingZip: boolean;
  hasProcessingError: boolean;
  processingError: Error | null;
};

export function PhotoOutputPanel({
  form,
  hasFiles,
  isBatch,
  isBusy,
  processZip,
  resetAdjustments,
  setSelectedEditorState,
  singleResult,
  watchedAddBorder,
  watchedQuality,
  zipResult,
  brightness,
  contrast,
  downloadCurrentPhoto,
  isProcessingPhoto,
  isProcessingZip,
  hasProcessingError,
  processingError,
}: Props) {
  const parsedBorder = photoSettingsSchema.shape.borderWidth.safeParse(form.watch("borderWidth"));
  const maxBorderWidth = maxPhotoBorderWidth(PHOTO_DEFAULTS.width, PHOTO_DEFAULTS.height);
  const outputBorder = !watchedAddBorder ? 0 : parsedBorder.success && parsedBorder.data <= maxBorderWidth ? parsedBorder.data : null;
  const borderError =
    outputBorder === null ? (parsedBorder.success ? photoBorderWidthError(maxBorderWidth) : parsedBorder.error.issues[0]?.message) : undefined;
  const outputSize = outputBorder === null ? "Confira a borda" : `${PHOTO_DEFAULTS.width} × ${PHOTO_DEFAULTS.height} px`;
  const processingErrorMessage =
    processingError instanceof PhotoWorkspaceError ? processingError.message : "Não foi possível preparar o download. Confira sua conexão e tente novamente.";
  return (
    <aside className={`${studioStyles.card} ${outputStyles.controlsPanel}`}>
      <h2>Saída</h2>
      <div className="mt-4 grid gap-4">
        <LabelField label="Formato">
          <select {...form.register("format")} aria-label="Formato" className={textFieldClass}>
            <option value="jpeg">JPG</option>
            <option value="png">PNG</option>
            <option value="webp">WEBP</option>
          </select>
        </LabelField>

        <LabelField label="Brilho">
          <input
            type="range"
            min={0.1}
            max={3}
            step={0.05}
            value={brightness}
            onChange={event => setSelectedEditorState({ brightness: Number(event.target.value) })}
            className="mt-2 w-full"
          />
          <span className="mt-1 block text-xs app-text-muted">{Number(brightness || PHOTO_DEFAULTS.brightness).toFixed(2)}</span>
        </LabelField>

        <LabelField label="Contraste">
          <input
            type="range"
            min={0.1}
            max={3}
            step={0.05}
            value={contrast}
            onChange={event => setSelectedEditorState({ contrast: Number(event.target.value) })}
            className="mt-2 w-full"
          />
          <span className="mt-1 block text-xs app-text-muted">{Number(contrast || PHOTO_DEFAULTS.contrast).toFixed(2)}</span>
        </LabelField>

        <label className={outputStyles.borderControl}>
          <input type="checkbox" {...form.register("addBorder")} />
          Adicionar borda
        </label>

        {watchedAddBorder ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <LabelField label="Borda">
              <input
                type="number"
                min={1}
                max={maxBorderWidth}
                aria-invalid={Boolean(borderError)}
                aria-describedby={borderError ? "photo-border-width-error" : undefined}
                {...form.register("borderWidth", { valueAsNumber: true })}
                className={textFieldClass}
              />
              {borderError ? (
                <span id="photo-border-width-error" className="mt-1 block text-xs">
                  {borderError}
                </span>
              ) : null}
            </LabelField>
            <LabelField label="Cor">
              <select {...form.register("borderColor")} className={textFieldClass}>
                <option value="black">Preta</option>
                <option value="white">Branca</option>
              </select>
            </LabelField>
          </div>
        ) : null}

        <LabelField label="Qualidade">
          <input type="range" min={40} max={100} step={1} {...form.register("quality", { valueAsNumber: true })} className="mt-2 w-full" />
          <span className="mt-1 block text-xs app-text-muted">{Number(watchedQuality || PHOTO_DEFAULTS.quality)}</span>
        </LabelField>
      </div>

      {Object.values(form.formState.errors).length ? (
        <div role="alert" className={`mt-4 ${dangerNotice}`}>
          <p className="font-medium">Revise as configurações da foto.</p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {getPhotoFormErrorMessages(form.formState.errors).map(message => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className={outputStyles.actions}>
        <Button variant="plain" type="button" onClick={downloadCurrentPhoto} disabled={!hasFiles || isBusy} className={buttonsStyles.primaryButton}>
          {isProcessingPhoto ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Scissors className="size-4" aria-hidden="true" />}
          {isProcessingPhoto ? "Processando..." : "Baixar foto atual"}
        </Button>

        {isBatch ? (
          <Button variant="plain" type="button" onClick={processZip} disabled={!hasFiles || isBusy} className={buttonsStyles.secondaryButton}>
            {isProcessingZip ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Archive className="size-4" aria-hidden="true" />}
            Baixar ZIP
          </Button>
        ) : null}

        {singleResult ? (
          <Button variant="plain" type="button" onClick={() => downloadResult(singleResult)} className={buttonsStyles.secondaryButton}>
            <Download className="size-4" aria-hidden="true" />
            Baixar foto novamente
          </Button>
        ) : null}

        {zipResult ? (
          <Button variant="plain" type="button" onClick={() => downloadResult(zipResult)} className={buttonsStyles.secondaryButton}>
            <Download className="size-4" aria-hidden="true" />
            Baixar ZIP novamente
          </Button>
        ) : null}
      </div>
      {hasProcessingError ? (
        <p role="alert" className={`mt-3 ${dangerNotice}`}>
          {processingErrorMessage}
        </p>
      ) : null}
      <details className={outputStyles.outputDetails}>
        <summary>Dimensões e ajustes</summary>
        <div className="grid gap-3">
          <Button
            variant="plain"
            type="button"
            onClick={resetAdjustments}
            className="inline-flex items-center justify-center gap-2 app-radius-md border app-border px-4 py-2 text-sm font-medium app-text app-hover-surface"
          >
            <RotateCcw className="size-4" aria-hidden="true" />
            {hasFiles ? "Restaurar ajustes desta foto" : "Restaurar ajustes"}
          </Button>

          <div className="app-radius-md border app-border app-bg-surface p-3">
            <p className="text-xs font-semibold uppercase app-text-muted">Dimensões da imagem</p>
            <output className="mt-1 block text-lg font-semibold app-text" aria-live="polite">
              {outputSize}
            </output>
            <p className="mt-1 text-xs app-text-muted">
              Área da foto: {PHOTO_DEFAULTS.width} × {PHOTO_DEFAULTS.height} px (3x4).
              {outputBorder !== null && outputBorder > 0 ? ` A borda ocupa ${outputBorder} px em cada lado da imagem final.` : ""}
            </p>
          </div>
        </div>
      </details>
    </aside>
  );
}
