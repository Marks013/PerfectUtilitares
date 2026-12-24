"use client";

import { ChevronLeft, ChevronRight, Loader2, ScanFace, Upload } from "lucide-react";
import type { usePhoto3x4WorkspaceController } from "./photo-3x4-workspace";
import type { EditorState, WorkProgress } from "./photo-3x4-workspace-model";

type Model = ReturnType<typeof usePhoto3x4WorkspaceController>;

export function PhotoUploadHeader({ isBusy, updateFiles }: Pick<Model, "isBusy" | "updateFiles">) {
  return (
    <header className="photo-studio__header">
      <h1>Fotos 3×4</h1>
      <label className="photo-primary-button photo-upload-button">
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
    <div className="photo-current-file">
      <div>
        <p className="text-xs font-semibold uppercase app-text-muted">Editando</p>
        <p className="truncate text-sm font-semibold app-text" title={fileName}>
          {fileName}
        </p>
      </div>
      {isBatch ? (
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => goToPhoto(-1)} className="photo-icon-button" aria-label="Foto anterior">
            <ChevronLeft className="size-4" aria-hidden="true" />
          </button>
          <span className="min-w-16 text-center text-sm font-medium app-text-muted">
            {selectedIndex + 1}/{total}
          </span>
          <button type="button" onClick={() => goToPhoto(1)} className="photo-icon-button" aria-label="Próxima foto">
            <ChevronRight className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function PhotoWorkProgress({ progress, percent }: { progress: NonNullable<WorkProgress>; percent: number }) {
  return (
    <div className="photo-work-progress" aria-live="polite">
      <div className="photo-work-progress__head">
        <span>{progress.label}</span>
        <strong>{percent}%</strong>
      </div>
      <div className="photo-work-progress__bar">
        <span style={{ width: `${percent}%` }} />
      </div>
      <div className="photo-work-progress__meta">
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
      <div className="photo-editor-toolbar">
        <button
          type="button"
          aria-pressed={cropMode === "auto"}
          onClick={() => setSelectedEditorState({ cropMode: "auto" })}
          className={cropMode === "auto" ? "photo-mode-button photo-mode-button--active" : "photo-mode-button"}
        >
          Recorte automático
        </button>
        <button
          type="button"
          aria-pressed={cropMode === "manual"}
          onClick={() => setSelectedEditorState({ cropMode: "manual" })}
          className={cropMode === "manual" ? "photo-mode-button photo-mode-button--active" : "photo-mode-button"}
        >
          Recorte manual
        </button>
        <button type="button" onClick={detectFace} disabled={!previewUrl || isBusy} className="photo-mode-button">
          {isDetectingFace ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ScanFace className="size-4" aria-hidden="true" />}
          {isDetectingFace ? "Detectando..." : "Auto detectar rosto"}
        </button>
        {isBatch ? (
          <button type="button" onClick={detectFacesInBatch} disabled={!hasFiles || isBusy} className="photo-mode-button">
            {isDetectingBatchFaces ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ScanFace className="size-4" aria-hidden="true" />}
            {isDetectingBatchFaces ? "Detectando lote..." : "Auto detectar lote"}
          </button>
        ) : null}
      </div>
      <p className="text-xs app-text-muted">{cropModeDescription}</p>
      {cropMode === "manual" ? (
        <label className="photo-zoom-control">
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
