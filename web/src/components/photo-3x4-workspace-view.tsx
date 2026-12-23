"use client";

import { ChevronLeft, ChevronRight, Image as ImageIcon, Loader2, ScanFace, Upload } from "lucide-react";
import type { usePhoto3x4WorkspaceController } from "./photo-3x4-workspace";
import { PhotoFileList } from "./photo-3x4-workspace-file-list";
import { PhotoOutputPanel } from "./photo-3x4-workspace-output-panel";
import { PhotoPreviewStage } from "./photo-3x4-workspace-preview-stage";

type Model = ReturnType<typeof usePhoto3x4WorkspaceController>;

export function Photo3x4WorkspaceView({ model }: { model: Model }) {
  const {
    clearFiles,
    cropAreaBorderWidth,
    cropModeDescription,
    detectFace,
    detectFacesInBatch,
    editorStates,
    faceStatus,
    files,
    form,
    goToPhoto,
    hasFiles,
    isBatch,
    isBusy,
    isDetectingBatchFaces,
    isDetectingFace,
    previewBorderColor,
    previewBorderWidth,
    previewFilter,
    previewUrl,
    processPhotoFile,
    processZip,
    processingFileKey,
    progressPercent,
    resetAdjustments,
    selectedEditor,
    selectedFile,
    selectedIndex,
    selectedKey,
    setCropGeometry,
    setSelectedEditorState,
    setSelectedIndex,
    singlePhotoMutation,
    singleResult,
    updateFiles,
    watchedAddBorder,
    watchedBorderColor,
    watchedQuality,
    workPreview,
    workProgress,
    zipMutation,
    zipResult,
  } = model;
  return (
    <div className="photo-studio">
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
            onChange={(event) => {
              updateFiles(Array.from(event.target.files ?? []));
              event.currentTarget.value = "";
            }}
          />
        </label>
      </header>
      <div className="photo-studio__body" data-has-files={hasFiles}>
        {hasFiles ? (
          <PhotoFileList
            clearFiles={clearFiles}
            editorStates={editorStates}
            files={files}
            isBusy={isBusy}
            processPhotoFile={processPhotoFile}
            processingFileKey={processingFileKey}
            selectedIndex={selectedIndex}
            setSelectedIndex={setSelectedIndex}
            singlePhotoMutation={singlePhotoMutation}
          />
        ) : null}

        <section className="photo-workbench" aria-label="Enquadramento 3:4">
          <h2>Enquadramento 3:4</h2>
          {hasFiles ? (
            <div className="space-y-4">
              <div className="photo-current-file">
                <div>
                  <p className="text-xs font-semibold uppercase app-text-muted">Editando</p>
                  <p className="truncate text-sm font-semibold app-text" title={selectedFile?.name}>
                    {selectedFile?.name}
                  </p>
                </div>
                {isBatch ? (
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={() => goToPhoto(-1)} className="photo-icon-button" aria-label="Foto anterior">
                      <ChevronLeft className="size-4" aria-hidden="true" />
                    </button>
                    <span className="min-w-16 text-center text-sm font-medium app-text-muted">
                      {selectedIndex + 1}/{files.length}
                    </span>
                    <button type="button" onClick={() => goToPhoto(1)} className="photo-icon-button" aria-label="Próxima foto">
                      <ChevronRight className="size-4" aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
              </div>

              {workProgress ? (
                <div className="photo-work-progress" aria-live="polite">
                  <div className="photo-work-progress__head">
                    <span>{workProgress.label}</span>
                    <strong>{progressPercent}%</strong>
                  </div>
                  <div className="photo-work-progress__bar">
                    <span style={{ width: `${progressPercent}%` }} />
                  </div>
                  <div className="photo-work-progress__meta">
                    <span>
                      {workProgress.current}/{workProgress.total}
                    </span>
                    {workProgress.detail ? <span title={workProgress.detail}>{workProgress.detail}</span> : null}
                  </div>
                </div>
              ) : null}

              <PhotoPreviewStage
                cropAreaBorderWidth={cropAreaBorderWidth}
                isDetectingBatchFaces={isDetectingBatchFaces}
                isDetectingFace={isDetectingFace}
                previewBorderColor={previewBorderColor}
                previewBorderWidth={previewBorderWidth}
                previewFilter={previewFilter}
                previewUrl={previewUrl}
                selectedEditor={selectedEditor}
                selectedKey={selectedKey}
                setCropGeometry={setCropGeometry}
                setSelectedEditorState={setSelectedEditorState}
                singlePhotoMutation={singlePhotoMutation}
                watchedBorderColor={watchedBorderColor}
                workPreview={workPreview}
                workProgress={workProgress}
                zipMutation={zipMutation}
              />

              <div className="photo-editor-toolbar">
                <button
                  type="button"
                  aria-pressed={selectedEditor.cropMode === "auto"}
                  onClick={() => setSelectedEditorState({ cropMode: "auto" })}
                  className={selectedEditor.cropMode === "auto" ? "photo-mode-button photo-mode-button--active" : "photo-mode-button"}
                >
                  Recorte automático
                </button>
                <button
                  type="button"
                  aria-pressed={selectedEditor.cropMode === "manual"}
                  onClick={() => setSelectedEditorState({ cropMode: "manual" })}
                  className={selectedEditor.cropMode === "manual" ? "photo-mode-button photo-mode-button--active" : "photo-mode-button"}
                >
                  Recorte manual
                </button>
                <button type="button" onClick={detectFace} disabled={!previewUrl || isBusy} className="photo-mode-button">
                  {isDetectingFace ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ScanFace className="size-4" aria-hidden="true" />}
                  {isDetectingFace ? "Detectando..." : "Auto detectar rosto"}
                </button>
                {isBatch ? (
                  <button type="button" onClick={detectFacesInBatch} disabled={!hasFiles || isBusy} className="photo-mode-button">
                    {isDetectingBatchFaces ? (
                      <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <ScanFace className="size-4" aria-hidden="true" />
                    )}
                    {isDetectingBatchFaces ? "Detectando lote..." : "Auto detectar lote"}
                  </button>
                ) : null}
              </div>
              <p className="text-xs app-text-muted">{cropModeDescription}</p>
              {selectedEditor.cropMode === "manual" ? (
                <label className="photo-zoom-control">
                  Zoom
                  <input
                    type="range"
                    min={1}
                    max={3}
                    step={0.05}
                    value={selectedEditor.zoom}
                    onChange={(event) => setSelectedEditorState({ zoom: Number(event.target.value) })}
                    disabled={!previewUrl}
                    className="w-full"
                  />
                </label>
              ) : null}
            </div>
          ) : (
            <div className="photo-preview-stage photo-preview-stage--empty">
              <ImageIcon className="size-8" aria-hidden="true" />
              <p>Selecione fotos JPG, PNG ou WebP para começar.</p>
            </div>
          )}
          {faceStatus ? (
            <p role="status" className="app-radius-md border app-border app-bg-surface p-3 text-sm app-text-muted">
              {faceStatus}
            </p>
          ) : null}
        </section>

        <PhotoOutputPanel
          form={form}
          hasFiles={hasFiles}
          isBatch={isBatch}
          isBusy={isBusy}
          processPhotoFile={processPhotoFile}
          processZip={processZip}
          resetAdjustments={resetAdjustments}
          selectedEditor={selectedEditor}
          selectedFile={selectedFile}
          setSelectedEditorState={setSelectedEditorState}
          singlePhotoMutation={singlePhotoMutation}
          singleResult={singleResult}
          watchedAddBorder={watchedAddBorder}
          watchedQuality={watchedQuality}
          zipMutation={zipMutation}
          zipResult={zipResult}
        />
      </div>
    </div>
  );
}
