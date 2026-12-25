"use client";

import { ChevronLeft, ChevronRight, Loader2, ScanFace, Upload } from "lucide-react";
import type { usePhoto3x4WorkspaceController } from "./use-photo-3x4-workspace";
import type { EditorState, WorkProgress } from "./photo-3x4-workspace-model";
import buttonsStyles from "./photo-3x4/buttons.module.css";
import studioStyles from "./photo-3x4/studio.module.css";
import workbenchStyles from "./photo-3x4/workbench.module.css";
import { Button } from "@/components/ui/button";

type Model = ReturnType<typeof usePhoto3x4WorkspaceController>;

export function PhotoUploadHeader({ isBusy, updateFiles }: Pick<Model, "isBusy" | "updateFiles">) {
  return (
    <header className={workbenchStyles.studioHeader}>
      <h1>Fotos 3×4</h1>
      <label className={`${buttonsStyles.primaryButton} ${studioStyles.uploadButton}`}>
        <Upload className="size-4" aria-hidden="true" />
        <span>Selecionar fotos</span>
        <input
          type="file"
          aria-label="Selecionar fotos"
          multiple
          disabled={isBusy}
          accept="image/jpeg,image/png,image/webp"
          className="sr-only"
          onChange={event => {
            updateFiles(Array.from(event.target.files ?? []));
            event.currentTarget.value = "";
          }}
        />
      </label>
    </header>
  );
}

type CurrentFileProps = Pick<Model, "goToPhoto" | "isBatch" | "selectedIndex"> & { fileName: string | undefined; total: number };

export function PhotoCurrentFile({ fileName, goToPhoto, isBatch, selectedIndex, total }: CurrentFileProps) {
  return (
    <div className={workbenchStyles.currentFile}>
      <div>
        <p className="text-xs font-semibold uppercase app-text-muted">Editando</p>
        <p className="truncate text-sm font-semibold app-text" title={fileName}>
          {fileName}
        </p>
      </div>
      {isBatch ? (
        <div className="flex items-center gap-2">
          <Button variant="plain" type="button" onClick={() => goToPhoto(-1)} className={buttonsStyles.iconButton} aria-label="Foto anterior">
            <ChevronLeft className="size-4" aria-hidden="true" />
          </Button>
          <span className="min-w-16 text-center text-sm font-medium app-text-muted">
            {selectedIndex + 1}/{total}
          </span>
          <Button variant="plain" type="button" onClick={() => goToPhoto(1)} className={buttonsStyles.iconButton} aria-label="Próxima foto">
            <ChevronRight className="size-4" aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function PhotoWorkProgress({ progress, percent }: { progress: NonNullable<WorkProgress>; percent: number }) {
  return (
    <div className={workbenchStyles.workProgress} aria-live="polite">
      <div className={workbenchStyles.workProgressHead}>
        <span>{progress.label}</span>
        <strong>{percent}%</strong>
      </div>
      <div className={workbenchStyles.workProgressBar}>
        <span style={{ width: `${percent}%` }} />
      </div>
      <div className={workbenchStyles.workProgressMeta}>
        <span>
          {progress.current}/{progress.total}
        </span>
        {progress.detail ? <span title={progress.detail}>{progress.detail}</span> : null}
      </div>
    </div>
  );
}

type EditorControlsProps = Pick<
  Model,
  | "cropModeDescription"
  | "detectFace"
  | "detectFacesInBatch"
  | "hasFiles"
  | "isBatch"
  | "isBusy"
  | "isDetectingBatchFaces"
  | "isDetectingFace"
  | "previewUrl"
  | "setSelectedEditorState"
> &
  Pick<EditorState, "cropMode" | "zoom">;

export function PhotoEditorControls({
  cropMode,
  cropModeDescription,
  detectFace,
  detectFacesInBatch,
  hasFiles,
  isBatch,
  isBusy,
  isDetectingBatchFaces,
  isDetectingFace,
  previewUrl,
  setSelectedEditorState,
  zoom,
}: EditorControlsProps) {
  return (
    <>
      <div className={workbenchStyles.editorToolbar}>
        <Button
          variant="plain"
          type="button"
          aria-pressed={cropMode === "auto"}
          onClick={() => setSelectedEditorState({ cropMode: "auto" })}
          className={cropMode === "auto" ? `${buttonsStyles.modeButton} ${buttonsStyles.modeButtonActive}` : buttonsStyles.modeButton}
        >
          Recorte automático
        </Button>
        <Button
          variant="plain"
          type="button"
          aria-pressed={cropMode === "manual"}
          onClick={() => setSelectedEditorState({ cropMode: "manual" })}
          className={cropMode === "manual" ? `${buttonsStyles.modeButton} ${buttonsStyles.modeButtonActive}` : buttonsStyles.modeButton}
        >
          Recorte manual
        </Button>
        <Button variant="plain" type="button" onClick={detectFace} disabled={!previewUrl || isBusy} className={buttonsStyles.modeButton}>
          {isDetectingFace ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ScanFace className="size-4" aria-hidden="true" />}
          {isDetectingFace ? "Detectando..." : "Auto detectar rosto"}
        </Button>
        {isBatch ? (
          <Button variant="plain" type="button" onClick={detectFacesInBatch} disabled={!hasFiles || isBusy} className={buttonsStyles.modeButton}>
            {isDetectingBatchFaces ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ScanFace className="size-4" aria-hidden="true" />}
            {isDetectingBatchFaces ? "Detectando lote..." : "Auto detectar lote"}
          </Button>
        ) : null}
      </div>
      <p className="text-xs app-text-muted">{cropModeDescription}</p>
      {cropMode === "manual" ? (
        <label className={workbenchStyles.zoomControl}>
          Zoom
          <input
            type="range"
            min={1}
            max={3}
            step={0.05}
            value={zoom}
            onChange={event => setSelectedEditorState({ zoom: Number(event.target.value) })}
            disabled={!previewUrl}
            className="w-full"
          />
        </label>
      ) : null}
    </>
  );
}
